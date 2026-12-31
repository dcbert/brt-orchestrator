import type { Project, Run, RunState } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { decideNotes, documentTitle, type Seen } from "./notify.ts";
import { run } from "./testing/fixtures.ts";

const byId = (...list: Run[]) => Object.fromEntries(list.map((r) => [r.id, r]));

// Feeds a series of store states through the decision, as the hook does.
function replay(steps: { runs: Run[]; ready: boolean; snapshots: number; allowed?: boolean }[]) {
  let seen: Seen | null = null;
  return steps.map((step) => {
    const result = decideNotes({ seen, runs: byId(...step.runs), ready: step.ready, snapshots: step.snapshots, allowed: step.allowed ?? true });
    seen = result.seen;
    return result.notes;
  });
}

const ticket = (over: Partial<Run>) => run({ kind: "ticket", prompt: undefined, ticket: { number: 12 }, ticket_title: "Add a flag", ...over });

describe("browser notifications", () => {
  it("tells a user only of the runs that they started or claimed, and follows a claim to the end of the run", () => {
    const ana = { user: "ana", name: "Ana", at: "2026-12-13T12:00:00.000Z" };
    const base = [
      ticket({ id: "started", started_by: { login: "aaaaaaaa", user: "ana", name: "Ana" } }),
      ticket({ id: "claimed", state: "to_evaluate", claimed_by: ana }),
      ticket({ id: "released", state: "to_evaluate", claimed_by: ana }),
      ticket({ id: "typed", started_by: { login: "bbbbbbbb", name: "ana" } }),
      ticket({ id: "older" }),
    ];
    const play = (onlyOf: string | undefined) => {
      let seen: Seen | null = null;
      const step = (runs: Run[]) => {
        const result = decideNotes({ seen, runs: byId(...runs), ready: true, snapshots: 1, allowed: true, onlyOf });
        seen = result.seen;
        return result.notes.map((n) => n.runId);
      };
      step(base);
      const unclaimed: Run[] = base.map((r) => ({ ...r, claimed_by: undefined }));
      const free = unclaimed.map((r) => (r.id === "claimed" ? { ...r, claimed_by: ana } : r));
      expect(step(free)).toEqual([]);
      expect(step(unclaimed.map((r) => ({ ...r, state: "delivering" as const })))).toEqual([]);
      return step(unclaimed.map((r) => ({ ...r, state: "delivered" as const })));
    };
    expect(play("ana")).toEqual(["started", "claimed"]);
    expect(play(undefined)).toEqual(base.map((r) => r.id));
  });

  it("says that a merge went into another branch, also after a person approved", () => {
    const at = (state: Run["state"]) => ticket({ id: "r1", state, merge: { state: "merged", code: "merged_other_base", other_base: "next", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z" } });
    const notes = replay([at("delivering"), at("delivering"), at("delivered")].map((r) => ({ runs: [r], ready: true, snapshots: 1 })));
    expect(notes.flat().map((n) => n.body.replace(/[\u2068\u2069]/g, ""))).toEqual(["The run is delivered. BRT merged this change automatically into “next”, not the base branch that the run started from. Look at that branch on the forge."]);
  });

  it("never announces a terminal session, also when it ends", () => {
    const term = (state: Run["state"]) => run({ id: "term-1", kind: "terminal", prompt: undefined, state });
    const notes = replay([
      { runs: [term("running")], ready: true, snapshots: 1 },
      { runs: [term("running")], ready: true, snapshots: 1 },
      { runs: [term("ended")], ready: true, snapshots: 1 },
      { runs: [term("failed")], ready: true, snapshots: 1 },
    ]);
    expect(notes.flat()).toEqual([]);
    expect(documentTitle(0)).toBe("BRT Orchestrator");
  });

  it("says nothing for the first snapshot", () => {
    const notes = replay([
      { runs: [ticket({ state: "to_evaluate" })], ready: false, snapshots: 0 },
      { runs: [ticket({ state: "to_evaluate" })], ready: true, snapshots: 1 },
    ]);
    expect(notes.flat()).toEqual([]);
  });

  it("announces a live change once, with the state, the run and the reason", () => {
    const notes = replay([
      { runs: [ticket({ state: "running" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "to_evaluate", gates_passed: true })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "to_evaluate", gates_passed: true, updated_at: "2026-12-13T11:00:00.000Z" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "needs_attention", attention_reason: "The cost limit is reached." })], ready: true, snapshots: 1 },
    ]);
    expect(notes[1]).toEqual([{ runId: "r1", title: "To evaluate: #12 Add a flag", body: "Check passed" }]);
    expect(notes[2]).toEqual([]);
    expect(notes[3]).toEqual([{ runId: "r1", title: "Needs attention: #12 Add a flag", body: "The cost limit is reached." }]);
  });

  it("never says that the check passed when nothing was checked", () => {
    const body = (gates_checked: "none" | "part") =>
      replay([
        { runs: [ticket({ state: "running" })], ready: true, snapshots: 1 },
        { runs: [ticket({ state: "to_evaluate", gates_passed: true, gates_checked })], ready: true, snapshots: 1 },
      ])[1]?.[0]?.body;
    expect(body("none")).toBe("Nothing was checked");
    expect(body("part")).toBe("Check passed in part");
  });

  it("says that the check is BRT's once the run has a change request", () => {
    const notes = replay([
      { runs: [ticket({ state: "running" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "to_evaluate", gates_passed: true, pr_url: "https://github.com/o/solar/pull/7" })], ready: true, snapshots: 1 },
    ]);
    expect(notes[1]?.[0]?.body).toBe("BRT's gates: check passed");
  });

  it("says when the check did not pass, and announces delivered and failed runs", () => {
    const notes = replay([
      { runs: [ticket({ state: "running" }), run({ id: "p", state: "running" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "to_evaluate", gates_passed: false }), run({ id: "p", state: "failed" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "delivered", pr_url: "https://github.com/o/r/pull/1" }), run({ id: "p", state: "failed" })], ready: true, snapshots: 1 },
    ]);
    expect(notes[1]?.map((n) => [n.title, n.body])).toEqual([
      ["To evaluate: #12 Add a flag", "Check did not pass"],
      ["Failed: list the test files", "The run failed."],
    ]);
    expect(notes[2]?.map((n) => n.title)).toEqual(["Delivered: #12 Add a flag"]);
    expect(notes[2]?.[0]?.body).toBe("The pull request is open.");
  });

  it("announces the answer of a prompt run as an answer, not as something to evaluate", () => {
    const notes = replay([
      { runs: [run({ id: "p", state: "running" })], ready: true, snapshots: 1 },
      { runs: [run({ id: "p", state: "to_evaluate" })], ready: true, snapshots: 1 },
    ]);
    expect(notes[1]?.map((n) => n.title)).toEqual(["Answer ready: list the test files"]);
  });

  it("says that the session found nothing to change, not that the check did not pass", () => {
    const notes = replay([
      { runs: [ticket({ state: "running" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "to_evaluate", gates_passed: false, nothing_to_change: true })], ready: true, snapshots: 1 },
    ]);
    expect(notes[1]).toEqual([{ runId: "r1", title: "To evaluate: #12 Add a flag", body: "The session found nothing to change. Decide whether that is right." }]);
  });

  it("says merge request for a run delivered on GitLab", () => {
    const notes = replay([
      { runs: [ticket({ state: "delivering", forge: "gitlab" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "delivered", forge: "gitlab", pr_url: "https://gitlab.example.com/g/r/-/merge_requests/1" })], ready: true, snapshots: 1 },
    ]);
    expect(notes[1]?.[0]?.body).toBe("The merge request is open.");
  });

  it("says that no person approved an automatic delivery, with the warning, and never calls its merged change open", () => {
    const merge = { state: "merged", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z", no_independent_check: true } as const;
    const pr_url = "https://github.com/o/r/pull/1";
    const [, auto] = replay([
      { runs: [ticket({ state: "merging" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "delivered", pr_url, delivered_by: "auto", merge })], ready: true, snapshots: 1 },
    ]);
    expect(auto?.[0]?.title).toBe("Delivered automatically: #12 Add a flag");
    expect(auto?.[0]?.body).toMatch(/^The change is merged\. No person approved it\. No independent check/);
    const [, approved] = replay([
      { runs: [ticket({ state: "delivering" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "delivered", pr_url, merge: { ...merge, state: "unknown" } })], ready: true, snapshots: 1 },
    ]);
    expect(approved?.[0]).toMatchObject({ title: "Delivered: #12 Add a flag", body: expect.stringMatching(/^The run is delivered\. BRT asked for an automatic merge and does not know/) });
    const [, refused] = replay([
      { runs: [ticket({ state: "merging" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "needs_attention", pr_url, attention_reason: "not merged automatically: a conflict. Look at it", merge: { ...merge, state: "refused" } })], ready: true, snapshots: 1 },
    ]);
    expect(refused?.[0]?.body).toMatch(/^not merged automatically: a conflict\. Look at it\. No independent check/);
    const [, ended] = replay([
      { runs: [ticket({ state: "delivering" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "delivered", pr_url, merge: { ...merge, state: "refused" } })], ready: true, snapshots: 1 },
    ]);
    expect(ended?.[0]?.body).toBe("The run is delivered. BRT merged nothing. Check the pull request on the forge.");
    const [, moved] = replay([
      { runs: [ticket({ state: "delivering" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "delivered", pr_url, merge: { ...merge, state: "refused", code: "head_moved" } })], ready: true, snapshots: 1 },
    ]);
    expect(moved?.[0]?.body).toBe("The run is delivered. BRT merged nothing. The pull request had a commit that BRT did not make when BRT last looked, so the delivered commit was not the last one there. Check the pull request on the forge.");
  });

  it("does not announce what changed while the page was away, also when the replay comes in one batch", () => {
    const notes = replay([
      { runs: [ticket({ state: "running" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "running" })], ready: false, snapshots: 1 },
      { runs: [ticket({ state: "to_evaluate" })], ready: true, snapshots: 2 },
      { runs: [ticket({ state: "delivered" })], ready: true, snapshots: 3 },
      { runs: [ticket({ state: "failed" })], ready: true, snapshots: 3 },
    ]);
    expect(notes.slice(0, 4).flat()).toEqual([]);
    expect(notes[4]?.map((n) => n.title)).toEqual(["Failed: #12 Add a flag"]);
  });

  it("says nothing when the user turned it off or the browser does not allow it", () => {
    const notes = replay([
      { runs: [ticket({ state: "running" })], ready: true, snapshots: 1, allowed: false },
      { runs: [ticket({ state: "to_evaluate" })], ready: true, snapshots: 1, allowed: false },
      { runs: [ticket({ state: "to_evaluate" })], ready: true, snapshots: 1, allowed: true },
    ]);
    expect(notes.flat()).toEqual([]);
  });

  it("says once that a change request needs a look, only with its own switch", () => {
    const at = (over: Partial<Run>) => byId(ticket({ state: "delivered", ...over }));
    const cr = { repo: "web", project: "o/web", url: "https://github.com/o/web/pull/1" };
    const play = (looksAllowed: boolean, steps: Partial<Run>[]) => {
      let seen: Seen | null = null;
      return steps.map((over) => {
        const result = decideNotes({ seen, runs: at(over), ready: true, snapshots: 1, allowed: true, looksAllowed });
        seen = result.seen;
        return result.notes.map((n) => `${n.title} | ${n.body}`);
      });
    };
    const steps: Partial<Run>[] = [{}, { pr_look: ["checks"] }, { pr_look: ["checks", "conflict"] }, {}, { pr_look: ["conflict"] }, { change_requests: [{ ...cr, look: ["changes_requested"] }] }];
    const title = "Needs a look: #12 Add a flag";
    expect(play(true, steps)).toEqual([
      [],
      [`${title} | The pull request needs a look: checks fail.`],
      [],
      [],
      [`${title} | The pull request needs a look: it conflicts with its base branch.`],
      [`${title} | Repo web: The pull request needs a look: a review asks for changes.`],
    ]);
    expect(play(false, steps).flat()).toEqual([]);
    expect(play(true, [{ pr_look: ["checks"] }, { pr_look: ["checks"] }]).flat()).toEqual([]);
  });

  describe("a muted project", () => {
    const alpha: Project = { id: "alpha", name: "Alpha", colour: "blue", repos: ["solar", "web"], workspaces: [] };
    const beta: Project = { id: "beta", name: "Beta", colour: "rose", repos: ["web"], workspaces: [] };
    const step = (runs: Run[], projects: Project[], muted: string[]) => ({ runs: byId(...runs), ready: true, snapshots: 1, allowed: true, projects, muted: new Set(muted) });
    const live = (before: Run[], after: Run[], projects: Project[], muted: string[]) => {
      const first = decideNotes({ seen: null, ...step(before, projects, muted) });
      const second = decideNotes({ seen: first.seen, ...step(after, projects, muted) });
      return { notes: second.notes, seen: second.seen };
    };

    it("gives no note for its runs, still notes the other projects and Other, and keeps the state it saw", () => {
      const before = [run({ id: "a", repo: "solar" }), run({ id: "b", repo: "web", project: "beta" }), run({ id: "o", repo: "dotfiles" })];
      const after = before.map((r) => ({ ...r, state: "to_evaluate" as const }));
      const { notes, seen } = live(before, after, [alpha, beta], ["alpha"]);
      expect(notes.map((n) => n.runId)).toEqual(["b", "o"]);
      // Unmuted later: the change it already saw is not announced late.
      expect(decideNotes({ seen, ...step(after, [alpha, beta], []) }).notes).toEqual([]);
    });

    it("uses the stored project of a run in a repo of two projects", () => {
      const before = [run({ id: "w1", repo: "web" }), run({ id: "w2", repo: "web", project: "beta" })];
      const after = before.map((r) => ({ ...r, state: "needs_attention" as const }));
      expect(live(before, after, [alpha, beta], ["beta"]).notes.map((n) => n.runId)).toEqual(["w1"]);
      expect(live(before, after, [alpha, beta], ["alpha"]).notes.map((n) => n.runId)).toEqual(["w2"]);
    });

    it("never mutes Other, and an id that names no project now mutes nothing", () => {
      const before = [run({ id: "o", repo: "dotfiles" }), run({ id: "a", repo: "solar", project: "gone" })];
      const after = before.map((r) => ({ ...r, state: "failed" as const }));
      expect(live(before, after, [alpha], ["other", "gone"]).notes.map((n) => n.runId)).toEqual(["o", "a"]);
    });

    it("changes nothing without projects: the same notes as with no mute, for random runs", () => {
      const states: RunState[] = ["queued", "running", "to_evaluate", "needs_attention", "needs_input", "delivered", "failed", "discarded"];
      const repos = ["solar", "web", "dotfiles"];
      let seed = 7;
      let notes = 0;
      const next = (n: number) => ((seed = (seed * 48271) % 2147483647), seed % n);
      for (let round = 0; round < 200; round++) {
        const before = Array.from({ length: 6 }, (_, i) => run({ id: `r${i}`, repo: repos[next(3)] as string, state: states[next(8)] as RunState, ...(next(2) ? { project: "alpha" } : {}) }));
        const after = before.map((r) => ({ ...r, state: states[next(8)] as RunState }));
        const plain = replay([
          { runs: before, ready: true, snapshots: 1 },
          { runs: after, ready: true, snapshots: 1 },
        ]);
        expect(live(before, after, [], ["alpha", "beta", "other"]).notes).toEqual(plain[1]);
        notes += plain[1]?.length ?? 0;
      }
      expect(notes).toBeGreaterThan(100);
    });
  });

  it("a second delivery stopped by a merge: the note says who merged and which commit is live", () => {
    const stopped = { base_merge: { count: 1 }, delivery_stopped: { commit: "3".repeat(40), merged: true as const }, pr_state: "merged" as const, merge: { state: "refused" as const, code: "not_open", merged_by: "forge" as const, delivered_commit: "3".repeat(40), method: "merge" as const, since: "2026-12-13T12:00:00.000Z" } };
    const [, notes] = replay([
      { runs: [ticket({ state: "delivering" })], ready: true, snapshots: 1 },
      { runs: [ticket({ state: "delivered", ...stopped })], ready: true, snapshots: 1 },
    ]);
    expect(notes?.map((note) => note.title)).toEqual([expect.not.stringContaining("automatically")]);
    expect(notes?.[0]?.body).toBe("The run is delivered. BRT did not merge this change. The pull request was merged on the forge. The pull request has the commit 3333333, which BRT delivered before, and that commit is merged. The commit with the new base was not pushed, and is not part of what was delivered.");
  });

  describe("a revert", () => {
    const delivered = (state?: NonNullable<Run["revert"]>["state"], over: Partial<NonNullable<Run["revert"]>> = {}) =>
      ticket({ state: "delivered", delivered_by: "auto", ...(state === undefined ? {} : { revert: { state, attempt: 1, requested_at: "2026-12-13T12:00:00.000Z", requested_by: { login: "0123abcd" }, merge_commit: "c".repeat(40), branch: "chore/GH-12-revert-ccccccc", ...over } }) });
    const notes = (...runs: Run[]) => replay(runs.map((r) => ({ runs: [r], ready: true, snapshots: 1 }))).map((step) => step.map((note) => note.title));

    it("tells once that it merged or did not, never that a person merged it", () => {
      expect(notes(delivered(), delivered("making"), delivered("waiting"), delivered("merged", { merged_by: "brt" }), delivered("merged", { merged_by: "brt" }))).toEqual([[], [], [], [expect.stringContaining("Revert merged automatically")], []]);
      expect(notes(delivered("waiting"), delivered("open", { held: true, reason: "automatic delivery is stopped" }), delivered("merged", { merged_by: "forge" }))).toEqual([[], [expect.stringContaining("Revert not merged")], []]);
      expect(notes(delivered("unknown"), delivered("merged", { merged_by: "forge" }))[1]).toEqual([expect.stringContaining("Revert merged on the forge")]);
      expect(notes(delivered("making"), delivered("failed"))[1]).toEqual([expect.stringContaining("Revert not made")]);
    });

    it("of each repo of a workspace run is told on its own, with the name of the repo", () => {
      const of = (api: "waiting" | "merged", web: "waiting" | "failed") => {
        const revert = delivered("waiting").revert as NonNullable<Run["revert"]>;
        const cr = (repo: string, over: Partial<typeof revert>) => ({ repo, project: `o/${repo}`, url: `https://github.com/o/${repo}/pull/7`, revert: { ...revert, ...over } });
        return ticket({ state: "needs_attention", workspace: "work", change_requests: [cr("api", { state: api, merged_by: "brt" }), cr("web", { state: web })] });
      };
      const steps = replay([of("waiting", "waiting"), of("merged", "waiting"), of("merged", "failed")].map((r) => ({ runs: [r], ready: true, snapshots: 1 })));
      expect(steps.map((step) => step.map((n) => `${n.title.split(":")[0]} | ${n.body.split(":")[0]}`))).toEqual([[], ["Revert merged automatically | Repo api"], ["Revert not made | Repo web"]]);
    });

    it("of an earlier change says so", () => {
      const of = (state: "waiting" | "merged"): Run => {
        const r = delivered(state, { merged_by: "brt" });
        delete r.delivered_by;
        return { ...r, earlier_merge: { state: "merged", delivered_commit: "d".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z", commit: "c".repeat(40) } };
      };
      expect(notes(of("waiting"), of("merged"))[1]).toEqual([expect.stringContaining("Revert of the earlier change merged automatically")]);
    });

    it("is not told late: not from the first snapshot and not after a reconnect", () => {
      expect(notes(delivered("open"))).toEqual([[]]);
      expect(replay([{ runs: [delivered("waiting")], ready: true, snapshots: 1 }, { runs: [delivered("open")], ready: true, snapshots: 2 }])[1]).toEqual([]);
    });
  });

  it("puts the number of runs that need the user in the title", () => {
    expect(documentTitle(0)).toBe("BRT Orchestrator");
    expect(documentTitle(2)).toBe("(2) BRT Orchestrator");
  });
});
