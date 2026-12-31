import { ACTIVITY_RUN_STATES, type EventEnvelope, type FeedActivity, type Run } from "@brt/protocol";
import { activityFrame } from "./activity.ts";

export const ACTIVITY_INTERVAL_MS = 2_000;
// A tool call that happened longer ago than this when it reached the server (by the runner's clock, corrected by the
// offset of its last heartbeat) is a backlog: the feed shows it as late, never as news.
export const ACTIVITY_LATE_MS = 10_000;
// timer: the last frame of a burst waits for it. call: tool_use_id of the call in the frame. newestMs: the newest
// runner time of a tool.started of the run, corrected.
type ActivityEntry = { frame: FeedActivity; sentMs: number; timer: NodeJS.Timeout | null; call: string; newestMs: number };

// What the activity lines need of the orchestrator.
export interface ActivityPort {
  closed(): boolean;
  // To every open page.
  send(frame: FeedActivity): void;
}

export class ActivityFeed {
  readonly #port: ActivityPort;
  // The last activity of each working run, for the feed. Memory only.
  readonly #activity = new Map<string, ActivityEntry>();
  // Per machine: server clock minus runner clock at its last heartbeat. Memory only; kept across reconnects.
  readonly #clockOffsetMs = new Map<string, number>();

  constructor(port: ActivityPort) {
    this.#port = port;
  }

  clockOffset(machineId: string, offsetMs: number): void {
    this.#clockOffsetMs.set(machineId, offsetMs);
  }

  // What a page gets when it connects.
  *frames(): Generator<FeedActivity> {
    for (const entry of this.#activity.values()) yield entry.frame;
  }

  note(run: Run, machineId: string, envelope: EventEnvelope): void {
    const event = envelope.event;
    if (!ACTIVITY_RUN_STATES.has(run.state) || this.#port.closed()) return;
    const entry = this.#activity.get(run.id);
    const nowMs = Date.now();
    if (event.type === "tool.started") {
      // Without a heartbeat since the server started, the runner's clock is taken as right.
      const runnerMs = Date.parse(envelope.ts) + (this.#clockOffsetMs.get(machineId) ?? 0);
      const happenedMs = Number.isFinite(runnerMs) ? Math.min(runnerMs, nowMs) : nowMs;
      const late = nowMs - happenedMs > ACTIVITY_LATE_MS || (entry !== undefined && happenedMs < entry.newestMs - ACTIVITY_LATE_MS / 2);
      const at = new Date(late ? happenedMs : nowMs).toISOString();
      const frame = activityFrame(run.id, at, event.name, event.input, late);
      if (entry === undefined) {
        this.#activity.set(run.id, { frame, sentMs: nowMs, timer: null, call: event.tool_use_id, newestMs: happenedMs });
        this.#port.send(frame);
        return;
      }
      if (late && happenedMs < entry.newestMs) return;
      entry.newestMs = Math.max(entry.newestMs, happenedMs);
      entry.call = event.tool_use_id;
      this.#queue(entry, frame);
      return;
    }
    if (entry === undefined || entry.frame.ended_at !== undefined) return;
    const ends = (event.type === "tool.finished" || event.type === "policy.denied") && event.tool_use_id === entry.call;
    const cut = event.type === "turn.ended" || event.type === "session.ended";
    if (!ends && !cut) return;
    this.#queue(entry, { ...entry.frame, ended_at: new Date(nowMs).toISOString(), ...(ends ? {} : { end_unknown: true }) });
  }

  #queue(entry: ActivityEntry, frame: FeedActivity): void {
    entry.frame = frame;
    if (entry.timer !== null) return;
    const wait = entry.sentMs + ACTIVITY_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      entry.sentMs = Date.now();
      this.#port.send(frame);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      entry.sentMs = Date.now();
      this.#port.send(entry.frame);
    }, wait);
    entry.timer.unref?.();
  }

  drop(runId: string): void {
    const entry = this.#activity.get(runId);
    if (entry === undefined) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    this.#activity.delete(runId);
  }

  close(): void {
    for (const id of [...this.#activity.keys()]) this.drop(id);
  }
}
