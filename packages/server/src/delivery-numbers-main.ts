import { parseArgs } from "node:util";
import { RepoAlias } from "@brt/protocol";
import { countNumbers } from "./delivery/delivery-numbers.ts";
import { readRuns, UnreadableDatabase } from "./delivery/delivery-numbers-db.ts";
import { numbersMarkdown } from "./delivery/delivery-numbers-text.ts";

const USAGE = `usage:
  node packages/server/src/delivery-numbers-main.ts --db <file> --repo <alias> --from <day> [--to <day>]
Prints the numbers of automatic delivery for the runs of one repo created in a period, as Markdown. It only reads the file.
  --db    the database file of the server, or a copy; default: BRT_DB
  --from  first day, YYYY-MM-DD in UTC, or a time such as 2026-12-22T08:00:00Z
  --to    last day, included; or a time, not included; default: now`;

function refuse(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

const DAY_MS = 86_400_000;

// end: a day stands for its end, so the day itself is in the period.
function moment(option: string, text: string, end: boolean): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const ms = day || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(text) ? Date.parse(text) : Number.NaN;
  // Date.parse takes 30 February as a day in March.
  if (Number.isNaN(ms) || new Date(Date.parse(text.slice(0, 10))).toISOString().slice(0, 10) !== text.slice(0, 10)) refuse(`${option} must be a day (YYYY-MM-DD) or a time with its zone, not ${text}`);
  return new Date(day && end ? ms + DAY_MS : ms).toISOString();
}

function options(): { db?: string; repo?: string; from?: string; to?: string } {
  try {
    const text = { type: "string" } as const;
    return parseArgs({ options: { db: text, repo: text, from: text, to: text } }).values;
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
}

const now = new Date().toISOString();
const given = options();
const db = given.db ?? process.env.BRT_DB ?? "";
if (db === "") refuse("give the database file with --db");
if (!RepoAlias.safeParse(given.repo).success) refuse("give the alias of one repo with --repo");
if (given.from === undefined) refuse("give the first day with --from");
const repo = given.repo as string;
const period = { from: moment("--from", given.from, false), to: given.to === undefined ? now : moment("--to", given.to, true) };
if (period.from >= period.to) refuse("the period is empty: --from must be before --to");
try {
  process.stdout.write(numbersMarkdown(countNumbers(readRuns(db, repo), repo, period), now));
} catch (error) {
  if (!(error instanceof UnreadableDatabase)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
