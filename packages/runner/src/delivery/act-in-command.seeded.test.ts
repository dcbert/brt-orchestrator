import { afterEach, describe, expect, it } from "vitest";
import { FORGE_ACTS } from "../testing/local-forge-test-support.ts";
import { World, REPOS, removeWorlds } from "../testing/test-support-act-in-command.ts";

// The same at any call or push of two deliveries and the merge.

afterEach(removeWorlds);

describe("a person acts inside a command of a workspace run", { timeout: 60_000 }, () => {
  // Seeded, so a failure comes again. The reads of a round run at the same time, so one step can have started on them.
  const GAMES = FORGE_ACTS.flatMap((act, i) => [0, 1].map((n) => ({ act, seed: i * 2 + n })));
  it.each(GAMES)("at any call or push of two deliveries and the merge ($act, seed $seed): at most the step at work starts", async ({ act, seed }) => {
    let state = 437 + seed * 7919;
    const random = (n: number): number => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >>> 8) % n;
    };
    const w = new World();
    const project = `o/${REPOS[random(REPOS.length)]}`;
    const [at, after] = [1 + random(120), random(2) === 0];
    w.forge.personAt(at, project, act, after);
    const note = `${project} call ${at} after ${after}`;
    let ok = (await w.deliver("one")).whole.ok && (await w.deliver("two")).whole.ok;
    if (ok) ok = (await w.merge()).state === "merged";
    expect(w.forge.startedAfterAct().length, `${note}: ${w.forge.startedAfterAct().join(", ")}`).toBeLessThanOrEqual(1);
    if (!w.forge.acted()) expect(ok, note).toBe(true);
  });
});
