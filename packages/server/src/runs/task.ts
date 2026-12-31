import type { Run } from "@brt/protocol";
import type { Facts } from "./facts.ts";

// What the run is about: the task a person typed, which the server holds itself, else the ticket the runner read.
export type RunSubject = { repo: string; number?: number | undefined; ticket_key?: string | undefined; key?: string | undefined; title: string; body: string; url?: string | undefined; labels: readonly string[] };

export const subjectOf = (run: Run, facts: Pick<Facts, "ticket">): RunSubject | undefined =>
  run.task === undefined ? facts.ticket : { repo: run.repo, title: run.task.title, body: run.task.text, labels: [] };
