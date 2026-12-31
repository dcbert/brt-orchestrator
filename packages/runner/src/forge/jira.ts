import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { redactStart, TICKET_KEY_PATTERN } from "@brt/protocol";
import type { Issue } from "./forge.ts";

const TWG_TIMEOUT_MS = 60_000;
// Deep enough for any real description; a deeper tree is cut, not followed.
export const MAX_DEPTH = 64;
// The issue text goes into the prompt of a session; a longer description is cut, with a visible note.
export const MAX_DESCRIPTION = 64 * 1024;
export const CUT_NOTE = "[brt: the description was cut at 64 KB]";
export const DEPTH_NOTE = "[brt: deeper content cut]";

export class TwgError extends Error {
  // True when Jira stored nothing: twg is not installed, its login was refused, the key was refused before the call, or
  // Jira answered that it did not take the comment.
  not_sent = false;
  // True when `twg login` is what helps.
  login = false;
  // The HTTP status of the answer, when twg names one.
  status: number | null = null;
}

const SITE = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const ATLASSIAN_SITE = /(?<![a-z0-9-])[a-z0-9-]{1,63}\.(?:atlassian\.net|jira\.com)(?![a-z0-9-])/gi;
// An account id (with or without the number before it, also in an address) and the id of a site.
const ATLASSIAN_ID = /(?<![a-z0-9])(?:(?:\d{1,10}(?::|%3A))?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24})(?![a-z0-9])/gi;

// An error of twg or Jira can name the account, a login in an address or a request header. The patterns take quadratic
// time on a long word, so redactStart cuts the text first.
function scrub(text: string, site?: unknown): string {
  const { text: head, cut: shortened } = redactStart(text);
  const named = typeof site === "string" && SITE.test(site) ? head.replaceAll(site, "<site>") : head;
  const clean = named.replace(/authorization["']?\s{0,5}[:=][^\r\n]*/gi, "Authorization: <removed>").replace(/[^\s"'<>()=]+(?:@|%40)[^\s"'<>()]+/gi, "<removed>")
    .replace(ATLASSIAN_SITE, "<site>")
    .replace(ATLASSIAN_ID, "<id>");
  return shortened ? `${clean} (cut)` : clean;
}

function notSent(message: string): TwgError {
  const error = new TwgError(message);
  error.not_sent = true;
  return error;
}

// twg sends usage data unless DO_NOT_TRACK is set.
const TWG_ENV = { ...process.env, DO_NOT_TRACK: "1", NO_COLOR: "1" };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isWebUrl = (value: unknown): value is string => typeof value === "string" && /^https?:\/\/\S+$/.test(value);
// Names only, never values: an answer can hold text of the ticket.
const keysOf = (value: unknown): string => (isObject(value) ? Object.keys(value).slice(0, 20).join(", ") || "none" : "none");

function checkKey(key: string): string {
  if (!TICKET_KEY_PATTERN.test(key)) throw notSent(`ticket key ${JSON.stringify(key)} is not like PROJ-123`);
  return key;
}

function twgError(what: string, error: unknown, site?: unknown): TwgError {
  const e = isObject(error) ? error : {};
  const code = typeof e.code === "string" ? e.code : "UNKNOWN";
  const text = scrub([e.message, e.summary].filter((part): part is string => typeof part === "string" && part !== "").join(" "), site);
  if (code === "AUTH_REQUIRED" || code === "AUTH_INVALID") {
    const said = code === "AUTH_INVALID" ? "Jira refused the twg login of this machine: run 'twg login --force'" : "twg is not logged in on this machine: run 'twg login'";
    const error = notSent(`${said} as the runner's user (${code})`);
    error.login = true;
    return error;
  }
  // The words of Jira are in the language of the account; the status is not.
  const status = typeof e.statusCode === "number" ? e.statusCode : null;
  const failed = new TwgError(`twg ${what} failed: ${code}${status === null ? "" : ` (HTTP ${status})`}${text ? `: ${text}` : ""}`);
  failed.status = status;
  failed.not_sent = status !== null && status >= 400 && status < 500 && status !== 408 && text.startsWith("Failed to create comment");
  return failed;
}

