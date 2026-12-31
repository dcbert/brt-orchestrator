import { WARNING_KINDS } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import expected from "./warnings-parity.expected.json" with { type: "json" };
import { PARITY_CASES } from "./warnings-parity.fixtures.ts";
import { matchPatch, splitPatch } from "../../pipeline/patch.ts";
import { parityRows } from "./warnings-parity.rows.tsx";
import { checkItems } from "./checkItems.ts";
import { buildWarnings, openCount, openItems, shownAt } from "./warnings.tsx";

// The rows of the Evaluate page come from evidenceWarnings now. The expected rows were written by the page before
// that change, so the same pack must still give the same rows: keys, tones, kinds, targets and the rendered text.
describe("the warnings built from the protocol list", () => {
  it.each(PARITY_CASES.map((c) => [c.name, c] as const))("gives the rows of before for %s", (name, c) => {
    expect(parityRows(c.run, c.pack, c.forge)).toEqual((expected as Record<string, unknown>)[name]);
  });

  it.each(PARITY_CASES.map((c) => [c.name, c] as const))("confirms every counted warning, and at least what the checklist holds, for %s", (_name, c) => {
    const items = checkItems(c.pack, undefined, c.forge);
    const warnings = buildWarnings(c.run, c.pack, items, c.pack.diff ? matchPatch(c.pack.diff.files, splitPatch(c.pack.diff.patch)) : null);
    const open = openItems(warnings);
    expect(open).toHaveLength(Object.values(openCount(warnings)).reduce((sum, n) => sum + n, 0));
    expect(open.map((w) => w.key).sort()).toEqual(warnings.filter((w) => w.tone !== "info").map((w) => w.key).sort());
    const confirmed = new Set(open.map((w) => w.kind));
    for (const item of items) expect(confirmed).toContain(item.kind);
  });

  it("covers every case of the expected file", () => {
    expect(PARITY_CASES.map((c) => c.name).sort()).toEqual(Object.keys(expected).sort());
  });

  it("names both branches when the run is on another one", () => {
    const run = PARITY_CASES[0]?.run as (typeof PARITY_CASES)[number]["run"];
    const pack = { ...(PARITY_CASES[0]?.pack as (typeof PARITY_CASES)[number]["pack"]), branch: "feature/OTHER", other_branch: { expected: "feature/GH-12-b", sent: true as const } };
    const row = parityRows(run, pack, undefined).find((r) => r.kind === "other_branch");
    expect(JSON.stringify(row)).toMatch(/feature\/OTHER.*feature\/GH-12-b.*the one the server sent/);
    expect(openItems(buildWarnings(run, pack, [], null)).map((w) => w.kind)).toContain("other_branch");
  });

  it("says where the page shows every warning kind", () => {
    for (const kind of WARNING_KINDS) expect(shownAt(kind)).toMatch(/\w/);
  });
});
