import { visible } from "../../markdown/visible.ts";
import { MarkdownLine } from "../shared/Markdown.tsx";

export { visible };

// A name: a branch, a commit title, a gate, a command.
export const Shown = ({ value }: { value: string }) => <bdi>{visible(value)}</bdi>;

// A line of the agent, with its backticks.
export const AgentText = MarkdownLine;

// Colour and title codes of a terminal say nothing on a page.
const [ESC, BEL] = [String.fromCharCode(27), String.fromCharCode(7)];
const TERMINAL = new RegExp(`${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`, "g");

// Every string of a value that is only shown, never sent back.
export function visibleDeep<T>(value: T): T {
  if (typeof value === "string") return visible(value) as T;
  if (Array.isArray(value)) return value.map(visibleDeep) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, visibleDeep(key === "output_tail" && typeof v === "string" ? v.replace(TERMINAL, "") : v)])) as T;
}