/**
 * The `data` of one JSON answer of twg (`-o json --output-summary none`). twg reports a failure as
 * {"ok": false, "error": {"code": ...}}, so that is read before the exit code. A success has `ok: true`, or no `ok`
 * but the envelope of API v2 ({"apiVersion", "command", "request", "data", "meta"}), as twg 1.4.6 prints it.
 */
export function readAnswer(what: string, stdout: string): unknown {
  return readEnvelope(what, stdout).data;
}

// The whole answer: a list says next to `data` whether there are more pages.
function readEnvelope(what: string, stdout: string): Json {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new TwgError(`twg ${what} printed no JSON: ${scrub(stdout.trim().slice(0, 200)) || "nothing"}`);
  }
  if (!isObject(json)) throw new TwgError(`twg ${what} printed JSON that is not an object`);
  if (json.ok === false) throw twgError(what, json.error, isObject(json.request) ? json.request.site : undefined);
  const success = json.ok === true || (json.ok === undefined && typeof json.apiVersion === "string");
  if (!success || !("data" in json)) throw new TwgError(`twg ${what} printed JSON without ok and data (keys: ${keysOf(json)})`);
  return json;
}

export async function twg(bin: string, args: string[], what: string, timeoutMs = TWG_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
  return (await twgEnvelope(bin, args, what, timeoutMs, signal)).data;
}

export function twgEnvelope(bin: string, args: string[], what: string, timeoutMs = TWG_TIMEOUT_MS, signal?: AbortSignal): Promise<Json> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: TWG_ENV, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL", signal }, (err, stdout, stderr) => {
      const out = String(stdout);
      if (!err) {
        try {
          resolve(readEnvelope(what, out));
        } catch (parseErr) {
          reject(parseErr as Error);
        }
        return;
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return reject(notSent(`twg is not installed (${bin} not found); a Jira worker needs the Atlassian twg CLI`));
      if (err.killed) return reject(new TwgError(`twg ${what} timed out after ${timeoutMs} ms`));
      try {
        readAnswer(what, out);
      } catch (answerErr) {
        if (!/printed no JSON/.test((answerErr as Error).message)) return reject(answerErr as Error);
      }
      // twg ends an error with a feedback link that holds the mail address of the account.
      const lines = `${String(stderr).trim()}\n${out.trim()}`.trim().split("\n").filter((line) => !/feedback/i.test(line));
      reject(new TwgError(`twg ${what} failed: ${scrub(lines.slice(-5).join(" ").trim() || err.message)}`));
    });
  });
}

