import { Event, EventEnvelope, originMayWrite, type StoredEvent } from "@brt/protocol";
import { z } from "zod";

export interface UnknownFeedEvent {
  cursor: number;
  unknownType: string;
  envelope: Omit<EventEnvelope, "event">;
}

export type FeedEvent = StoredEvent | UnknownFeedEvent;

const KNOWN_TYPES = new Set<string>(Event.options.map((o) => o.shape.type.value));

export const isUnknownEvent = (e: FeedEvent): e is UnknownFeedEvent => "unknownType" in e;

// The one gate between the server and every reader of events: a row a runner wrote of a type only the server writes
// is never read, also from history stored before the server refused such rows. An unknown type is only a placeholder.
export const readableEvent = (e: FeedEvent): boolean => isUnknownEvent(e) || originMayWrite(e.envelope);

// A newer server may send event types this UI does not know yet. Keep them (with their cursor) instead of
// rejecting the whole frame, so the transcript can show a placeholder and the cursor stays correct.
const LenientEventFrame = z.object({
  type: z.literal("event"),
  event: z.object({
    cursor: z.number().int().positive(),
    envelope: EventEnvelope.extend({ event: z.looseObject({ type: z.string() }) }),
  }),
});

export function decodeFeedEvent(json: unknown): UnknownFeedEvent | null {
  const parsed = LenientEventFrame.safeParse(json);
  if (!parsed.success) return null;
  const { event, ...head } = parsed.data.event.envelope;
  if (KNOWN_TYPES.has(event.type)) return null;
  return { cursor: parsed.data.event.cursor, unknownType: event.type, envelope: head };
}
