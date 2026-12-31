import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TicketKey, type TicketCommentMerge, type Event } from "@brt/protocol";
import { DEFAULT_FORGE, DEFAULT_TRACKER, type ForgeOptions, type TicketRef, type Tracker } from "../forge/adapters.ts";
import { isWebLink, ticketCommentBody, workspaceCommentBody, type CommentLink, type RepoMerges } from "../delivery/deliver.ts";
import { saveRecord, type TicketRecord } from "./run-record.ts";
import type { WorkspaceManager } from "../workspace/workspace.ts";
import { type EmitFor, type TicketRun, errorText, openedUrl, forgeOptions } from "./run-state.ts";

export interface TicketCommentPorts {
  trackerFor: (name: string | undefined, trackerOptions?: ForgeOptions) => Tracker | { error: string };
  // false when the record is not on disk.
  persist: (run: TicketRun) => boolean;
  emitFor: EmitFor;
  workspaces: Pick<WorkspaceManager, "touch">;
}

export function ticketComments(ports: TicketCommentPorts) {
  const { trackerFor, persist, emitFor, workspaces } = ports;

  type TicketCommented = Extract<Event, { type: "ticket.commented" }>;
  type CommentMerge = { merge?: TicketCommentMerge | undefined; merged_by?: "forge" | undefined; repos?: RepoMerges | undefined };
  const UNSURE = "the runner stopped while it wrote the comment, so the comment may or may not have been written; check the ticket";

  // What the comment needs, or the event that says why there is none. The tracker is the one the run was prepared
  // with; GitHub for a record that names none.
  function commentPlan(record: TicketRecord, merge: CommentMerge = {}): { event: TicketCommented; tracker?: Tracker; ref?: TicketRef; body?: string } {
    const name = record.tracker ?? DEFAULT_TRACKER;
    // GitHub issues of a GitHub forge are on the recorded forge host.
    const tracker = trackerFor(name, name === (record.forge ?? DEFAULT_FORGE) ? forgeOptions(record.forge_host, "origin") : {});
    const ref: TicketRef = { project: record.project, ticket_key: record.ticket_key, number: record.number };
    if (record.key !== undefined) ref.key = record.key;
    const ticket = "error" in tracker ? (record.key ?? `${record.ticket_key}-${record.number}`) : tracker.label(ref);
    const event: TicketCommented = { type: "ticket.commented", ok: false, tracker: name, ticket, pr_urls: [] };
    const refused = (error: string): { event: TicketCommented } => ({ event: { ...event, error, not_written: true } });
    if ("error" in tracker) return refused(`the tracker "${name}" of run ${record.run_id} is not supported on this runner`);
    if (record.key !== undefined && !TicketKey.safeParse(record.key).success) return refused("the ticket key in the run record is not like PROJ-123");
    const finished = record.delivery.finished;
    if (record.repos !== undefined) {
      if (finished?.ok !== true) return refused("the run has no delivered change request to name in the comment");
      const last = record.delivery.repos ?? [];
      const links: CommentLink[] = record.repos.flatMap((repo) => {
        const url = openedUrl(repo);
        if (url === undefined || !isWebLink(url)) return [];
        return [last.includes(repo.repo) ? { repo: repo.repo, url } : { repo: repo.repo, url, no_longer_changed: true }];
      });
      if (links.length === 0) return refused("no change request link of the run is a plain web link, so none is written on the ticket");
      return { event: { ...event, pr_urls: links.map((link) => link.url) }, tracker, ref, body: workspaceCommentBody(ticket, record.branch, links, record.run_id, merge.merge, merge.repos) };
    }
    // Stopped because the change request of the earlier delivery is merged: that one is the delivery.
    const prUrl = finished?.ok === true ? finished.pr_url : finished?.stopped?.change_request === "merged" ? record.delivery.opened_url : undefined;
    if (prUrl === undefined) return refused("the run has no delivered change request to name in the comment");
    if (!isWebLink(prUrl)) return refused("the change request link is not a plain web link, so it is not written on the ticket");
    return { event: { ...event, pr_urls: [prUrl] }, tracker, ref, body: ticketCommentBody(ticket, [prUrl], record.run_id, merge.merge, merge.merged_by) };
  }

  // The result is kept in the record. "started" is saved before the tracker is called: after a crash in between, the
  // runner does not call it again, since a missing comment is better than two.
  function saveComment(run: TicketRun, event: TicketCommented): void {
    run.record.ticket_comment = event;
    delete run.record.ticket_comment_started;
    persist(run);
    emitFor(run.record.run_id, null, null, event);
  }

  async function writeComment(run: TicketRun, merge: CommentMerge = {}): Promise<void> {
    const { record } = run;
    const plan = commentPlan(record, merge);
    if (!plan.tracker || !plan.ref || plan.body === undefined) {
      emitFor(record.run_id, null, null, plan.event);
      return;
    }
    const event = plan.event;
    try {
      const bodyFile = join(record.run_dir, "ticket-comment.md");
      writeFileSync(bodyFile, plan.body);
      record.ticket_comment_started = true;
      saveRecord(record);
    } catch (err) {
      delete record.ticket_comment_started;
      emitFor(record.run_id, null, null, { ...event, error: `the comment was not written: ${errorText(err)}`, not_written: true });
      return;
    }
    try {
      const url = await plan.tracker.comment(plan.ref, join(record.run_dir, "ticket-comment.md"));
      if (url !== null) event.url = url;
      event.ok = true;
    } catch (err) {
      event.error = errorText(err);
      if (err instanceof Error && (err as { not_sent?: unknown }).not_sent === true) event.not_written = true;
    }
    saveComment(run, event);
  }

  // retry: a human asked again. Only a stored failure that reached no tracker is written again.
  function commentOnce(run: TicketRun, retry = false, merge: CommentMerge = {}): void {
    const { record } = run;
    const stored = record.ticket_comment;
    if (stored !== undefined && !(retry && !stored.ok && stored.not_written === true && run.commenting === null)) {
      emitFor(record.run_id, null, null, stored);
      return;
    }
    if (run.commenting !== null) return;
    if (record.ticket_comment_started) {
      const event = { ...commentPlan(record).event, ok: false, error: UNSURE };
      delete event.not_written;
      saveComment(run, event);
      return;
    }
    delete record.ticket_comment;
    run.commenting = writeComment(run, merge)
      .catch((err: unknown) => emitFor(record.run_id, null, null, { type: "log", level: "error", message: `brt runner: ${errorText(err)}` }))
      .finally(() => {
        run.commenting = null;
        workspaces.touch(record.run_id);
      });
  }

  return { commentOnce };
}