// Jira gives a description as plain text, as HTML or as a document tree (Atlassian Document Format).
// Nested blocks (a paragraph in a list item) each end a line; one line break is enough.
const BLANK_LINES = /\n(?:[ \t]*\n)+/g;
const BLOCK_TAGS = new Set(["p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote", "tr", "table", "hr"]);
const CELL_TAGS = new Set(["td", "th"]);
const INLINE_TAGS = new Set(["a", "b", "i", "u", "s", "em", "strong", "code", "span", "sup", "sub", "del", "ins", "tt", "img", "thead", "tbody", "tfoot", "font"]);
const DROPPED_TAGS = new Set(["script", "style"]);
// Only a closing tag of a known element, or <br>, makes a string HTML: "List<String>" or "a < b" stays text.
const HTML_MARK = /<\/(?:p|div|li|ul|ol|h[1-6]|pre|blockquote|table|tr|td|th|a|b|i|em|strong|code|span)\s*>|<br\s*\/?>/i;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const cut = (text: string): string => (text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION)}\n${CUT_NOTE}` : text);

/**
 * One pass over the text: each character is looked at a bounded number of times, so hostile input cannot block the
 * runner. Known tags are removed (block tags end a line), script and style are dropped with their content, and
 * anything else that looks like a tag stays as text.
 */
export function htmlToText(html: string): string {
  const out: string[] = [];
  let skipping: string | null = null;
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      if (skipping === null) out.push(html.slice(i));
      break;
    }
    if (skipping === null) out.push(html.slice(i, lt));
    let j = lt + 1;
    while (j < n && html[j] !== ">" && html[j] !== "<") j++;
    if (j >= n || html[j] === "<") {
      if (skipping === null) out.push("<");
      i = lt + 1;
      continue;
    }
    const inner = html.slice(lt + 1, j);
    const match = /^(\/?)([a-zA-Z][a-zA-Z0-9]*)/.exec(inner);
    const name = match?.[2]?.toLowerCase() ?? "";
    const closing = match?.[1] === "/";
    if (skipping !== null) {
      if (closing && name === skipping) skipping = null;
    } else if (DROPPED_TAGS.has(name)) {
      if (!closing && !inner.endsWith("/")) skipping = name;
    } else if (BLOCK_TAGS.has(name)) {
      out.push("\n");
    } else if (CELL_TAGS.has(name)) {
      if (closing) out.push(" | ");
    } else if (!INLINE_TAGS.has(name)) {
      out.push(html.slice(lt, j + 1));
    }
    i = j + 1;
  }
  return decodeEntities(out.join("")).replace(/ \| \n/g, "\n").replace(BLANK_LINES, "\n").trim();
}

const CELL_NODES = new Set(["tableCell", "tableHeader"]);

// What the conversion of one description may still produce. A deep nesting repeats its text, so the text alone is no limit.
type Budget = { left: number; deep: boolean; cut: boolean };
const MAX_OUTPUT = 2 * MAX_DESCRIPTION;

function take(text: string, budget: Budget): string {
  if (text.length > budget.left) budget.cut = true;
  const out = text.slice(0, budget.left);
  budget.left -= out.length;
  return out;
}

const longestRun = (text: string): number => (text.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);

function inlineCode(code: string): string {
  if (code.trim() === "") return code;
  const ticks = "`".repeat(longestRun(code) + 1);
  const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${ticks}${pad}${code}${pad}${ticks}`;
}

// The words of one text node with the marks that change what they say: where a link goes, text that is struck out, code.
function markedText(text: string, marks: unknown): string {
  if (text.trim() === "" || !Array.isArray(marks)) return text;
  const found = marks.slice(0, 20).filter(isObject);
  const code = found.some((mark) => mark.type === "code");
  let out = code ? inlineCode(text) : text;
  if (found.some((mark) => mark.type === "strike")) out = `~~${out}~~`;
  const link = found.find((mark) => mark.type === "link");
  const href = isObject(link?.attrs) ? link.attrs.href : undefined;
  if (!isWebUrl(href) || href === text) return out;
  return `[${code ? out : out.replace(/[[\]]/g, "\\$&")}](${href.replaceAll("(", "%28").replaceAll(")", "%29")})`;
}

// The text of the children was counted already: only what was added to it counts.
function grown(before: string, after: string, budget: Budget): string {
  const added = Math.max(0, after.length - before.length);
  if (added > budget.left) budget.cut = true;
  const counted = Math.min(added, budget.left);
  budget.left -= counted;
  return after.slice(0, before.length + counted);
}

const indented = (text: string, first: string, next: string, budget: Budget): string =>
  grown(
    text,
    text
      .replace(/\n$/, "")
      .split("\n")
      .map((line, i) => `${i === 0 ? first : next}${line}\n`)
      .join(""),
    budget,
  );

function fenced(code: string, language: unknown): string {
  const fence = "`".repeat(Math.max(3, longestRun(code) + 1));
  return `${fence}${typeof language === "string" && /^[\w+#.-]{1,30}$/.test(language) ? language : ""}\n${code}\n${fence}\n`;
}

