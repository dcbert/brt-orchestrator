import type { Plan } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { comparePlan } from "./compare.ts";

const plan = (...paths: string[]): Plan => ({ goal: "g", changes: [{ paths, what: "w" }], checks: [], not_doing: [], questions: [] });
const files = (...paths: string[]) => paths.map((path) => ({ path }));

describe("the file names of a plan and of a change", () => {
  it("names both kinds of difference", () => {
    expect(comparePlan(plan("src/cart.js", "src/api.js"), files("src/cart.js", "src/money.js"))).toMatchObject({ unchanged: ["src/api.js"], unplanned: ["src/money.js"], named: 2 });
  });

  it("reads a path as a plan writes it", () => {
    const result = comparePlan(plan("./src/a.ts", "`src/b.ts`", "/src/c.ts:12-20"), files("src/a.ts", "src/b.ts", "src/c.ts"));
    expect(result).toMatchObject({ unchanged: [], unplanned: [], wide: [] });
  });

  it("says how many files a folder or a pattern covers", () => {
    const changed = files("src/ui/a.tsx", "src/ui/b.tsx", "src/x/y/c.test.ts", "d.md");
    expect(comparePlan(plan("src/ui/", "src/**/*.test.ts", "{d,e}.md"), changed)).toMatchObject({
      unchanged: ["e.md"],
      unplanned: [],
      wide: [{ path: "src/ui/", files: 2 }, { path: "src/**/*.test.ts", files: 1 }],
    });
    expect(comparePlan(plan("src/*.ts", "lib/"), changed)).toMatchObject({ unchanged: ["src/*.ts", "lib/"], unplanned: changed.map((f) => f.path) });
  });

  it("does not take a part of a name, or a bare file name, for a match", () => {
    expect(comparePlan(plan("src/ca", "cart.js"), files("src/cart.js"))).toMatchObject({ unchanged: ["src/ca", "cart.js"], unplanned: ["src/cart.js"] });
  });

  it("takes square brackets and both names of a renamed file", () => {
    expect(comparePlan(plan("app/[id]/page.tsx", "old.ts", "new.ts"), [{ path: "app/[id]/page.tsx" }, { path: "new.ts", old_path: "old.ts" }])).toMatchObject({ unchanged: [], unplanned: [] });
  });

  it("says which entries it cannot read, and never lets one cover a file", () => {
    const entries = ["the command line", "src/…", "<name>.ts", "*", "**/*", ".", "/", "api/{id}.ts"];
    expect(comparePlan(plan(...entries), files("a.ts"))).toEqual({ unchanged: [], unplanned: ["a.ts"], wide: [], unread: entries, named: 0 });
  });

  it("lists the side of a rename that the plan does not name", () => {
    const renamed = [{ path: "src/new.ts", old_path: "src/auth.ts" }];
    expect(comparePlan(plan("src/new.ts"), renamed).unplanned).toEqual(["src/auth.ts (renamed to src/new.ts)"]);
    expect(comparePlan(plan("src/auth.ts"), renamed).unplanned).toEqual(["src/new.ts (renamed from src/auth.ts)"]);
    expect(comparePlan(plan("src/ui/"), [{ path: "src/ui/x.ts", old_path: "src/server/guard.ts" }]).unplanned).toEqual(["src/server/guard.ts (renamed to src/ui/x.ts)"]);
    expect(comparePlan(plan("README.md"), renamed).unplanned).toEqual(["src/new.ts (renamed from src/auth.ts)"]);
  });

  it("reads each name in braces on its own, and patterns in braces as one entry", () => {
    expect(comparePlan(plan("src/{a,b}.ts"), files("src/a.ts"))).toMatchObject({ unchanged: ["src/b.ts"], unplanned: [], named: 2 });
    expect(comparePlan(plan("src/{*.ts,*.tsx}"), files("src/a.ts"))).toMatchObject({ unchanged: [], unplanned: [], wide: [{ path: "src/{*.ts,*.tsx}", files: 1 }] });
    expect(comparePlan(plan("{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}.ts"), files("a.ts")).unread).toHaveLength(1);
  });

  it("counts a path once however it is written", () => {
    expect(comparePlan(plan("src/a.ts", "./src/a.ts", "`src/a.ts`"), files())).toMatchObject({ unchanged: ["src/a.ts"], named: 1 });
  });

  it("lists an unchanged file with a space in its name", () => {
    expect(comparePlan(plan("docs/My file.md", "the command line"), files("a.ts"))).toMatchObject({ unchanged: ["docs/My file.md"], unread: ["the command line"] });
  });

  it("does not take long for a pattern with many stars and a long path", () => {
    const start = performance.now();
    comparePlan(plan("a**a**a**b", `x/${"a*".repeat(40)}b`), files(`${"a".repeat(2500)}bx`, `x/${"a".repeat(1500)}`));
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("handles hundreds of files", () => {
    const changed = files(...Array.from({ length: 800 }, (_, i) => `gen/file-${i}.ts`));
    const result = comparePlan(plan("src/a.ts", "a*b*c*.ts"), changed);
    expect(result.unplanned).toHaveLength(800);
    expect(result.unchanged).toEqual(["src/a.ts", "a*b*c*.ts"]);
  });
});
