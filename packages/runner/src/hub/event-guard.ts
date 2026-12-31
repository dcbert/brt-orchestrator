import { Event, runnerMayWrite, type EventEnvelope } from "@brt/protocol";
import { z } from "zod";

export const MAX_MESSAGE_TEXT = 100_000;
export const MAX_TOOL_INPUT_JSON = 100_000;
export const MAX_LOG_MESSAGE = 4_000;
export const EVENTS_BATCH = 200;
export const EVENTS_BATCH_BYTES = 1_000_000;

const marker = (dropped: number, total: number) => `\n[brt runner: truncated, ${dropped} of ${total} characters dropped]`;

function capText(text: string, cap: number): string {
  return text.length <= cap ? text : `${text.slice(0, cap)}${marker(text.length - cap, text.length)}`;
}

// A reason that reaches the run's attention text and the webhook: no control character but newline and tab, and
// no longer than a log message.
export function reasonText(text: string): string {
  const kept = [...text].filter((c) => {
    const code = c.charCodeAt(0);
    return c === "\n" || c === "\t" || (code >= 0x20 && (code < 0x7f || code > 0x9f));
  });
  return capText(kept.join(""), MAX_LOG_MESSAGE);
}

// Big fields are cut before they reach the spool, so one huge message cannot block a frame or the server.
export function capEvent(event: Event): Event {
  switch (event.type) {
    case "message.assistant":
    case "message.user":
      return event.text.length <= MAX_MESSAGE_TEXT ? event : { ...event, text: capText(event.text, MAX_MESSAGE_TEXT) };
    case "tool.started": {
      let json: string;
      try {
        json = JSON.stringify(event.input) ?? "";
      } catch {
        return { ...event, input: "[brt runner: tool input could not be serialised]" };
      }
      return json.length <= MAX_TOOL_INPUT_JSON ? event : { ...event, input: capText(json, MAX_TOOL_INPUT_JSON) };
    }
    case "log":
      return event.message.length <= MAX_LOG_MESSAGE ? event : { ...event, message: capText(event.message, MAX_LOG_MESSAGE) };
    case "gates.finished": {
      if (event.capture_error === undefined) return event;
      const reason = reasonText(event.capture_error);
      return reason === event.capture_error ? event : { ...event, capture_error: reason };
    }
    default:
      return event;
  }
}

// The event as it will be stored: capped and valid. An invalid event becomes a log error in its place, so the
// seq it would have taken stays filled.
export function guardEvent(event: Event): Event {
  if (!runnerMayWrite(event.type)) {
    return { type: "log", level: "error", message: capText(`brt runner dropped a ${String(event.type)} event: only the orchestrator writes it`, MAX_LOG_MESSAGE) };
  }
  const capped = capEvent(event);
  const parsed = Event.safeParse(capped);
  if (parsed.success) return parsed.data;
  const type = typeof (event as { type?: unknown } | null)?.type === "string" ? (event as { type: string }).type : "unknown";
  return {
    type: "log",
    level: "error",
    message: capText(`brt runner dropped a ${type} event that does not match the protocol: ${z.prettifyError(parsed.error)}`, MAX_LOG_MESSAGE),
  };
}

// Splits envelopes into frames of at most maxCount events and about maxBytes of JSON. An event bigger than
// maxBytes travels alone.
export function batchEvents(envelopes: readonly EventEnvelope[], maxCount = EVENTS_BATCH, maxBytes = EVENTS_BATCH_BYTES): EventEnvelope[][] {
  const batches: EventEnvelope[][] = [];
  let current: EventEnvelope[] = [];
  let bytes = 0;
  for (const envelope of envelopes) {
    const size = Buffer.byteLength(JSON.stringify(envelope)) + 1;
    if (current.length > 0 && (current.length >= maxCount || bytes + size > maxBytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(envelope);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