const headingMarks = (level: unknown): string => "#".repeat(Math.min(6, Math.max(1, Math.trunc(Number(level)) || 2)));

const MACROS = new Set(["extension", "bodiedExtension", "inlineExtension", "multiBodiedExtension"]);

/**
 * One node of the document tree as light Markdown, the form a GitHub issue has: a session reads both the same way. A
 * block ends with one line break, and an empty one gives nothing.
 */
function nodeText(node: unknown, depth: number, budget: Budget, inCell = false): string {
  if (!isObject(node)) return "";
  if (depth > MAX_DEPTH) {
    budget.deep = true;
    return "";
  }
  const type = typeof node.type === "string" ? node.type : "";
  const attrs = isObject(node.attrs) ? node.attrs : {};
  const leaf = leafText(type, node, attrs, inCell);
  if (leaf !== null) return take(leaf, budget);
  const parts: string[] = [];
  for (const child of Array.isArray(node.content) ? node.content : []) {
    if (budget.left <= 0) {
      budget.cut = true;
      break;
    }
    const part = nodeText(child, depth + 1, budget, inCell || CELL_NODES.has(type));
    if (part !== "") parts.push(part);
  }
  const inner = parts.join("");
  if (type === "codeBlock") {
    if (inner === "") return "";
    // A fence needs lines of its own, and a cell has one line.
    return inCell ? `${inner.split("\n").filter((line) => line.trim() !== "").map(inlineCode).join(" ")}\n` : fenced(inner, attrs.language);
  }
  if (CELL_NODES.has(type)) return grown(inner, ` ${inner.replace(/\n+/g, " ").trim().replaceAll("|", "\\|")} |`, budget);
  if (type === "tableRow") return inner === "" ? "" : `|${inner}\n`;
  if (type === "table") {
    const [head, ...rows] = parts;
    if (head === undefined) return "";
    // Without this line Markdown sees no table.
    const first = (node.content as unknown[]).find((row) => isObject(row) && Array.isArray(row.content) && row.content.length > 0) as { content: unknown[] };
    return `${head}|${take(" --- |".repeat(Math.min(first.content.length, 200)), budget)}\n${rows.join("")}`;
  }
  if (type === "bulletList") return parts.map((part) => indented(part, "- ", "  ", budget)).join("");
  if (type === "orderedList") {
    const from = typeof attrs.order === "number" && Number.isSafeInteger(attrs.order) && attrs.order >= 0 ? attrs.order : 1;
    return parts.map((part, i) => indented(part, `${from + i}. `, "   ", budget)).join("");
  }
  if (inner.trim() === "") return "";
  if (type === "paragraph") return `${inner.replace(BLANK_LINES, "\n").replace(/\n$/, "")}\n`;
  if (type === "heading") return `${headingMarks(attrs.level)} ${inner}\n`;
  if (type === "blockquote") return indented(inner, "> ", "> ", budget);
  if (type === "taskItem") return `- [${attrs.state === "DONE" ? "x" : " "}] ${inner}\n`;
  if (type === "decisionItem") return `- ${inner}\n`;
  if ((type === "expand" || type === "nestedExpand") && typeof attrs.title === "string" && attrs.title !== "") return `${take(attrs.title, budget)}\n${inner}`;
  return inner;
}

