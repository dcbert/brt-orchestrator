import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface WorkflowRepo {
  path: string;
  alias: string;
  // owner/name on the forge.
  project: string;
}

export interface WorkflowInfo {
  ticket_key: string;
  default_branch: string;
  repos: WorkflowRepo[];
  // FORGE, FORGE_HOST and TRACKER; absent when not set (the runner then uses GitHub).
  forge?: string;
  forge_host?: string;
  tracker?: string;
  // BRT_TRACKER and TRACKER name two trackers: no ticket run can start.
  tracker_conflict?: string;
}

const PIECE = /'([^']*)'|"((?:[^"\\]|\\.)*)"|([^\s'"#]+)/y;

// One shell-like word: adjacent quoted and plain pieces. Nothing is expanded.
function readWord(text: string, start: number): { word: string; end: number } | null {
  let word = "";
  let at = start;
  let found = false;
  for (;;) {
    PIECE.lastIndex = at;
    const match = PIECE.exec(text);
    if (!match) break;
    found = true;
    word += match[1] ?? (match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : (match[3] ?? ""));
    at = PIECE.lastIndex;
  }
  return found ? { word, end: at } : null;
}

/**
 * Reads only TICKET_KEY, DEFAULT_BRANCH, REPOS, FORGE, FORGE_HOST and TRACKER from the kit's workflow.env. The file is never run:
 * values are taken as written, without expansion.
 */
export function parseWorkflowEnv(text: string): WorkflowInfo {
  const values = new Map<string, string>();
  const items: string[] = [];
  let inArray = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!inArray) {
      if (!line || line.startsWith("#")) continue;
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
      if (!match) continue;
      const key = match[1] as string;
      const rest = match[2] ?? "";
      if (key === "REPOS" && rest.startsWith("(")) {
        inArray = true;
        line = rest.slice(1);
      } else {
        values.set(key, readWord(rest, 0)?.word ?? "");
        continue;
      }
    }
    let at = 0;
    while (at < line.length) {
      const ch = line[at] as string;
      if (ch === " " || ch === "\t") at++;
      else if (ch === "#") break;
      else if (ch === ")") {
        inArray = false;
        break;
      } else {
        const word = readWord(line, at);
        if (!word) break;
        items.push(word.word);
        at = word.end;
      }
    }
  }
  const repos: WorkflowRepo[] = [];
  for (const item of items) {
    const [path = "", alias = "", project = ""] = item.split("|");
    if (path && alias && project) repos.push({ path, alias, project });
  }
  const info: WorkflowInfo = { ticket_key: values.get("TICKET_KEY") || "GH", default_branch: values.get("DEFAULT_BRANCH") || "main", repos };
  const forge = values.get("FORGE")?.toLowerCase();
  const forgeHost = values.get("FORGE_HOST");
  const tracker = values.get("TRACKER")?.toLowerCase();
  if (forge) info.forge = forge;
  if (forgeHost) info.forge_host = forgeHost;
  if (tracker) info.tracker = tracker;
  return info;
}

/**
 * BRT_TRACKER of the runner. It exists because the loader of the workspace kit refuses keys it does not know, TRACKER
 * included. Where a kit takes TRACKER, both may stand, with the same value.
 */
export function withTracker(info: WorkflowInfo, setting: string | undefined): WorkflowInfo {
  if (setting === undefined) return info;
  if (info.tracker === undefined || info.tracker === setting) return { ...info, tracker: setting };
  return { ...info, tracker_conflict: `BRT_TRACKER of the runner is ${setting}, and TRACKER of agent-docs/workflow.env is ${info.tracker}: remove one of the two, or give both the same value` };
}

// tracker: BRT_TRACKER, for a caller that reads tickets.
export function readWorkflowEnv(workspaceRoot: string, tracker?: string): WorkflowInfo {
  const path = join(workspaceRoot, "agent-docs", "workflow.env");
  if (!existsSync(path)) throw new Error(`${path} does not exist`);
  return withTracker(parseWorkflowEnv(readFileSync(path, "utf8")), tracker);
}
