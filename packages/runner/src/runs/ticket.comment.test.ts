import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RUN_RECORD } from "./run-record.ts";
import type { TicketRef, Tracker } from "../forge/adapters.ts";
import { TwgError } from "../forge/jira.ts";
import { createWorkspaceManager, type WorkspaceManager } from "../workspace/workspace.ts";
import { must, waitFor } from "../testing/test-support.ts";
import { GATES, clonePath, deliverOf, gh, hub, makeRunner, ofType, restartRunner, runners, stateDir, stopRunner, ticketStart, useTicketFixture, WORKFLOW_ENV, writeGates, ws } from "../testing/ticket-test-support.ts";

describe("ticket runs", () => {
  useTicketFixture();

  const PR = "https://github.com/acmeco/solar/pull/7";
  // A Jira-like tracker whose comment waits while `hold` is set and fails while `fail` is set; with `notSent` the
  // failure says that no request reached Jira, as twg's AUTH_REQUIRED does.
  const fakeJira = () => {
    const state = {
      comments: [] as { ref: TicketRef; body: string }[],
      calls: 0,
      fail: null as string | null,
      notSent: false,
      hold: null as Promise<void> | null,
      holdRead: null as Promise<void> | null,
    };
    const tracker: Tracker = {
      name: "jira",
      reads_keys: true,
      label: (ref) => ref.key ?? `#${ref.number}`,
      read: async (ref) => {
        if (ref.key === "PROJ-2" && state.holdRead) await state.holdRead;
        return { title: "Crash on start", body: "It breaks.", labels: [] };
      },
      comment: async (ref, bodyFile) => {
        state.calls++;
        const body = readFileSync(bodyFile, "utf8");
        if (state.hold) await state.hold;
        if (state.fail !== null) {
          const error = new TwgError(state.fail);
          error.not_sent = state.notSent;
          throw error;
        }
        state.comments.push({ ref, body });
        return "https://tracker.example/browse/PROJ-123?focusedCommentId=1";
      },
    };
    return { state, tracker };
  };
  const recordOf = () => JSON.parse(readFileSync(join(stateDir, "runs", "r1", RUN_RECORD), "utf8")) as Record<string, unknown>;
  const writeRecord = (record: Record<string, unknown>) => writeFileSync(join(stateDir, "runs", "r1", RUN_RECORD), JSON.stringify(record));
  // Prepare r1 for PROJ-123 with TRACKER=jira, one gate round, delivered.
  const deliveredKeyed = async (): Promise<void> => {
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="jira"\n${WORKFLOW_ENV}`);
    await hub.command("c1", ticketStart("r1", { ticket: { key: "PROJ-123" } }));
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    writeFileSync(join(clonePath("r1"), "ok.txt"), "ok\n");
    await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
    await waitFor(() => ofType("r1", "gates.finished").length === 2);
    const tree = must(ofType("r1", "diff.captured")[0]?.tree);
    await hub.command("d1", { ...deliverOf(tree), commit_title: "feat(PROJ-123): add ok file", pr_title: "feat(PROJ-123): add ok file" });
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);
    expect(ofType("r1", "delivery.finished")[0]).toMatchObject({ ok: true, pr_url: PR });
  };
  const commented = () => ofType("r1", "ticket.commented");

  it("comments once on the ticket after a delivery, through the tracker the run was prepared with, and keeps the result", async () => {
    const jira = fakeJira();
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TRACKER="jira"\n${WORKFLOW_ENV}`);
    const first = makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    expect(hub.frames.find((f) => f.type === "hello")).toMatchObject({ capabilities: ["ticket", "ticket_key", "ticket_lookup", "local_copy_start", "remote_branch_start", "forge_protection", "merge", "base_merge", "change_request_check", "revert", "result_only", "memory", "file_read", "push_branch", "resume_session", "typed_task", "plan_step", "ticket_comment", "ticket_comment_retry", "ticket_comment_merge", "read_only_prompt", "workspace", "workspace_pick", "workspace_merge", "plan_workspace"] });
    await hub.command("c1", ticketStart("r1", { ticket: { key: "PROJ-123" } }));
    expect(recordOf()).toMatchObject({ tracker: "jira", key: "PROJ-123" });
    expect(await hub.command("t0", { type: "ticket.comment", run_id: "r1" })).toMatchObject({ ok: true });
    await waitFor(() => commented().length === 1);
    expect(commented()[0]).toEqual({ type: "ticket.commented", ok: false, tracker: "jira", ticket: "PROJ-123", pr_urls: [], error: "the run has no delivered change request to name in the comment", not_written: true });
    expect(jira.state.calls).toBe(0);
    await stopRunner(first.runner);

    await restartRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    writeFileSync(join(clonePath("r1"), "ok.txt"), "ok\n");
    await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
    await waitFor(() => ofType("r1", "gates.finished").length === 2);
    await hub.command("d1", { ...deliverOf(must(ofType("r1", "diff.captured")[0]?.tree)), commit_title: "feat(PROJ-123): add ok file", pr_title: "feat(PROJ-123): add ok file" });
    await waitFor(() => ofType("r1", "delivery.finished").length === 1);

    // A later TRACKER does not change the tracker of the run.
    writeFileSync(join(ws, "agent-docs", "workflow.env"), WORKFLOW_ENV);
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 2);
    const done = { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: [PR], url: "https://tracker.example/browse/PROJ-123?focusedCommentId=1" };
    expect(commented()[1]).toEqual(done);
    expect(jira.state.comments).toEqual([
      {
        ref: { project: "acmeco/solar", ticket_key: "PROJ", number: 123, key: "PROJ-123" },
        body: `The change for PROJ-123 is delivered. Nothing was merged.\n\nChange requests:\n\n- [${PR}](${PR})\n\nWritten by BRT, run r1.\n`,
      },
    ]);
    expect(recordOf()).toMatchObject({ ticket_comment: done });
    expect(recordOf()).not.toHaveProperty("ticket_comment_started");

    // After a restart: the same command id again (resume) and a new one repeat the result without a second comment.
    await stopRunner(must(runners.at(-1)));
    await restartRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 3);
    await hub.command("t2", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 4);
    expect(commented().slice(2)).toEqual([done, done]);
    expect(jira.state.calls).toBe(1);
    expect(gh.calls().filter((c) => c[0] === "issue")).toEqual([]);
  });

  it("writes what the command says of a merge on the forge", async () => {
    const jira = fakeJira();
    makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    await hub.command("t1", { type: "ticket.comment", run_id: "r1", merge: "none", merged_by: "forge" });
    await waitFor(() => commented().length === 1);
    expect(jira.state.comments[0]?.body).toContain("The change for PROJ-123 is merged on the forge, not by BRT.\n");
  });

  it("writes one comment while a second ticket.comment comes during the first, keeps a failed one, and holds no slot", async () => {
    const jira = fakeJira();
    makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    let release = () => {};
    jira.state.hold = new Promise<void>((resolve) => (release = resolve));
    jira.state.fail = "twg is not logged in on this machine: run 'twg login' as the runner's user (AUTH_REQUIRED)";
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => jira.state.calls === 1);
    expect(recordOf()).toMatchObject({ ticket_comment_started: true });
    await hub.command("t2", { type: "ticket.comment", run_id: "r1" });

    // Capacity is 2: a run that prepares and the comment of r1 leave room for one more run.
    let releaseRead = () => {};
    jira.state.holdRead = new Promise<void>((resolve) => (releaseRead = resolve));
    const r2 = hub.command("s2", ticketStart("r2", { ticket: { key: "PROJ-2" } }));
    expect(await hub.command("s3", ticketStart("r3"))).toMatchObject({ ok: true });
    releaseRead();
    await r2;

    release();
    await waitFor(() => commented().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jira.state.calls).toBe(1);
    expect(commented()).toEqual([{ type: "ticket.commented", ok: false, tracker: "jira", ticket: "PROJ-123", pr_urls: [PR], error: jira.state.fail }]);
    expect(ofType("r1", "delivery.finished")).toHaveLength(1);
    await hub.command("t3", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 2);
    expect(jira.state.calls).toBe(1);
  });

  const AUTH = "twg is not logged in on this machine: run 'twg login' as the runner's user (AUTH_REQUIRED)";
  const retry = { type: "ticket.comment", run_id: "r1", retry: true } as const;

  it("writes the comment again when a human asks after a failure that reached no tracker, and only then", async () => {
    const jira = fakeJira();
    makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    jira.state.fail = AUTH;
    jira.state.notSent = true;
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 1);
    const notWritten = { type: "ticket.commented", ok: false, tracker: "jira", ticket: "PROJ-123", pr_urls: [PR], error: AUTH, not_written: true };
    expect(commented()[0]).toEqual(notWritten);
    expect(recordOf()).toMatchObject({ ticket_comment: notWritten });

    // Without retry the stored failure is repeated.
    await hub.command("t2", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 2);
    expect(jira.state.calls).toBe(1);

    // The human logged in and asks again.
    jira.state.fail = null;
    let release = () => {};
    jira.state.hold = new Promise<void>((resolve) => (release = resolve));
    expect(await hub.command("t3", retry)).toMatchObject({ ok: true });
    await waitFor(() => jira.state.calls === 2);
    expect(recordOf()).toMatchObject({ ticket_comment_started: true });
    expect(recordOf()).not.toHaveProperty("ticket_comment");
    await hub.command("t4", retry);
    release();
    await waitFor(() => commented().length === 3);
    const done = { type: "ticket.commented", ok: true, tracker: "jira", ticket: "PROJ-123", pr_urls: [PR], url: "https://tracker.example/browse/PROJ-123?focusedCommentId=1" };
    expect(commented()[2]).toEqual(done);
    expect(jira.state.comments).toHaveLength(1);

    // A written comment is repeated, also after a restart and to a retry with the same or a new id.
    await stopRunner(must(runners.at(-1)));
    await restartRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await hub.command("t3", retry);
    await hub.command("t5", retry);
    await waitFor(() => commented().length === 5);
    expect(commented().slice(3)).toEqual([done, done]);
    expect(jira.state.calls).toBe(2);
    expect(jira.state.comments).toHaveLength(1);
  });

  it("does not write again on a retry when the failure may have come after the comment was written", async () => {
    const jira = fakeJira();
    makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    jira.state.fail = "twg jira workitem comment create failed: connection reset by peer";
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 1);
    expect(commented()[0]).not.toHaveProperty("not_written");
    jira.state.fail = null;
    await hub.command("t2", retry);
    await waitFor(() => commented().length === 2);
    expect(commented()[1]).toEqual(commented()[0]);
    expect(jira.state.calls).toBe(1);
  });

  it("does not write again on a retry after a restart in the middle of a comment", async () => {
    const jira = fakeJira();
    const first = makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    await stopRunner(first.runner);
    writeRecord({ ...recordOf(), ticket_comment_started: true });
    await restartRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await hub.command("t1", retry);
    await waitFor(() => commented().length === 1);
    expect(commented()[0]).toMatchObject({ ok: false, error: expect.stringContaining("may or may not have been written") });
    expect(commented()[0]).not.toHaveProperty("not_written");
    await hub.command("t2", retry);
    await waitFor(() => commented().length === 2);
    expect(jira.state.calls).toBe(0);
  });

  it("keeps the workspace of a run while its comment is written, and sweeps it after", async () => {
    const jira = fakeJira();
    const real = createWorkspaceManager({ state_dir: stateDir, kit_root: null, fetch_timeout_ms: 5000, log: () => {} });
    let expired = false;
    const workspaces: WorkspaceManager = { ...real, sweep: (live, ttl) => real.sweep(live, expired ? 0 : ttl) };
    makeRunner(undefined, null, { trackers: { jira: jira.tracker }, workspaces, sweep_ms: 10 });
    await deliveredKeyed();
    let release = () => {};
    jira.state.hold = new Promise<void>((resolve) => (release = resolve));
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => jira.state.calls === 1);
    expired = true;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(clonePath("r1"))).toBe(true);
    release();
    await waitFor(() => commented().length === 1);
    expect(commented()[0]).toMatchObject({ ok: true });
    await waitFor(() => !existsSync(join(stateDir, "runs", "r1")));
  });

  it("holds the idle doctor back while the comment is written, and stops it when an answered command comes again", async () => {
    const jira = fakeJira();
    const lines: string[] = [];
    makeRunner(undefined, null, { trackers: { jira: jira.tracker }, idle_doctor: true, doctor_check_ms: 30, log: (_level, message) => lines.push(message) });
    const started = () => lines.filter((line) => line.startsWith("doctor solar: running")).length;
    writeGates({});
    await waitFor(() => hub.frames.some((f) => f.type === "hello"));
    writeGates(GATES);
    await deliveredKeyed();
    let release = () => {};
    jira.state.hold = new Promise<void>((resolve) => (release = resolve));
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => jira.state.calls === 1);
    writeGates({ solar: { gates: [{ id: "long", cmd: "sleep 30" }] } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = started();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(started()).toBe(before);
    release();
    await waitFor(() => started() === before + 1);
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => lines.findLastIndex((line) => line.includes("stopped (a run needs the machine)")) > lines.findLastIndex((line) => line.startsWith("doctor solar: running")));
  });

  it("does not call the tracker again after a restart in the middle of a comment, and says the comment may exist", async () => {
    const jira = fakeJira();
    const first = makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    await stopRunner(first.runner);
    writeRecord({ ...recordOf(), ticket_comment_started: true });
    await restartRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 1);
    expect(commented()[0]).toEqual({
      type: "ticket.commented",
      ok: false,
      tracker: "jira",
      ticket: "PROJ-123",
      pr_urls: [PR],
      error: "the runner stopped while it wrote the comment, so the comment may or may not have been written; check the ticket",
    });
    expect(jira.state.calls).toBe(0);
    await hub.command("t2", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 2);
    expect(jira.state.calls).toBe(0);
  });

  it.each([
    ["a link that is not a plain web link", { pr_url: `${PR})` }, "the change request link is not a plain web link, so it is not written on the ticket"],
    ["a key that is not like PROJ-123", { key: "--body-file=/etc/passwd" }, "the ticket key in the run record is not like PROJ-123"],
  ])("refuses to comment with %s in the run record", async (_name, change, error) => {
    const jira = fakeJira();
    const first = makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    await stopRunner(first.runner);
    const record = recordOf() as { delivery: { finished: Record<string, unknown> } } & Record<string, unknown>;
    if ("pr_url" in change) record.delivery.finished.pr_url = change.pr_url;
    else record.key = change.key;
    writeRecord(record);
    await restartRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await hub.command("t1", { type: "ticket.comment", run_id: "r1" });
    await waitFor(() => commented().length === 1);
    expect(commented()[0]).toMatchObject({ ok: false, error });
    expect(jira.state.calls).toBe(0);
  });

  it.each([["merged", true], ["closed", false]] as const)("names the change request of the earlier delivery when a second one was stopped because it is %s: %s", async (change_request, ok) => {
    const jira = fakeJira();
    const first = makeRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await deliveredKeyed();
    await stopRunner(first.runner);
    const record = recordOf() as { delivery: Record<string, unknown> } & Record<string, unknown>;
    record.delivery.finished = { type: "delivery.finished", ok: false, branch: "feature/PROJ-123", failed_step: "push", error: "x", stopped: { code: "not_open", change_request } };
    writeRecord(record);
    await restartRunner(undefined, null, { trackers: { jira: jira.tracker } });
    await hub.command("t1", { type: "ticket.comment", run_id: "r1", merge: "none", merged_by: "forge" });
    await waitFor(() => commented().length === 1);
    expect(commented()[0]).toMatchObject(ok ? { ok, pr_urls: [PR] } : { ok, pr_urls: [], not_written: true });
    expect(jira.state.calls).toBe(ok ? 1 : 0);
  });
});