// The text of a node that is read without its children, or null.
function leafText(type: string, node: Json, attrs: Json, inCell: boolean): string | null {
  if (type === "text") return typeof node.text === "string" ? markedText(node.text, node.marks) : "";
  if (type === "hardBreak") return "\n";
  // Three hyphens under a line of text would make it a heading.
  if (type === "rule") return "***\n";
  if (type === "mention" || type === "emoji") return typeof attrs.text === "string" ? attrs.text : typeof attrs.shortName === "string" ? attrs.shortName : "";
  if (type === "status") return typeof attrs.text === "string" ? `[${attrs.text}]` : "";
  if (type === "date") {
    const ms = Number(attrs.timestamp);
    return Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString().slice(0, 10) : "";
  }
  if (type === "inlineCard" || type === "blockCard" || type === "embedCard") return typeof attrs.url === "string" ? `${attrs.url}${type === "inlineCard" ? "" : "\n"}` : "";
  // The runner does not fetch files of a ticket; the session is told that there is one.
  if (type === "media" || type === "mediaInline") return `[file${typeof attrs.alt === "string" && attrs.alt !== "" ? `: ${attrs.alt}` : ""}, not shown here]${type === "media" ? "\n" : ""}`;
  // A macro with a body is read as its body.
  if (MACROS.has(type) && !(Array.isArray(node.content) && node.content.length > 0)) {
    const name = typeof attrs.extensionKey === "string" && /^[\w .:-]{1,60}$/.test(attrs.extensionKey) ? `: ${attrs.extensionKey}` : "";
    return `[macro${name}, not shown here]${type === "inlineExtension" || inCell ? "" : "\n"}`;
  }
  return null;
}

// html: the caller knows the text is HTML (twg named the format).
export function descriptionText(value: unknown, key: string, html = false): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    const text = value.slice(0, MAX_DESCRIPTION);
    const plain = html || HTML_MARK.test(text) ? htmlToText(text) : text;
    return value.length > MAX_DESCRIPTION ? `${plain}\n${CUT_NOTE}` : plain;
  }
  if (isObject(value) && Array.isArray(value.content)) {
    const budget: Budget = { left: MAX_OUTPUT, deep: false, cut: false };
    const text = nodeText(value, 0, budget).trim();
    const whole = budget.deep ? `${text}\n${DEPTH_NOTE}` : text;
    return budget.cut ? `${whole.slice(0, MAX_DESCRIPTION)}\n${CUT_NOTE}` : cut(whole);
  }
  const shape = Array.isArray(value) ? "a list" : isObject(value) ? `an object with ${keysOf(value)}` : typeof value;
  throw new TwgError(`the description of ${key} that twg returned is ${shape}; BRT reads text, HTML or a document tree`);
}

function labelsOf(value: unknown, key: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TwgError(`the labels of ${key} that twg returned are not a list`);
  return value.map((label: unknown) => {
    if (typeof label === "string") return label;
    if (isObject(label) && typeof label.name === "string") return label.name;
    throw new TwgError(`a label of ${key} that twg returned is ${isObject(label) ? `an object with ${keysOf(label)}` : typeof label}; BRT reads text or {name}`);
  });
}

const LIST_NODES = new Set(["bulletList", "orderedList", "taskList", "decisionList"]);

