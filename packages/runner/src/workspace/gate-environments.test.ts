import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { foldersIn, gateEnvironments } from "./gate-caches.ts";
import { compareEnvironments, environmentStates, notesAfterGates, readEnvironmentStates, writeEnvironmentStates, type EnvironmentLimits } from "./gate-environments.ts";

let root: string;
let clone: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brt-env-"));
  clone = join(root, "clone");
  put(".venv/pyvenv.cfg", "x");
  put(".venv/lib/a.py", "a");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, text: string): void {
  mkdirSync(join(clone, rel, ".."), { recursive: true });
  writeFileSync(join(clone, rel), text);
}
const compare = async (change: () => void, limits?: EnvironmentLimits, notes: Parameters<typeof compareEnvironments>[3] = []) => {
  const states = await environmentStates(clone, [".venv"], {});
  change();
  return compareEnvironments(clone, [".venv"], states, notes, { run_dir: root, quarantine: join(root, "quarantine") }, limits);
};

describe("the environments of the gates", () => {
  it("finds the outermost ones that are new, and the folder of tox for those in it", () => {
    const before = foldersIn(clone);
    put("sub/env/pyvenv.cfg", "x");
    put("sub/env/inner/pyvenv.cfg", "x");
    put(".tox/.gitignore", "*\n");
    put(".tox/py312/pyvenv.cfg", "x");
    put("build/out", "x");
    expect(gateEnvironments(clone, before)).toEqual([".tox", "sub/env"]);
  });

  it("names new, changed and removed files and links, at most 10", async () => {
    put(".venv/lib/gone.py", "g");
    expect(
      await compare(() => {
        rmSync(join(clone, ".venv/lib/gone.py"));
        put(".venv/lib/a.py", "b");
        symlinkSync("/usr", join(clone, ".venv/link"));
      }),
    ).toEqual([{ folder: ".venv", files: ["lib/a.py", "lib/gone.py", "link"] }]);
    const [note] = await compare(() => {
      for (let i = 0; i < 12; i++) put(`.venv/n${i}`, "n");
    });
    expect(note).toMatchObject({ more: true });
    expect(note?.files).toHaveLength(10);
  });

  it("does not follow a link that took the place of the folder", async () => {
    const [note] = await compare(() => {
      renameSync(join(clone, ".venv"), join(root, "moved"));
      symlinkSync(join(root, "moved"), join(clone, ".venv"));
    });
    expect(note?.files).toContain("");
  });

  it("says why an environment is not compared", async () => {
    expect(await compare(() => undefined, { files: 1, ms: 30_000 })).toEqual([{ folder: ".venv", files: [], not_compared: "too_large" }]);
    expect(await compare(() => put(".venv/lib/a.py", "b"), { files: 100, ms: -1 })).toEqual([{ folder: ".venv", files: [], not_compared: "too_large" }]);
  });

  it("keeps what an earlier round found", async () => {
    expect(await compare(() => put(".venv/lib/a.py", "b"), undefined, [{ folder: ".venv", files: ["old"], not_compared: "no_state" }])).toEqual([{ folder: ".venv", files: ["old", "lib/a.py"], not_compared: "no_state" }]);
  });

  it("names what the gates wrote into an environment, and not a normal install, logs or work files", async () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("base64url");
    const site = ".venv/lib/python3/site-packages";
    const install = (name: string, code: string, listed = code) => {
      put(`${site}/${name}/__init__.py`, code);
      put(`.venv/bin/${name}`, "#!");
      put(`${site}/${name}-1.dist-info/RECORD`, `"${name}/__init__.py",sha256=${hash(listed)},2\n../../../bin/${name},sha256=${hash("#!")},2\n${name}-1.dist-info/RECORD,,\n`);
    };
    install("old", "1");
    const after = async (change: () => void) => {
      const before = await environmentStates(clone, [".venv"], {});
      change();
      return notesAfterGates(clone, before, await environmentStates(clone, [".venv"], before), []);
    };
    expect(await after(() => install("new", "1"))).toEqual([]);
    expect(await after(() => install("new", "2"))).toEqual([]);
    expect(await after(() => rmSync(join(clone, site, "new"), { recursive: true }))).toEqual([{ folder: ".venv", files: ["lib/python3/site-packages/new/__init__.py"] }]);
    expect(await after(() => ["log/1.log", "tmp/t/test_a.py", "lib/__pycache__/a.pyc"].forEach((rel) => put(`.venv/${rel}`, "x")))).toEqual([]);
    expect(await after(() => put(`${site}/old/__init__.py`, "2"))).toEqual([{ folder: ".venv", files: ["lib/python3/site-packages/old/__init__.py"] }]);
    expect(await after(() => put(`${site}/planted.py`, "2"))).toEqual([{ folder: ".venv", files: ["lib/python3/site-packages/planted.py"] }]);
    // An environment that the gates made just now has no state of before: only what an installer wrote down counts.
    const now = await environmentStates(clone, [".venv"], {});
    expect(await notesAfterGates(clone, {}, now, [])).toEqual([{ folder: ".venv", files: ["lib/python3/site-packages/old/__init__.py"] }]);
  });

  it("reads the saved states again, and nothing from a file that cannot be read", async () => {
    const file = join(root, "states.json");
    const states = await environmentStates(clone, [".venv", "absent"], {});
    writeEnvironmentStates(file, states);
    expect(readEnvironmentStates(file)).toEqual(JSON.parse(readFileSync(file, "utf8")));
    expect(Object.keys(readEnvironmentStates(file))).toEqual([".venv"]);
    writeFileSync(file, "{");
    expect(readEnvironmentStates(file)).toEqual({});
  });
});
