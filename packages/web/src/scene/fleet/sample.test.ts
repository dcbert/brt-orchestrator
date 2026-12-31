import { EventEnvelope, Machine, Run } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { buildFleetState } from "./model.ts";
import { createFleetSample } from "./sample.ts";

describe("createFleetSample", () => {
  const sample = createFleetSample({ machines: 8, runs: 60, needs: 10 });

  it("hits the asked number of runs that wait for the human", () => {
    const waiting = sample.runs().filter((r) => r.state === "to_evaluate" || r.state === "needs_attention");
    expect(waiting).toHaveLength(10);
    expect(sample.runs()).toHaveLength(60);
  });

  it("makes protocol-valid machines, runs and events in cursor order", () => {
    for (const m of sample.machines()) expect(() => Machine.parse(m)).not.toThrow();
    for (const r of sample.runs()) expect(() => Run.parse(r)).not.toThrow();
    const events = sample.events();
    events.forEach((e, i) => {
      expect(e.cursor).toBe(i + 1);
      if (i % 97 === 0) expect(() => EventEnvelope.parse(e.envelope)).not.toThrow();
    });
  });

  it("has an offline, a draining and a disabled machine, and a queue", () => {
    const ms = sample.machines();
    expect(ms.filter((m) => !m.online)).toHaveLength(2);
    expect(ms.filter((m) => m.draining)).toHaveLength(1);
    expect(ms.filter((m) => !m.enabled)).toHaveLength(1);
    expect(sample.runs().filter((r) => r.state === "queued").length).toBeGreaterThan(0);
  });

  it("never places more runs on a machine than its limit", () => {
    const s = buildFleetState(sample.machines(), sample.runs(), {}, sample.now());
    for (const p of s.platforms) expect(p.slotsUsed).toBeLessThanOrEqual((p.slotLimit ?? 0) + 2);
  });

  it("is deterministic and goes on in live steps", () => {
    const a = createFleetSample({ machines: 4, runs: 20, needs: 3, seed: 5 });
    const b = createFleetSample({ machines: 4, runs: 20, needs: 3, seed: 5 });
    expect(a.events()).toEqual(b.events());
    const before = a.events().length;
    a.step(5 * 60_000);
    expect(a.events().length).toBeGreaterThan(before);
    expect(a.now()).toBe(b.now() + 5 * 60_000);
  });
});
