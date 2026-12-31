import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import type { AgentContext, ContextItem, ContextSource } from "@brt/protocol";
import { NESTED_INSTRUCTIONS, findClaude } from "../workspace/guard.ts";
import type { CopiedSkill, SkippedSkill } from "../workspace/workspace.ts";

export const MAX_CONTEXT_ITEMS = 200;
// UTF-8 bytes of text per item and for the whole list. The hash of an item is always of the whole file.
export const MAX_ITEM_TEXT = 64 * 1024;
export const MAX_CONTEXT_TEXT = 256 * 1024;
// Of MAX_CONTEXT_TEXT, what the files of the repo may use together, and its instruction files alone. The rest is
// kept for the repo's skills and for what the operator gave (kit and declared skills), so a repo with long
// instruction files cannot push their text out of the list.
export const MAX_REPO_TEXT = 192 * 1024;
export const MAX_REPO_INSTRUCTION_TEXT = 128 * 1024;
// The whole list as JSON, in bytes: names, paths, file lists and text. One event must fit a frame of the hub
// (16 MiB) and a batch of the spool; a repo chooses its file names, so the count of items alone is no bound.
export const MAX_CONTEXT_BYTES = 768 * 1024;
export const MAX_ITEM_BYTES = 32 * 1024;
const MAX_PATH = 1024;
const MAX_SKIPPED = 100;
const MAX_READ = 4 * 1024 * 1024;
// All files read for one list, and all folder entries looked at outside the walk of findClaude.
const MAX_READ_TOTAL = 32 * 1024 * 1024;
const MAX_ENTRIES_TOTAL = 20_000;
const MAX_SKILL_ENTRIES = 300;
const MAX_SKILL_FILES_LISTED = 100;
const MAX_DEPTH = 6;
const ROOT_INSTRUCTIONS = ["agents.md", "claude.md", "claude.local.md"];

export interface ContextRequest {
  // The folder where the sessions start: the clone, or ws/ of a workspace run.
  root: string;
  // Real paths of the clones. A one-repo run has one, equal to `root`, without `repo`.
  clones: readonly { path: string; repo?: string }[];
  // One-repo runs: the run directory, where the kit documents sit above the clone.
  above?: string;
  kit_files: readonly string[];
  skills: readonly CopiedSkill[];
  skipped: readonly SkippedSkill[];
}

type Read = { data: Buffer } | { note: string };

// A repo is not trusted: a link in it could lead to a file of the worker, whose text would then reach the server.
function readPlain(path: string): Read {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (err) {
    return { note: (err as NodeJS.ErrnoException).code === "ELOOP" ? "a link; not read" : "could not be read" };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { note: "not a regular file; not read" };
    if (info.size > MAX_READ) return { note: `larger than ${MAX_READ / 1024 / 1024} MiB; not read` };
    const data = Buffer.alloc(info.size);
    let at = 0;
    while (at < info.size) {
      const read = readSync(fd, data, at, info.size - at, at);
      if (read === 0) break;
      at += read;
    }
    return { data: data.subarray(0, at) };
  } catch {
    return { note: "could not be read" };
  } finally {
    closeSync(fd);
  }
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

// The start of a file as text of at most `max` UTF-8 bytes, cut before a character that would not fit whole. Bytes
// that are not UTF-8 become U+FFFD, which is three bytes, so the limit is checked again on the decoded text.
// `cut`: not all of the file is in the text.
export function cutText(data: Buffer, max: number): { text: string; cut: boolean } {
  const limit = Math.max(0, max);
  const head = (bytes: Buffer): Buffer => {
    if (bytes.length <= limit) return bytes;
    let end = limit;
    while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
    return bytes.subarray(0, end);
  };
  const taken = head(data);
  const decoded = Buffer.from(taken.toString("utf8"), "utf8");
  const fitted = head(decoded);
  return { text: fitted.toString("utf8"), cut: taken.length < data.length || fitted.length < decoded.length };
}

export const cutUtf8 = (data: Buffer, max: number): string => cutText(data, max).text;

const isFolder = (path: string): boolean => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info !== undefined && info.isDirectory() && !info.isSymbolicLink();
};

// Every folder on the way from `base` down to the parent of `rel` is a real folder, not a link.
function plainWay(base: string, rel: string): boolean {
  let current = base;
  for (const segment of rel.split("/").slice(0, -1)) {
    current = join(current, segment);
    if (!isFolder(current)) return false;
  }
  return true;
}

