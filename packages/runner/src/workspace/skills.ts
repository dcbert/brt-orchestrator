import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { REPO_ALIAS_PATTERN } from "@brt/protocol";
import { z } from "zod";

// The operator's list of skills, in the workspace kit. The runner reads it from the kit, never from a clone.
export const SKILLS_FILE = "agent-docs/skills.json";
// All declared skills of one run together. A skill is text for the model: its description is in the context of
// every session, and its files are read when the skill is used.
export const MAX_DECLARED_SKILLS_BYTES = 512 * 1024;
export const MAX_DECLARED_SKILL_FILES = 200;
export const MAX_SKILL_NAME = 64;
export const MAX_SKILLS_FILE_BYTES = 64 * 1024;
const MAX_SKILL_DEPTH = 8;
const MAX_LISTED = 50;

// Skill names are compared with this and nothing wider: a full case fold maps other characters to ASCII letters too
// (U+212A to "k"), and a file system does not.
export const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

const SkillPath = z.string().min(1).max(400);
export const SkillsFile = z.strictObject({
  global: z.array(SkillPath).max(MAX_LISTED).default([]),
  repos: z.record(z.string().regex(REPO_ALIAS_PATTERN), z.array(SkillPath).max(MAX_LISTED)).default({}),
});
export type SkillsFile = z.infer<typeof SkillsFile>;

export type DeclaredSource = "declared_global" | "declared_repo";

export interface SkillFile {
  // Path inside the skill folder, "/" between segments.
  rel: string;
  data: Buffer;
  mode: number;
}

// One declared skill, read completely when the run is prepared: what is copied is what was checked.
export interface DeclaredSkill {
  name: string;
  source: DeclaredSource;
  // The path as written in skills.json.
  declared: string;
  files: SkillFile[];
  bytes: number;
}

export interface DeclaredSkills {
  global: DeclaredSkill[];
  // Per repo alias that was asked for. An alias without an entry has an empty list.
  repos: Map<string, DeclaredSkill[]>;
}

export const NO_DECLARED_SKILLS: DeclaredSkills = { global: [], repos: new Map() };

/**
 * Names that no file or folder of a declared skill may have, compared without letter case: Claude Code or git would
 * read them as configuration or as instructions of their own, at any depth. A name that starts with a dot is refused
 * too, so this list holds only the others.
 */
const REFUSED_NAMES = new Set(["claude.md", "claude.local.md", "agents.md", "settings.json", "settings.local.json", "managed-settings.json", "hooks", "hooks.json"]);
// No space at the end: git drops it from a line of info/exclude, so the copy would not be hidden from git.
const SAFE_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9._ +@-]{0,198}[A-Za-z0-9._+@-])?$/;

// What the declared skills of one run may still use of the limits.
export interface SkillBudget {
  bytes: number;
  files: number;
}
export const newSkillBudget = (): SkillBudget => ({ bytes: MAX_DECLARED_SKILLS_BYTES, files: MAX_DECLARED_SKILL_FILES });

function fail(declared: string, why: string): never {
  throw new Error(`${SKILLS_FILE}: skill "${declared}" ${why}`);
}

function readRegular(path: string): { data: Buffer; mode: number } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_DECLARED_SKILLS_BYTES) return null;
    const data = Buffer.alloc(info.size);
    let at = 0;
    while (at < info.size) {
      const read = readSync(fd, data, at, info.size - at, at);
      if (read === 0) break;
      at += read;
    }
    return { data: data.subarray(0, at), mode: info.mode & 0o755 };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export interface FrontMatter {
  // Top-level keys in the order written, with the value written on the line of the key.
  keys: { key: string; value: string }[];
}

const PLAIN_KEY = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;

/**
 * The block between "---" lines that starts a SKILL.md, read with a small strict subset of YAML: each top-level key is
 * a plain word at the start of a line, and an indented line or a "- " line belongs to the key above it only when
 * that key has no value on its own line (or starts a block text with | or >). Everything else is refused with the
 * reason, because another YAML reader could find a key there that this one does not see: an indented first key, a
 * flow mapping ({a: b}), a quoted key ("ho\x6fks"), a "? key" entry, a tab, a second document.
 * No front matter: no keys.
 */
