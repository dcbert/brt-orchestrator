import type { TranscriptItem } from "./build.ts";

const LAST_JSON = /(?:^|\n)```json[^\n]*\n([\s\S]*?)\n```\s*$/;
// How far back the message of a report is: the end of its turn and a few lines of the runner stand between them.
const LOOK_BACK = 12;

// Takes the JSON of a report out of the message that ends with it. Only when the runner read the same value from it:
// otherwise the message stays whole, because then its text is the only copy.
export function takeRaw(items: TranscriptItem[], field: "summary" | "goal", value: string | undefined): { raw?: string } {
  if (value === undefined) return {};
  for (let i = items.length - 1; i >= Math.max(0, items.length - LOOK_BACK); i--) {
    const item = items[i];
    if (item?.kind !== "assistant") continue;
    const start = item.text.lastIndexOf("```json");
    const raw = start < 0 ? undefined : LAST_JSON.exec(item.text.slice(Math.max(0, start - 1)))?.[1];
    if (raw === undefined) return {};
    try {
      const read: unknown = JSON.parse(raw);
      if (typeof read !== "object" || read === null || (read as Record<string, unknown>)[field] !== value) return {};
    } catch {
      return {};
    }
    const text = item.text.slice(0, start).trimEnd();
    if (text === "") items.splice(i, 1);
    else items[i] = { ...item, text };
    return { raw };
  }
  return {};
}
