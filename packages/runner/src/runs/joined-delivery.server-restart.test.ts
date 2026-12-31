// A restart of the server alone while a session works, in a run with a cost limit.

import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Run } from "@brt/protocol";
import { events, settled, start, useJoined, type Joined } from "../testing/test-support-joined-delivery.ts";
import { waitFor } from "../testing/test-support.ts";

const top = await vi.hoisted(async () => (await import("../testing/test-support-ssh.ts")).joinedSsh());

describe("a server restart while a session works", () => {
  const { setUp } = useJoined(top);

  const turns = (joined: Joined, id: string) => events(joined, id).filter((e) => e.type === "message.user").length;
  const run = (joined: Joined, id: string) => joined.server.orchestrator.store.getRun(id) as Run;
  const working = (joined: Joined, id: string) => joined.server.orchestrator.store.eventsAfter(id, 0).findLast((row) => row.envelope.event.type === "session.started")?.envelope.session_id as string;

  // Waits for turn n of the run, restarts the server under it, and lets the turn end.
  async function restartedInTurn(joined: Joined, id: string, n: number, release: () => void, repeated: string | null, between?: (db: string) => void) {
    await waitFor(() => turns(joined, id) === n, 60_000);
    const session = working(joined, id);
    await joined.restartServer(between);
    // The repeat of the command of the stage is the last thing the server sends for it: every end would be before it.
    if (repeated !== null) await waitFor(() => joined.wire.sent().includes(`"command_id":"${id}:${repeated}"`), 10_000);
    expect(joined.wire.sent()).not.toMatch(new RegExp(`"type":"session.end"[^}]*"session_id":"${session}"`));
    const next = joined.holdTurns();
    release();
    return next;
  }

  const ended = (joined: Joined, id: string) => events(joined, id).filter((e) => e.type === "log" && e.level === "error");

  it("sends nothing that ends the session, in each stage of a run", async () => {
    const joined = await setUp();
    // The first change fails the gate, so that a fix round follows.
    writeFileSync(join(joined.ws, "agent-docs", "gates.json"), JSON.stringify({ api: { gates: [{ id: "test", cmd: "! grep -qx fixed fix.txt" }] } }));
    await joined.call("POST", "/api/auto-delivery/stop", {});
    let release = joined.holdTurns();
    const id = await start(joined, { limits: { max_cost_usd: 5 } });
    release = await restartedInTurn(joined, id, 1, release, null);
    release = await restartedInTurn(joined, id, 2, release, "fix:1");
    release = await restartedInTurn(joined, id, 3, release, "review:1");
    release();
    expect((await settled(joined, id)).state).toBe("to_evaluate");

    // The review spent money, so the request for changes goes to a new session.
    release = joined.holdTurns();
    await joined.call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
    release = await restartedInTurn(joined, id, 4, release, "implement:2");
    release();
    await waitFor(() => run(joined, id).state === "to_evaluate", 60_000);
    expect(ended(joined, id)).toEqual([]);
  });

  // The database as a server wrote it that did not store what a session.start gave. `spent`: a session whose cost that
  // server saw only after it had sent the instruction.
  const older = (spent?: string) => (path: string) => {
    const db = new DatabaseSync(path);
    db.exec("DELETE FROM events WHERE json_extract(envelope, '$.event.type') = 'session.requested'");
    if (spent !== undefined) {
      const changed = db.prepare("UPDATE events SET envelope = json_set(envelope, '$.event.usage.cost_usd_estimate', 0.5) WHERE json_extract(envelope, '$.session_id') = ? AND json_extract(envelope, '$.event.type') = 'usage.updated'").run(spent);
      expect(Number(changed.changes)).toBeGreaterThan(0);
    }
    db.close();
  };
  const reviewSession = (joined: Joined, id: string) => joined.server.orchestrator.store.eventsAfter(id, 0).findLast(({ envelope }) => envelope.event.type === "session.started" && envelope.event.stage === "review")?.envelope.session_id as string;

  it("keeps the session of a review fix that a server without the stored budget sent", async () => {
    const joined = await setUp();
    await joined.call("POST", "/api/auto-delivery/stop", {});
    joined.nextReviewFree(true);
    let release = joined.holdTurns();
    const id = await start(joined, { limits: { max_cost_usd: 5 } });
    await waitFor(() => turns(joined, id) === 1, 60_000);
    let next = joined.holdTurns();
    release();
    await waitFor(() => turns(joined, id) === 2, 60_000);
    release = joined.holdTurns();
    next();
    next = await restartedInTurn(joined, id, 3, release, "review-fix:1", older(reviewSession(joined, id)));
    next();
    await waitFor(() => run(joined, id).state === "to_evaluate", 60_000);
    expect(ended(joined, id)).toEqual([]);
  });

  it("keeps the session of a request for changes that such a server sent", async () => {
    const joined = await setUp();
    await joined.call("POST", "/api/auto-delivery/stop", {});
    joined.nextReviewFree();
    const id = await start(joined, { limits: { max_cost_usd: 5 } });
    expect((await settled(joined, id)).state).toBe("to_evaluate");
    const before = turns(joined, id);
    let release = joined.holdTurns();
    await joined.call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
    release = await restartedInTurn(joined, id, before + 1, release, "implement:2", older(reviewSession(joined, id)));
    release();
    await waitFor(() => run(joined, id).state === "to_evaluate", 60_000);
    expect(ended(joined, id)).toEqual([]);
  });

  it("keeps the session that such a server started after a lost one and a raised limit", async () => {
    const joined = await setUp();
    await joined.call("POST", "/api/auto-delivery/stop", {});
    let release = joined.holdTurns();
    const id = await start(joined, { limits: { max_cost_usd: 5 } });
    release = await lostRaisedAndContinued(joined, id, release, 1);
    release = await restartedInTurn(joined, id, 2, release, "implement:2", older());
    release();
    await waitFor(() => run(joined, id).state === "to_evaluate", 60_000);
    expect(ended(joined, id)).toEqual([]);
  });

  async function lostRaisedAndContinued(joined: Joined, id: string, release: () => void, n: number) {
    await waitFor(() => turns(joined, id) === n, 60_000);
    await joined.restartRunner();
    release();
    await waitFor(() => run(joined, id).state === "needs_attention" && joined.server.orchestrator.listMachines().some((machine) => machine.online), 60_000);
    await joined.call("POST", `/api/runs/${id}/cost-limit`, { max_cost_usd: 9 });
    const next = joined.holdTurns();
    await joined.call("POST", `/api/runs/${id}/messages`, { text: "Go on." });
    return next;
  }

  it("goes on after a session was lost with its cost unknown and the limit was raised", async () => {
    const joined = await setUp();
    await joined.call("POST", "/api/auto-delivery/stop", {});
    let release = joined.holdTurns();
    const id = await start(joined, { limits: { max_cost_usd: 5 } });
    release = await lostRaisedAndContinued(joined, id, release, 1);
    release = await restartedInTurn(joined, id, 2, release, "implement:2");
    release();
    await waitFor(() => run(joined, id).state === "to_evaluate", 60_000);
    expect(ended(joined, id)).toEqual([]);
  });

  it("goes on after the same with a part of the cost of the run reported", async () => {
    const joined = await setUp();
    await joined.call("POST", "/api/auto-delivery/stop", {});
    const id = await start(joined, { limits: { max_cost_usd: 5 } });
    expect((await settled(joined, id)).state).toBe("to_evaluate");
    const before = turns(joined, id);
    let release = joined.holdTurns();
    await joined.call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
    release = await lostRaisedAndContinued(joined, id, release, before + 1);
    release = await restartedInTurn(joined, id, before + 2, release, "implement:3");
    release();
    await waitFor(() => run(joined, id).state === "to_evaluate", 60_000);
  });
});