function list(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

/**
 * The instruction files, skills and agent definitions of a prepared run: the kit documents, the root of each clone,
 * every .claude folder (rules, skills, agents) and the CLAUDE.md files in sub-folders that Claude Code loads when a
 * session reads there. It reads plain files only and follows no link.
 */
export function collectAgentContext(request: ContextRequest): AgentContext {
  const items: ContextItem[] = [];
  let incomplete = false;
  let textLeft = MAX_CONTEXT_TEXT;
  let repoTextLeft = MAX_REPO_TEXT;
  let repoInstructionTextLeft = MAX_REPO_INSTRUCTION_TEXT;
  let readLeft = MAX_READ_TOTAL;
  let entriesLeft = MAX_ENTRIES_TOTAL;
  const kitFiles = new Set(request.kit_files);
  const skillDirs = new Map(request.skills.map((skill) => [skill.dir, skill.source]));
  const skipped = request.skipped.slice(0, MAX_SKIPPED).map((skill) => ({ ...skill, name: skill.name.slice(0, 200), reason: skill.reason.slice(0, 400) }));
  if (request.skipped.length > MAX_SKIPPED) incomplete = true;
  let bytesLeft = MAX_CONTEXT_BYTES - jsonBytes(skipped);

  // Nothing more is read or hashed once the list is full.
  const full = (): boolean => {
    if (items.length < MAX_CONTEXT_ITEMS && bytesLeft > 0 && readLeft > 0 && entriesLeft > 0) return false;
    incomplete = true;
    return true;
  };

  const read = (path: string): Read => {
    const result = readPlain(path);
    if ("data" in result) readLeft -= result.data.length;
    return result;
  };

  const entriesOf = (dir: string): Dirent[] => {
    if (entriesLeft <= 0) {
      incomplete = true;
      return [];
    }
    const entries = list(dir);
    entriesLeft -= entries.length + 1;
    return entries;
  };

  const withText = (item: ContextItem, data: Buffer): void => {
    const repo = item.source === "repo";
    const pools = [MAX_ITEM_TEXT, textLeft, ...(repo ? [repoTextLeft] : []), ...(repo && item.kind === "instruction" ? [repoInstructionTextLeft] : [])];
    const { text, cut } = cutText(data, Math.min(...pools));
    const used = Buffer.byteLength(text, "utf8");
    if (used > 0) item.text = text;
    if (cut) item.truncated = true;
    textLeft -= used;
    if (repo) repoTextLeft -= used;
    if (repo && item.kind === "instruction") repoInstructionTextLeft -= used;
  };

  // An item goes into the list only whole and within the byte budget: first its file list is cut, then its text.
  const add = (item: ContextItem): void => {
    if (items.length >= MAX_CONTEXT_ITEMS || item.path.length > MAX_PATH) {
      incomplete = true;
      return;
    }
    const { text, ...rest } = item;
    let meta = jsonBytes(rest);
    while (meta > MAX_ITEM_BYTES && item.files !== undefined && item.files.length > 0) {
      item.files = item.files.slice(0, Math.floor(item.files.length / 2));
      item.note = item.note ?? "the list of its files is cut";
      meta = jsonBytes({ ...rest, files: item.files, note: item.note });
    }
    if (meta > Math.min(MAX_ITEM_BYTES, bytesLeft)) {
      incomplete = true;
      return;
    }
    let size = jsonBytes(item);
    if (size > bytesLeft && text !== undefined) {
      delete item.text;
      item.truncated = true;
      size = jsonBytes(item);
    }
    if (size > bytesLeft) {
      incomplete = true;
      return;
    }
    bytesLeft -= size;
    items.push(item);
  };

  // What the runner itself put into the run is listed first and once, so no file of a repo can take its place.
  const listed = new Set<string>();

  const fileItem = (kind: "instruction" | "agent", abs: string, path: string, repo: string | undefined, fallback: ContextSource): void => {
    if (listed.has(abs) || full()) return;
    listed.add(abs);
    const item: ContextItem = { kind, name: path.slice(path.lastIndexOf("/") + 1), source: kitFiles.has(abs) ? "kit" : fallback, path, sha256: "", bytes: 0 };
    if (repo !== undefined) item.repo = repo;
    const got = read(abs);
    if ("note" in got) item.note = got.note;
    else {
      item.sha256 = sha256(got.data);
      item.bytes = got.data.length;
      withText(item, got.data);
    }
    add(item);
  };

  const skillItem = (abs: string, path: string, repo: string | undefined, fallback: ContextSource): void => {
    if (listed.has(abs) || full()) return;
    listed.add(abs);
    const item: ContextItem = { kind: "skill", name: path.slice(path.lastIndexOf("/") + 1), source: skillDirs.get(abs) ?? fallback, path, sha256: "", bytes: 0, files: [] };
    if (repo !== undefined) item.repo = repo;
    if (!isFolder(abs)) {
      item.note = "not a plain folder; not read";
      delete item.files;
      return add(item);
    }
    const lines: string[] = [];
    let entries = 0;
    let unread = 0;
    let main: Buffer | undefined;
    const walk = (dir: string, rel: string, depth: number): void => {
      for (const entry of entriesOf(dir)) {
        const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (++entries > MAX_SKILL_ENTRIES || readLeft <= 0) {
          unread += 1;
          return;
        }
        if (entry.isDirectory()) {
          if (depth >= MAX_DEPTH) unread += 1;
          else walk(join(dir, entry.name), child, depth + 1);
          continue;
        }
        const got = read(join(dir, entry.name));
        if ("note" in got) {
          lines.push(`? ${child}`);
          unread += 1;
          continue;
        }
        const digest = sha256(got.data);
        lines.push(`F ${child} ${digest}`);
        item.bytes += got.data.length;
        if (item.files !== undefined && item.files.length < MAX_SKILL_FILES_LISTED) item.files.push({ path: child, sha256: digest, bytes: got.data.length });
        if (child === "SKILL.md") main = got.data;
      }
    };
    walk(abs, "", 0);
    item.sha256 = sha256(lines.join("\n"));
    if (unread > 0) item.note = `${unread} ${unread === 1 ? "entry was" : "entries were"} not read (a link, not a regular file, too large or too many)`;
    if (main !== undefined) withText(item, main);
    else item.note = item.note === undefined ? "no SKILL.md" : `no SKILL.md; ${item.note}`;
    add(item);
  };

  const markdownBelow = (kind: "instruction" | "agent", dir: string, path: string, repo: string | undefined, fallback: ContextSource, depth = 0): void => {
    if (!isFolder(dir) || depth > MAX_DEPTH) return;
    for (const entry of entriesOf(dir)) {
      if (full()) return;
      if (entry.isDirectory()) markdownBelow(kind, join(dir, entry.name), `${path}/${entry.name}`, repo, fallback, depth + 1);
      else if (entry.name.toLowerCase().endsWith(".md")) fileItem(kind, join(dir, entry.name), `${path}/${entry.name}`, repo, fallback);
    }
  };

  const claudeFolder = (dir: string, path: string, repo: string | undefined, fallback: ContextSource): void => {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info === undefined) return;
    if (!isFolder(dir)) {
      const item: ContextItem = { kind: "instruction", name: ".claude", source: fallback, path, sha256: "", bytes: 0, note: "not a plain folder; not read" };
      if (repo !== undefined) item.repo = repo;
      return add(item);
    }
    for (const entry of entriesOf(dir)) {
      if (NESTED_INSTRUCTIONS.includes(entry.name.toLowerCase())) fileItem("instruction", join(dir, entry.name), `${path}/${entry.name}`, repo, fallback);
    }
    markdownBelow("instruction", join(dir, "rules"), `${path}/rules`, repo, fallback);
    const skills = join(dir, "skills");
    if (lstatSync(skills, { throwIfNoEntry: false }) !== undefined) {
      if (!isFolder(skills)) skillItem(skills, `${path}/skills`, repo, fallback);
      else for (const entry of entriesOf(skills)) if (!entry.isFile()) skillItem(join(skills, entry.name), `${path}/skills/${entry.name}`, repo, fallback);
    }
    markdownBelow("agent", join(dir, "agents"), `${path}/agents`, repo, fallback);
  };

  const rootFiles = (dir: string, prefix: string, repo: string | undefined, fallback: ContextSource): void => {
    for (const entry of entriesOf(dir)) {
      if (ROOT_INSTRUCTIONS.includes(entry.name.toLowerCase())) fileItem("instruction", join(dir, entry.name), `${prefix}${entry.name}`, repo, fallback);
    }
  };

  const below = (abs: string): string => abs.slice(request.root.length + 1);
  for (const skill of request.skills) {
    if (skill.dir.startsWith(`${request.root}/`)) skillItem(skill.dir, below(skill.dir), skill.repo, skill.source);
  }
  for (const file of request.kit_files) {
    if (file.startsWith(`${request.root}/`) && below(file).startsWith(".claude/agents/") && file.toLowerCase().endsWith(".md")) fileItem("agent", file, below(file), undefined, "kit");
  }
  if (request.above !== undefined) {
    for (const entry of entriesOf(request.above)) {
      const abs = join(request.above, entry.name);
      if (kitFiles.has(abs)) fileItem("instruction", abs, `../${entry.name}`, undefined, "kit");
    }
  }
  if (!request.clones.some((clone) => clone.path === request.root)) {
    rootFiles(request.root, "", undefined, "kit");
    claudeFolder(join(request.root, ".claude"), ".claude", undefined, "kit");
  }
  for (const clone of request.clones) {
    const below = clone.path === request.root ? "" : `${clone.path.slice(request.root.length + 1)}/`;
    rootFiles(clone.path, below, clone.repo, "repo");
    const found = findClaude(clone.path);
    if (!found.complete || found.unreadable.length > 0) incomplete = true;
    for (const rel of found.paths) {
      if (full()) break;
      const abs = join(clone.path, rel);
      const name = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
      if (!plainWay(clone.path, rel)) {
        const item: ContextItem = { kind: "instruction", name: rel.slice(rel.lastIndexOf("/") + 1), source: "repo", path: `${below}${rel}`, sha256: "", bytes: 0, note: "behind a link; not read" };
        if (clone.repo !== undefined) item.repo = clone.repo;
        add(item);
      } else if (name === ".claude") claudeFolder(abs, `${below}${rel}`, clone.repo, "repo");
      else fileItem("instruction", abs, `${below}${rel}`, clone.repo, "repo");
    }
  }

  const order = { instruction: 0, skill: 1, agent: 2 };
  items.sort((a, b) => order[a.kind] - order[b.kind]);
  const context: AgentContext = { items };
  if (skipped.length > 0) context.skipped = skipped;
  if (incomplete) context.incomplete = true;
  return context;
}