// In wiki markup `#` is a numbered list and in Markdown a heading; a plain text does not say which it is.
const WIKI_MARK = /^[ \t]*(#{1,6}|\*{2,})[ \t]+\S/m;

// Whether a description of a document tree or of HTML holds a list. The text of HTML does not keep its marks.
function hasList(value: unknown, html: boolean, depth = 0): boolean {
  if (typeof value === "string") return (html || HTML_MARK.test(value)) && /<(ul|ol)[\s/>]/i.test(value.slice(0, MAX_DESCRIPTION));
  if (!isObject(value) || !Array.isArray(value.content) || depth > 50) return false;
  return (typeof value.type === "string" && LIST_NODES.has(value.type)) || value.content.some((child: unknown) => hasList(child, html, depth + 1) === true);
}

/**
 * The ticket from the `data` of `twg jira workitem get`. The documented fields are data.key, data.summary and
 * data.url. Description and labels are read at the top of data or under data.fields, as Jira REST names them, and
 * an HTML description under data.renderedFields. A description that is in none of these places is an error, not an
 * empty text; a description that is there and empty is a real empty description. `data` is the work item, a list
 * of work items (API v2), or a batch answer with `items`.
 */
export function parseWorkItem(data: unknown, key: string): Issue {
  let item: unknown = Array.isArray(data) ? data[0] : data;
  if (isObject(item) && Array.isArray(item.items)) {
    const first: unknown = item.items[0];
    if (!isObject(first)) throw new TwgError(`twg jira workitem get returned no work item for ${key}`);
    if (first.ok === false) throw twgError("jira workitem get", first.error);
    item = first.data;
  }
  if (!isObject(item)) throw new TwgError(`twg jira workitem get returned no work item for ${key}`);
  const fields = isObject(item.fields) ? item.fields : {};
  const rendered = isObject(item.renderedFields) ? item.renderedFields : {};
  const found = (): string => `keys of data: ${keysOf(item)}; keys of data.fields: ${keysOf(fields)}`;
  if (typeof item.key === "string" && item.key.toUpperCase() !== key.toUpperCase()) {
    throw new TwgError(`twg jira workitem get returned the work item ${item.key}, not ${key}`);
  }
  const summary = item.summary ?? fields.summary;
  if (typeof summary !== "string") throw new TwgError(`twg jira workitem get gave no summary for ${key} (${found()})`);
  const from = [item, fields, rendered].find((one) => "description" in one);
  if (from === undefined) throw new TwgError(`twg jira workitem get gave no description field for ${key} (${found()})`);
  const html = from === rendered;
  const body = descriptionText(from.description, key, html);
  const list = hasList(from.description, html) ? true : typeof from.description === "string" && !html && !HTML_MARK.test(body) && WIKI_MARK.test(body) ? "unsure" : undefined;
  const issue: Issue = { title: summary, body, labels: labelsOf("labels" in item ? item.labels : fields.labels, key), ...(list === undefined ? {} : { list }) };
  if (isWebUrl(item.url)) issue.url = item.url;
  return issue;
}

// The link of the new comment. twg 1.6.2 gives no link for it, only its id and the site it asked.
export function parseComment(answer: { data?: unknown; request?: unknown }, key: string): string | null {
  const comment: unknown = Array.isArray(answer.data) ? answer.data[0] : answer.data;
  if (!isObject(comment)) return null;
  if (isWebUrl(comment.url)) return comment.url;
  const site = isObject(answer.request) ? answer.request.site : undefined;
  if (typeof site !== "string" || !SITE.test(site) || typeof comment.id !== "string" || !/^\d{1,20}$/.test(comment.id)) return null;
  return `https://${site}/browse/${key}?focusedCommentId=${comment.id}`;
}

export const JSON_OUT = ["-o", "json", "--output-summary", "none"];

// Values go in the one-word form (--id=KEY), so none can be read as an option.
export async function readWorkItem(bin: string, key: string, signal?: AbortSignal): Promise<Issue> {
  const args = ["jira", "workitem", "get", `--id=${checkKey(key)}`, ...JSON_OUT, "--fields=summary,description,labels"];
  try {
    return parseWorkItem(await twg(bin, args, "jira workitem get", TWG_TIMEOUT_MS, signal), key);
  } catch (err) {
    // Jira gives the same answer for a ticket that is not there and for one the account may not see.
    if (err instanceof TwgError && err.status === 404) throw new TwgError(`Jira has no ticket ${key} that the twg login of this machine can see (HTTP 404)`);
    throw err;
  }
}

export async function commentWorkItem(bin: string, key: string, bodyFile: string): Promise<string | null> {
  const what = "jira workitem comment create";
  const args = (body: string) => ["jira", "workitem", "comment", "create", `--issue-id=${checkKey(key)}`, body, "--body-format=markdown", ...JSON_OUT];
  try {
    return parseComment(await twgEnvelope(bin, args(`--body-file=${bodyFile}`), what), key);
  } catch (err) {
    // twg 1.4.6 has no --body-file. It refuses the option before any request, so a second call cannot comment twice.
    if (!(err instanceof TwgError) || !err.message.startsWith(`twg ${what} failed: error: unknown option '--body-file`)) throw err;
  }
  return parseComment(await twgEnvelope(bin, args(`--body=${readFileSync(bodyFile, "utf8")}`), what), key);
}
