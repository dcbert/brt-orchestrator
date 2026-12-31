import type { Event, Run, StoredEvent } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { buildEvidence } from "../dev/mock-evidence.ts";
import { run as fixtureRun, stored } from "./testing/fixtures.ts";

const events = (list: Event[]): StoredEvent[] => list.map((event, index) => stored(index + 1, event, { session_id: null }));

const prepared: Event = { type: "workspace.prepared", path: "/w/solar", repo: "solar", base_ref: "main", base_sha: "abc", fetched: true, branch: "feature/GH-12", sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [], network_off: false } };

describe("the mock evidence pack", () => {
  const run: Run = fixtureRun({ kind: "ticket" });

  it("keeps the note of the preparation when no gate round reports its sandbox", () => {
    const pack = buildEvidence(run, events([prepared, { type: "gates.finished", round: 0, configured: true }]));
    expect(pack.sandbox_opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [], network_off: false });
    expect(pack).not.toHaveProperty("sandbox_rounds");
  });

  it("puts the round reports together, and drops the note of the preparation when they opened nothing", () => {
    const opened = buildEvidence(
      run,
      events([
        prepared,
        { type: "gates.finished", round: 0, configured: true, sandbox_opened: { home_ro: [], home_rw: [".gradle/caches"], network_off: false }, gate_sandbox: true },
        { type: "gates.finished", round: 1, configured: true, sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [], network_off: false }, gate_sandbox: false },
      ]),
    );
    expect(opened.sandbox_opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: false });
    expect(opened.sandbox_rounds?.map((r) => [r.round, r.gate_sandbox])).toEqual([
      [0, true],
      [1, false],
    ]);
    const empty = buildEvidence(run, events([prepared, { type: "gates.finished", round: 0, configured: true, sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true }]));
    expect(empty).not.toHaveProperty("sandbox_opened");
  });
});