export function parseFrontMatter(text: string): FrontMatter | { problem: string } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0 || !(lines[first] as string).trimStart().startsWith("---")) return { keys: [] };
  if (first !== 0 || lines[0] !== "---") return { problem: 'its front matter does not start with a line that is exactly "---" at the top' };
  const keys: FrontMatter["keys"] = [];
  let open = false;
  for (const [index, line] of lines.slice(1).entries()) {
    const at = `line ${index + 2}`;
    if (line === "---") return { keys };
    // A YAML reader ends the document at "..." and can read these three characters as line breaks; this one does not.
    if (/^\.\.\.(\s|$)/.test(line)) return { problem: `${at} of its front matter is "...", which ends a YAML document; close the block with "---"` };
    if (/[\u0085\u2028\u2029]/.test(line)) return { problem: `${at} of its front matter has a line break character other than a new line (U+0085, U+2028 or U+2029)` };
    if (line.trim() === "") continue;
    if (line.includes("\t") && /^\s*\t/.test(line)) return { problem: `${at} of its front matter starts with a tab` };
    if (/^#/.test(line)) continue;
    if (/^( |- |-$)/.test(line)) {
      if (!open) return { problem: `${at} of its front matter is indented or a list entry, and the key above it has a value of its own` };
      continue;
    }
    const match = PLAIN_KEY.exec(line);
    if (!match) return { problem: `${at} of its front matter is not "key: value" with a plain key at the start of the line` };
    const value = (match[2] ?? "").trim();
    if (keys.some((entry) => entry.key === match[1])) return { problem: `its front matter has the key "${match[1]}" twice` };
    keys.push({ key: match[1] as string, value });
    open = value === "" || /^[|>][0-9+-]{0,2}(\s+#.*)?$/.test(value) || value.startsWith("#");
  }
  return { problem: 'its front matter has no closing "---" line' };
}

// The skill name a front matter gives, without quotes. undefined: none.
export function frontMatterName(front: FrontMatter): string | undefined {
  const value = front.keys.find((entry) => entry.key === "name")?.value.replace(/\s+#.*$/, "");
  if (value === undefined || value === "") return undefined;
  const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
  return (quoted ? (quoted[1] as string) : value).trim();
}

/**
 * Reads one declared skill. `declared` is a path below the kit folder `root`. Throws with the reason when the path
 * leaves the kit or passes a link, or when the folder holds anything but plain files and folders with plain names.
 */
export function loadDeclaredSkill(root: string, declared: string, source: DeclaredSource, budget: SkillBudget = newSkillBudget()): DeclaredSkill {
  // eslint-disable-next-line no-control-regex
  if (isAbsolute(declared) || declared.includes("\\") || /[\x00-\x1f\x7f]/.test(declared)) fail(declared, "is not a path below the workspace kit");
  const segments = declared.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || asciiLower(segment) === ".git")) {
    fail(declared, 'is not a path below the workspace kit (no "..", no empty segment, no .git)');
  }
  const name = segments.at(-1) as string;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || name.length > MAX_SKILL_NAME) {
    fail(declared, `has a folder name that is not a skill name (letters, digits, . _ -, at most ${MAX_SKILL_NAME} characters)`);
  }
  let dir: string;
  try {
    dir = realpathSync(root);
  } catch {
    fail(declared, "cannot be read: the workspace kit folder is missing");
  }
  for (const segment of segments) {
    dir = join(dir, segment);
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info === undefined) fail(declared, "does not exist in the workspace kit");
    if (info.isSymbolicLink()) fail(declared, "passes a link; a declared skill must be a real folder of the workspace kit");
    if (!info.isDirectory()) fail(declared, "is not a folder");
  }

  const files: SkillFile[] = [];
  let bytes = 0;
  const walk = (abs: string, rel: string, depth: number): void => {
    if (depth > MAX_SKILL_DEPTH) fail(declared, `has folders more than ${MAX_SKILL_DEPTH} levels deep`);
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const seen = new Set<string>();
    for (const entry of entries) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const lower = asciiLower(entry.name);
      if (entry.name.startsWith(".") || !SAFE_NAME.test(entry.name) || entry.name.includes("..")) {
        fail(declared, `holds "${child}": a name in a skill starts with a letter, a digit or _ and has only letters, digits, spaces and . _ + @ -`);
      }
      if (REFUSED_NAMES.has(lower)) fail(declared, `holds "${child}": a skill may not carry instruction files, settings or hooks`);
      if (seen.has(lower)) fail(declared, `holds two entries named "${child}" in different letter case`);
      seen.add(lower);
      if (entry.isSymbolicLink()) fail(declared, `holds the link "${child}"; a skill may hold only files and folders`);
      if (entry.isDirectory()) {
        walk(join(abs, entry.name), child, depth + 1);
        continue;
      }
      if (!entry.isFile()) fail(declared, `holds "${child}", which is not a regular file`);
      if (--budget.files < 0) fail(declared, `takes the declared skills of this run above ${MAX_DECLARED_SKILL_FILES} files; declare fewer skills or make them smaller`);
      const read = readRegular(join(abs, entry.name));
      if (read === null) fail(declared, `holds "${child}", which cannot be read as a regular file of at most ${MAX_DECLARED_SKILLS_BYTES / 1024} KiB`);
      bytes += read.data.length;
      budget.bytes -= read.data.length;
      if (budget.bytes < 0) fail(declared, `takes the declared skills of this run above ${MAX_DECLARED_SKILLS_BYTES / 1024} KiB; declare fewer skills or make them smaller`);
      files.push({ rel: child, ...read });
    }
  };
  walk(dir, "", 0);
  const main = files.find((file) => file.rel === "SKILL.md");
  if (main === undefined) fail(declared, "has no SKILL.md");
  const front = parseFrontMatter(main.data.toString("utf8"));
  if ("problem" in front) fail(declared, `has a SKILL.md the runner does not accept: ${front.problem}`);
  if (front.keys.some((entry) => asciiLower(entry.key) === "hooks")) fail(declared, "declares hooks in its SKILL.md; a declared skill may not carry hooks");
  const named = frontMatterName(front);
  if (named !== undefined && named !== name) fail(declared, `has the name "${named}" in its SKILL.md; it must be the name of its folder, "${name}"`);
  return { name, source, declared, files, bytes };
}

