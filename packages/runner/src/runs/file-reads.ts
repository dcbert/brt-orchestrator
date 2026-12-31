import { homedir } from "node:os";
import { MAX_READ_FILE_BYTES, MAX_READ_LINE, type FileReadReason, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { redactApart } from "../session/redact-apart.ts";
import { collectSecretValues, secretValuesFromEnv } from "../session/redact.ts";
import { FileReadRefused, readChangedFile } from "../workspace/file-read.ts";
import type { TicketRecord } from "./run-record.ts";
import type { TicketRun } from "./run-state.ts";
import { errorText } from "./run-state.ts";

type Ask = Extract<ServerFrame, { type: "file.read" }>;
type Answer = Extract<RunnerFrame, { type: "file.content" }>;

export const MAX_FILE_READS = 4;

interface FileReadPort {
  ticketOf(runId: string): TicketRun | null;
  tamperedNow(run: TicketRun): string | null;
  send(answer: Answer): void;
  log(level: "warn", message: string, runId: string): void;
  redactTimeoutMs?: number | undefined;
  redactScript?: URL | undefined;
}

// The clone that captured this tree against this base commit, else undefined.
function cloneOf(record: TicketRecord, ask: Ask): string | undefined {
  if (record.repos === undefined) {
    if (ask.repo !== undefined) return undefined;
    return record.captures?.some((c) => c.tree === ask.tree && c.base_sha === ask.base_sha) ? record.path : undefined;
  }
  const repo = record.repos.find((r) => r.repo === ask.repo);
  return repo !== undefined && repo.base_sha === ask.base_sha && repo.captured?.includes(ask.tree) ? repo.path : undefined;
}

export function fileReads(port: FileReadPort) {
  let reading = 0;

  async function read(ask: Ask): Promise<Omit<Answer, "type" | "request_id">> {
    const run = port.ticketOf(ask.run_id);
    if (run === null) throw new FileReadRefused("gone");
    // A step that rewrites the clone changes guarded files on purpose; the check below must not run in its middle.
    if (run.busy > 0 || run.merging_base.size > 0 || run.record.base_checkout_open) throw new FileReadRefused("working");
    if (port.tamperedNow(run) !== null) throw new FileReadRefused("tampered");
    const clone = cloneOf(run.record, ask);
    if (clone === undefined) throw new FileReadRefused("not_captured");
    const found = await readChangedFile(clone, ask);
    const home = process.env.HOME ?? homedir();
    const known = [...secretValuesFromEnv(process.env), ...collectSecretValues({ home })];
    const sides = (["old", "new"] as const).filter((side) => found[side] !== undefined);
    const texts = sides.map((side) => found[side] as string);
    if (texts.some((text) => text.split("\n").some((line) => line.length > MAX_READ_LINE))) throw new FileReadRefused("long_line");
    const redacted = await redactApart(texts, known, port.redactTimeoutMs, port.redactScript);
    if (redacted === null) throw new FileReadRefused("slow");
    const answer: Omit<Answer, "type" | "request_id"> = { redacted: 0 };
    for (const [i, side] of sides.entries()) {
      const shown = redacted[i] as (typeof redacted)[number];
      // A replaced value can be longer than the value.
      if (Buffer.byteLength(shown.text) > MAX_READ_FILE_BYTES) throw new FileReadRefused("too_large");
      answer[side] = shown.text;
      answer.redacted = (answer.redacted ?? 0) + shown.lines;
    }
    return answer;
  }

  return async (ask: Ask): Promise<void> => {
    const answer = (body: Omit<Answer, "type" | "request_id">): void => port.send({ type: "file.content", request_id: ask.request_id, ...body });
    const refused = (reason: FileReadReason): void => answer({ error_code: reason });
    if (reading >= MAX_FILE_READS) return refused("busy");
    reading++;
    try {
      answer(await read(ask));
    } catch (error) {
      if (error instanceof FileReadRefused) return refused(error.reason);
      // git names the object or the path in its error, never the content of a file.
      port.log("warn", `a file of the change could not be read: ${errorText(error)}`, ask.run_id);
      refused("failed");
    } finally {
      reading--;
    }
  };
}