function parseSkillsFile(root: string): SkillsFile | null {
  const path = join(root, SKILLS_FILE);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) return null;
  if (!info.isFile()) throw new Error(`${SKILLS_FILE} is not a regular file`);
  if (info.size > MAX_SKILLS_FILE_BYTES) throw new Error(`${SKILLS_FILE} is larger than ${MAX_SKILLS_FILE_BYTES / 1024} KiB`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`${SKILLS_FILE} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const parsed = SkillsFile.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`${SKILLS_FILE} is not valid: ${issue === undefined ? "unknown problem" : `${issue.path.join(".") || "(top level)"}: ${issue.message}`}`);
  }
  return parsed.data;
}

/**
 * The declared skills of a run of the repos `aliases`: the global list and the list of each of those repos. The list
 * of another repo is not read, so a mistake there does not stop this run. Throws when the file or one of these skills
 * is refused, or when they are together above the size limits: the run is then not prepared.
 */
export function declaredSkills(root: string | null, aliases: readonly string[]): DeclaredSkills {
  if (root === null) return NO_DECLARED_SKILLS;
  const file = parseSkillsFile(root);
  if (file === null) return NO_DECLARED_SKILLS;
  const budget = newSkillBudget();
  const load = (paths: readonly string[], source: DeclaredSource, list: string): DeclaredSkill[] => {
    const names = new Map<string, string>();
    return paths.map((declared) => {
      const skill = loadDeclaredSkill(root, declared, source, budget);
      const twin = names.get(asciiLower(skill.name));
      if (twin !== undefined) throw new Error(`${SKILLS_FILE}: ${list} names two skills called "${skill.name}" ("${twin}" and "${declared}")`);
      names.set(asciiLower(skill.name), declared);
      return skill;
    });
  };
  const out: DeclaredSkills = { global: load(file.global, "declared_global", '"global"'), repos: new Map() };
  for (const alias of aliases) out.repos.set(alias, load(file.repos[alias] ?? [], "declared_repo", `the list of repo "${alias}"`));
  return out;
}
