import { randomBytes } from "node:crypto";
import type { z } from "zod";
import {
  CHECK_NEEDS_CONSTRAINT,
  CONSTRAINT_LIMITS,
  ConstraintCheck,
  CreateMemoryNodeRequest,
  MEMORY_LIMITS,
  MemoryAnchors,
  MemoryBody,
  MemoryKind,
  MemoryNodeId,
  MemoryRetiredReason,
  MemorySource as MemorySourceSchema,
  MemoryTitle,
  RepoAlias,
  Timestamp,
  WorkspaceName,
  RememberRequest,
  anchorPathProblem,
  defaultAnchors,
  memoryTargets,
  memoryRepos,
  type MemoryMark,
  type MemoryMatch,
  type MemoryTarget,
  type RememberResult,
  isBlank,
  memoryEnabled,
  redactTokens,
  checkTexts,
  isComputed,
  type EvaluationMemory,
  type FixedConstraint,
  type MemoryAnchor,
  type MemoryLogPage,
  type MemoryNode,
  type MemoryNodeAnswer,
  type MemoryNodeList,
  type MemoryResultNode,
  type MemoryScopes,
  type MemoryScope,
  type MemorySettings,
  type MemorySource,
  type Run,
  type Settings,
  type UpdateMemoryNodeRequest,
  reviewIsDue,
  stalenessText,
  utcDay,
} from "@brt/protocol";
import type { PersonActor } from "../access/memory-actor.ts";
import { HttpError } from "../http-error.ts";
import type { MemoryQueryRequest, MemoryQueryAnswer } from "../orchestrator/orchestrator.ts";
import { touchTest, type ScopeChange } from "./memory-staleness.ts";
import { memoryBlock, memoryEntry, memoryField, type PromptMemoryNode } from "../runs/prompts.ts";
import { evaluationKey } from "./memory-suggestions.ts";
import { MemoryChangedError, MemoryLimitError, SuggestionDoneError, type MemoryFilter, type MemoryWay, type Store } from "../store/store.ts";

const REDACTED_NOTICE = "A part of the text looked like a credential and was replaced by [redacted].";
const NODE_LOG_LINES = 100;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const newMemoryNodeId = (): string => `mem_${[...randomBytes(20)].map((b) => ALPHABET[b % ALPHABET.length]).join("")}`;

// The search text as an FTS5 expression: only letters and digits reach it, each word in double quotes, so the
// query syntax (quotes, *, NEAR, AND, OR, NOT, column filters such as title:) cannot be used. The last word
// matches as a prefix. undefined: the text has no word.
export function ftsQuery(text: string): string | undefined {
  const words = (text.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, MEMORY_LIMITS.queryWords).map((word) => word.slice(0, 64));
  if (words.length === 0) return undefined;
  return words.map((word, i) => `"${word}"${i === words.length - 1 ? "*" : ""}`).join(" ");
}

const bad = (message: string): HttpError => new HttpError(400, message);

function one(url: URL, name: string): string | undefined {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw bad(`give ${name} once`);
  return values[0];
}

// Every memory route names the repo or the workspace; a node of another one is never read or changed.
export function scopeFromUrl(url: URL): MemoryScope {
  const repo = one(url, "repo");
  const workspace = one(url, "workspace");
  if ((repo === undefined) === (workspace === undefined)) throw bad("give repo or workspace, not both");
  if (repo !== undefined) {
    if (!RepoAlias.safeParse(repo).success) throw bad("repo must be a repo alias: letters, digits, _ . or -, at most 100 characters");
    return { repo };
  }
  if (!WorkspaceName.safeParse(workspace).success) throw bad("workspace must be a workspace name: letters, digits, _ . or -, at most 100 characters");
  return { workspace: workspace as string };
}

function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = one(url, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) throw bad(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

export function listFilterFromUrl(url: URL): MemoryFilter {
  const kinds = url.searchParams.getAll("kind").flatMap((k) => k.split(","));
  for (const kind of kinds) if (!MemoryKind.safeParse(kind).success) throw bad(`kind must be one of ${MemoryKind.options.join(", ")}`);
  const status = one(url, "status") ?? "active";
  if (status !== "active" && status !== "retired" && status !== "all") throw bad("status must be active, retired or all");
  const filter: MemoryFilter = {
    status,
    kinds: kinds as MemoryKind[],
    limit: intParam(url, "limit", MEMORY_LIMITS.pageDefault, 1, MEMORY_LIMITS.pageMax),
    offset: intParam(url, "offset", 0, 0, MEMORY_LIMITS.offsetMax),
  };
  const path = one(url, "path");
  if (path !== undefined) {
    const problem = anchorPathProblem(path);
    if (problem !== null) throw bad(problem.replace("an anchor path", "path"));
    const trimmed = path.replace(/\/+$/, "");
    if (trimmed !== "") filter.path = trimmed;
  }
  const review = one(url, "needs_review");
  if (review !== undefined) {
    if (review !== "1") throw bad("needs_review must be 1");
    filter.reviewOn = utcDay();
  }
  const sort = one(url, "sort");
  if (sort !== undefined) {
    if (sort !== "touched") throw bad("sort must be touched");
    filter.mostTouched = true;
  }
  const q = one(url, "q");
  if (q !== undefined) {
    if (q.length > MEMORY_LIMITS.query) throw bad(`q is longer than ${MEMORY_LIMITS.query} characters`);
    const fts = ftsQuery(q);
    if (fts !== undefined) filter.fts = fts;
    else filter.noTerms = true;
  }
  return filter;
}

// The updated_at the caller last saw; the write answers 409 when the node changed since.
export function ifUpdatedAtFromUrl(url: URL): string | undefined {
  const raw = one(url, "if_updated_at");
  if (raw !== undefined && !Timestamp.safeParse(raw).success) throw bad("if_updated_at must be the updated_at of the node, an ISO time");
  return raw;
}

export function logOptionsFromUrl(url: URL): { nodeId?: string; before?: number; limit: number; served?: boolean } {
  const options: { nodeId?: string; before?: number; limit: number; served?: boolean } = { limit: intParam(url, "limit", MEMORY_LIMITS.pageDefault, 1, MEMORY_LIMITS.pageMax) };
  const served = one(url, "served");
  if (served !== undefined) {
    if (served !== "show" && served !== "hide") throw bad("served must be show or hide");
    options.served = served === "show";
  }
  const node = one(url, "node");
  if (node !== undefined) {
    if (!MemoryNodeId.safeParse(node).success) throw bad("node must be a memory node id");
    options.nodeId = node;
  }
  const before = one(url, "before");
  if (before !== undefined) options.before = intParam(url, "before", 0, 1, Number.MAX_SAFE_INTEGER);
  return options;
}

export const scopeName = (scope: MemoryScope): string => (scope.repo !== undefined ? `repo ${scope.repo}` : `workspace ${scope.workspace}`);
const holdsCredential = (text: string): boolean => redactTokens(text) !== text;

// Anchors and source fields are names and links: a credential there is refused, not redacted.
function credentialProblem(anchors: readonly MemoryAnchor[] | undefined, source: MemorySource | undefined): string | null {
  for (const anchor of anchors ?? []) {
    if (holdsCredential(anchor.path) || (anchor.symbol !== undefined && holdsCredential(anchor.symbol))) return "an anchor looks like it holds a credential; remove it";
  }
  for (const value of [source?.ticket, source?.change_request_url]) {
    if (value !== undefined && holdsCredential(value)) return "the source looks like it holds a credential; remove it";
  }
  return null;
}

// Redacts the free text, then checks every limit on what will be stored: a redaction can make a text longer.
function cleanText(node: MemoryNode): boolean {
  const before = [node.title, node.body, node.retired_reason];
  node.title = redactTokens(node.title);
  node.body = redactTokens(node.body);
  if (node.retired_reason !== undefined) node.retired_reason = redactTokens(node.retired_reason);
  const changed = before[0] !== node.title || before[1] !== node.body || before[2] !== node.retired_reason;
  const checks: [z.ZodType, unknown][] = [
    [MemoryTitle, node.title],
    [MemoryBody, node.body],
    [MemoryAnchors, node.anchors],
  ];
  if (node.retired_reason !== undefined) checks.push([MemoryRetiredReason, node.retired_reason]);
  for (const [schema, value] of checks) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? "a field is not valid";
      throw bad(changed ? `after credentials were replaced by [redacted], ${message}` : message);
    }
  }
  return changed;
}

// The evaluation a node is made from, read from the stored events of the run. The text is the person's: the
// evaluation records only what the person wrote.
export type EvaluationSource = {
  run_id: string;
  evaluation: number;
  decision: "request_changes" | "discard";
  text: string;
  // Without the commit and tree: they are per repo.
  source: MemorySource;
  // One-repo run: its repo. Workspace run: the workspace and the repos of the run.
  repo: string;
  workspace?: string;
  repos: string[];
  // The base commit and tree of the last capture before the evaluation, per repo.
  commits: Record<string, { base_sha?: string; tree?: string }>;
  // The changed paths of that capture; a workspace run names the repo first.
  files: string[];
};

// A field the schema refuses (an odd sha, a long ticket) is left out rather than losing the node.
export function addValid(source: MemorySource, fields: Partial<MemorySource>): MemorySource {
  const out = { ...source } as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && MemorySourceSchema.safeParse({ [key]: value }).success) out[key] = value;
  return out as MemorySource;
}

export const runTicket = (run: Run): string | undefined => (run.ticket === undefined ? undefined : `${run.ticket.repo ?? run.repo}#${run.ticket.number ?? run.ticket.key ?? ""}`);

// `evaluation` absent: the last evaluation of the run. undefined: no evaluation that can make a node. Only an evaluation
// row of orchestrator origin counts: a runner can never store one that is remembered, also not one stored before the
// hub refused such rows (originMayWrite).
export function evaluationSource(store: Store, runId: string, evaluation?: number): EvaluationSource | undefined {
  const run = store.getRun(runId);
  if (run === undefined || run.kind !== "ticket") return undefined;
  const events = store.eventsAfter(runId, 0);
  const index = events.findLastIndex((e) => e.envelope.event.type === "evaluation.recorded" && e.envelope.origin === "orchestrator" && (evaluation === undefined || e.cursor === evaluation));
  const stored = events[index];
  if (stored === undefined) return undefined;
  const event = stored.envelope.event;
  if (event.type !== "evaluation.recorded" || (event.decision !== "request_changes" && event.decision !== "discard") || (event.text ?? "") === "") return undefined;
  // The change the person looked at: the captures of the last round before the evaluation.
  const captures = events.slice(0, index).flatMap((e) => (e.envelope.event.type === "diff.captured" ? [e.envelope.event] : []));
  const round = captures.at(-1)?.round;
  const last = captures.filter((c) => c.round === round);
  const source = addValid({ run_id: run.id, decision: event.decision, evaluation: stored.cursor }, { ticket: runTicket(run) });
  const commits: EvaluationSource["commits"] = {};
  for (const c of last) {
    const repo = run.workspace !== undefined ? c.repo : run.repo;
    if (repo !== undefined) commits[repo] = { base_sha: c.base_sha, ...(c.tree !== undefined ? { tree: c.tree } : {}) };
  }
  const files = last.flatMap((c) => c.files.map((f) => (run.workspace !== undefined && c.repo !== undefined ? `${c.repo}/${f.path}` : f.path)));
  const repos = memoryRepos(run);
  const out: EvaluationSource = { run_id: run.id, evaluation: stored.cursor, decision: event.decision, text: event.text ?? "", source, repo: run.repo, repos, commits, files };
  if (run.workspace !== undefined) out.workspace = run.workspace;
  return out;
}

// Where the nodes of an evaluation go, with their anchors.
function targetsOf(from: Pick<EvaluationSource, "repo" | "workspace" | "repos">, anchors: MemoryAnchor[]): { targets: MemoryTarget[]; left_out: MemoryAnchor[] } {
  if (from.workspace === undefined) return { targets: [{ scope: { repo: from.repo }, anchors }], left_out: [] };
  return memoryTargets(from.workspace, from.repos, anchors);
}

// Short words that say nothing about the subject of a note.
const STOP_WORDS = new Set(
  "a an and are as at be but by can do does for from has have how i if in into is it its may must no not of on or our please should so than that the then there these this to too use was we were what when where which will with would you your".split(" "),
);

// The words of a text that a search for similar notes uses: letters and digits, at least 3 long, no stop word.
export function significantWords(text: string): string[] {
  const words = (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return [...new Set(words)].slice(0, MEMORY_LIMITS.queryWords).map((w) => w.slice(0, 64));
}

// The words of a text as one FTS5 query where any word matches (bm25 ranks the nodes that share more and rarer words).
export function anyWordQuery(text: string): string | undefined {
  const words = significantWords(text);
  return words.length > 0 ? words.map((w) => `"${w}"`).join(" OR ") : undefined;
}

export const firstLine = (text: string): string => (text.split(/\r?\n/).find((l) => !isBlank(l)) ?? "").trim().slice(0, MEMORY_LIMITS.title).trim();

// The next updated_at: always later than the last one, so if_updated_at sees every change.
const nextTime = (last: string): string => new Date(Math.max(Date.now(), Date.parse(last) + 1)).toISOString();

// The notes for a prompt: the rendered block, the ids in their order, and the length of the block. left_out: the
// notes that could have gone in but did not fit the node or character limit.
export type MemorySlice = { block: string; node_ids: string[]; chars: number; left_out: number };

// A node that may go into a prompt. rank: its bm25 value against the ticket text; absent when it did not match.
export type SliceCandidate = { node: MemoryNode; rank?: number | undefined };

// Constraints and rejected approaches first, then change requests, then the rest.
const KIND_ORDER: Record<MemoryKind, number> = { constraint: 0, rejection: 0, change_request: 1, decision: 2, finding: 2, note: 2 };
const ORIGIN_WORDS: Record<MemoryNode["text_origin"], string> = { person: "", agent: ", words of an agent", tracker: ", words from the tracker" };

export const promptNode = (node: MemoryNode, today: string = utcDay()): PromptMemoryNode => ({
  id: node.id,
  kind: node.kind,
  date: node.created_at.slice(0, 10),
  source: `${node.source.run_id !== undefined ? `run ${node.source.run_id}` : "written by a person"}${ORIGIN_WORDS[node.text_origin] ?? ""}`,
  mark: stalenessText(node, today),
  title: node.title,
});

const byId = (a: SliceCandidate, b: SliceCandidate): number => (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0);

// Matched notes: constraints and rejections first, then change requests, then the rest; better bm25 first; then id.
const byRank = (a: SliceCandidate, b: SliceCandidate): number => KIND_ORDER[a.node.kind] - KIND_ORDER[b.node.kind] || (a.rank ?? 0) - (b.rank ?? 0) || byId(a, b);

// Constraints that did not match: the most recently changed first, then id.
const byChange = (a: SliceCandidate, b: SliceCandidate): number => (a.node.updated_at > b.node.updated_at ? -1 : a.node.updated_at < b.node.updated_at ? 1 : 0) || byId(a, b);

// Pure. Only active nodes that matched the ticket, and active constraints. At most `sliceUnmatched` places go to
// constraints that did not match; the other places go to matched notes. Whole entries only: an entry that does not
// fit is left out and the next one is tried. `ordered`: keep the given order and limits only (a command built again).
export function selectSlice(candidates: readonly SliceCandidate[], ordered = false): MemorySlice | undefined {
  const best = new Map<string, SliceCandidate>();
  for (const c of candidates) {
    if (c.node.status !== "active" || (!ordered && c.rank === undefined && c.node.kind !== "constraint")) continue;
    const known = best.get(c.node.id);
    if (known === undefined || (c.rank !== undefined && (known.rank === undefined || c.rank < known.rank))) best.set(c.node.id, c);
  }
  const all = [...best.values()];
  const matched = ordered ? all : all.filter((c) => c.rank !== undefined).sort(byRank);
  const unmatched = ordered ? [] : all.filter((c) => c.rank === undefined).sort(byChange);
  const taken = new Set<SliceCandidate>();
  const entries = new Map<SliceCandidate, string>();
  const length = (): number => memoryBlock([...entries.values()]).length;
  const take = (list: readonly SliceCandidate[], max: number): void => {
    let n = 0;
    for (const c of list) {
      if (n >= max || taken.size >= MEMORY_LIMITS.sliceNodes) return;
      if (taken.has(c)) continue;
      const entry = memoryEntry(promptNode(c.node));
      entries.set(c, entry);
      if (length() > MEMORY_LIMITS.sliceChars) {
        entries.delete(c);
        continue;
      }
      taken.add(c);
      n++;
    }
  };
  const reserved = Math.min(MEMORY_LIMITS.sliceUnmatched, unmatched.length);
  take(matched, MEMORY_LIMITS.sliceNodes - reserved);
  take(unmatched, MEMORY_LIMITS.sliceUnmatched);
  // Places the unmatched constraints did not fill go back to matched notes.
  take(matched, MEMORY_LIMITS.sliceNodes);
  // The block lists matched notes in rank order, then the unmatched constraints.
  const served = [...matched, ...unmatched].filter((c) => taken.has(c));
  if (served.length === 0) return undefined;
  const block = memoryBlock(served.map((c) => entries.get(c) ?? ""));
  return { block, node_ids: served.map((c) => c.node.id), chars: block.length, left_out: all.length - served.length };
}

const SLICE_CANDIDATES = 50;

// The words of a query as one FTS5 expression where any word matches: letters and digits only, each in double quotes.
// Stop words count only when there is nothing else, and short words such as CI always do.
export function toolQuery(text: string): string | undefined {
  const words = [...new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
  const telling = words.filter((w) => !STOP_WORDS.has(w));
  const used = (telling.length > 0 ? telling : words).slice(0, MEMORY_LIMITS.queryWords);
  return used.length > 0 ? used.map((w) => `"${w.slice(0, 64)}"`).join(" OR ") : undefined;
}

// Added to the relevance of a node, which is its bm25 value divided by the best one (0 to 1).
const PATH_WEIGHT = 0.5;
const KIND_WEIGHT: Record<MemoryKind, number> = { constraint: 0.25, rejection: 0.2, change_request: 0.15, finding: 0.1, decision: 0.05, note: 0 };
const NEW_WEIGHT = 0.05;
const NEW_HALF_DAYS = 90;

const pathParts = (path: string): string[] => path.split("/").filter((part) => part !== "" && part !== ".");

// The paths of a query as the anchors of a node name them: for a node of one repo of a workspace run, without the alias.
function pathsFor(node: MemoryNode, paths: readonly string[], workspaceRun: boolean): string[][] {
  const all = paths.map(pathParts);
  if (!workspaceRun || node.repo === undefined) return all;
  return all.flatMap(([first, ...rest]) => (first === node.repo ? [rest] : []));
}

function anchored(node: MemoryNode, paths: readonly (readonly string[])[]): boolean {
  return node.anchors.some((a) => {
    const anchor = pathParts(a.path);
    return anchor.length > 0 && paths.some((path) => anchor.every((part, i) => part === path[i]));
  });
}

// Pure. Age counts from the newest candidate, not from now, so the same nodes and the same query give the same order.
export function rankNodes(found: readonly { node: MemoryNode; rank: number }[], paths: readonly string[], workspaceRun: boolean): MemoryNode[] {
  const best = Math.min(...found.map((f) => f.rank));
  const newest = Math.max(...found.map((f) => Date.parse(f.node.created_at)));
  const score = ({ node, rank }: { node: MemoryNode; rank: number }): number =>
    (best < 0 ? rank / best : 1) +
    (anchored(node, pathsFor(node, paths, workspaceRun)) ? PATH_WEIGHT : 0) +
    KIND_WEIGHT[node.kind] +
    NEW_WEIGHT * 2 ** (-(newest - Date.parse(node.created_at)) / 86_400_000 / NEW_HALF_DAYS);
  return found
    .map((f) => ({ node: f.node, score: score(f) }))
    .sort((a, b) => b.score - a.score || byId(a, b))
    .map((f) => f.node);
}

// memoryField turns "…" into "...", so a "…" at the end always means that the text was cut here.
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

const resultSize = (node: MemoryResultNode): number => Object.values(node).reduce((sum, value) => sum + (value?.length ?? 0), 0);

// A shorter piece of a body says too little to take a place in the answer.
const MIN_TEXT = 40;

// The node as an agent gets it, cut to `max` characters over all fields and `maxText` of body. Its staleness line is
// set here, so the limits count it. undefined: too little room is left for the text.
function resultNode(node: MemoryNode, max: number, maxText: number): { node: MemoryResultNode; cut: boolean } | undefined {
  const { id, kind, date, source, mark } = promptNode(node);
  const title = memoryField(node.title);
  const text = memoryField(node.body);
  const out: MemoryResultNode = { id, kind, title: cut(title, MEMORY_LIMITS.title), text: "", date, source: memoryField(source), ...(mark === undefined ? {} : { staleness: memoryField(mark) }) };
  const room = Math.min(maxText, max - resultSize(out));
  if (room < Math.min(text.length, MIN_TEXT)) return undefined;
  out.text = cut(text, room);
  return { node: out, cut: out.title !== title || out.text !== text };
}

// Pure. The first nodes that fit, best first.
export function searchAnswer(ranked: readonly MemoryNode[]): { nodes: MemoryResultNode[]; truncated: boolean; chars: number } {
  const nodes: MemoryResultNode[] = [];
  let truncated = ranked.length > MEMORY_LIMITS.searchNodes;
  let chars = 0;
  for (const node of ranked.slice(0, MEMORY_LIMITS.searchNodes)) {
    const result = resultNode(node, MEMORY_LIMITS.searchChars - chars, MEMORY_LIMITS.searchText);
    if (result === undefined) return { nodes, truncated: true, chars };
    truncated ||= result.cut;
    chars += resultSize(result.node);
    nodes.push(result.node);
  }
  return { nodes, truncated, chars };
}

// The rules of the shared memory. Reads take a scope and return only that scope; writes take a PersonActor,
// which only an HTTP request that passed the login can make (memory-actor.ts).
export class Memory {
  readonly #store: Store;
  readonly #settings: () => Settings;

  constructor(store: Store, settings: () => Settings) {
    this.#store = store;
    this.#settings = settings;
  }

  enabled(scope: MemoryScope): boolean {
    return memoryEnabled(this.#settings().memory, scope);
  }

  requireOn(scope: MemoryScope): void {
    if (!this.enabled(scope)) throw new HttpError(409, `memory is off for ${scopeName(scope)}; switch it on in Settings first`);
  }

  #node(scope: MemoryScope, id: string): MemoryNode {
    const node = MemoryNodeId.safeParse(id).success ? this.#store.getMemoryNode(scope, id) : undefined;
    if (node === undefined) throw new HttpError(404, `no memory node ${id.slice(0, 40)} in ${scopeName(scope)}`);
    return node;
  }

  #answer(scope: MemoryScope, node: MemoryNode, notice?: string): MemoryNodeAnswer {
    // The runs that saw the node have their own list, so they never push the changes of a person out of `log`.
    const seen = this.#store.memoryServedLines(scope, node.id, MEMORY_LIMITS.seenBy);
    const answer: MemoryNodeAnswer = {
      node,
      log: this.#store.memoryLog(scope, { nodeId: node.id, limit: NODE_LOG_LINES, served: false }),
      seen_by: seen.lines.flatMap((e) => {
        const run = e.detail.run_id;
        const stage = e.detail.stage;
        if (typeof run !== "string" || typeof stage !== "string") return [];
        return [{ run_id: run, stage, ...(typeof e.detail.round === "number" ? { round: e.detail.round } : {}), at: e.at }];
      }),
      seen_by_total: seen.total,
    };
    const newer = this.#store.memorySupersededBy(scope, node.id, MEMORY_LIMITS.seenBy);
    if (newer.length > 0) answer.superseded_by = newer;
    if (notice !== undefined) answer.notice = notice;
    return answer;
  }

  // `hidden`: with memory off, list the nodes without their words, so a person can still delete one. The search and the
  // path filter read words, so they are not used then.
  list(scope: MemoryScope, filter: MemoryFilter, hidden = false): MemoryNodeList {
    if (!this.enabled(scope)) {
      if (!hidden) return { enabled: false, nodes: [], total: 0, next_offset: null };
      const { nodes, total } = this.#store.listMemoryNodes(scope, { status: filter.status, kinds: filter.kinds, limit: filter.limit, offset: filter.offset });
      const next = filter.offset + nodes.length;
      return {
        enabled: false,
        nodes: [],
        hidden: nodes.map((n) => ({ id: n.id, kind: n.kind, status: n.status, created_at: n.created_at, updated_at: n.updated_at })),
        total,
        next_offset: next < total && nodes.length > 0 ? next : null,
      };
    }
    if (filter.noTerms === true) return { enabled: true, no_search_terms: true, nodes: [], total: 0, next_offset: null };
    const { nodes, total } = this.#store.listMemoryNodes(scope, filter);
    const next = filter.offset + nodes.length;
    return { enabled: true, nodes, total, next_offset: next < total && nodes.length > 0 ? next : null };
  }

  get(scope: MemoryScope, id: string): MemoryNodeAnswer {
    if (!this.enabled(scope)) throw new HttpError(404, `memory is off for ${scopeName(scope)}`);
    return this.#answer(scope, this.#node(scope, id));
  }

  scopes(): MemoryScopes {
    return this.#store.memoryScopes();
  }

  // The log holds no node text, so it stays readable when memory is off.
  log(scope: MemoryScope, options: { nodeId?: string; before?: number; limit: number; served?: boolean }): MemoryLogPage {
    const entries = this.#store.memoryLog(scope, options);
    const last = entries.at(-1);
    return { entries, next_before: entries.length === options.limit && last !== undefined ? last.seq : null };
  }

  // supersedes and parent_id name an existing node of the same scope, never the node itself, and make no loop.
  // "Not found" and "other scope" give the same text, so a node id of another scope is not confirmed.
  #checkLinks(scope: MemoryScope, node: MemoryNode): void {
    for (const field of ["supersedes", "parent_id"] as const) {
      const target = node[field];
      if (target === undefined) continue;
      if (target === node.id) throw bad(`${field} cannot name the node itself`);
      let current = this.#store.getMemoryNode(scope, target);
      if (current === undefined) throw bad(`${field} names no node of this ${scope.repo !== undefined ? "repo" : "workspace"}`);
      for (let steps = 0; current !== undefined && steps <= MEMORY_LIMITS.activeNodes * 2; steps++) {
        const next: string | undefined = current[field];
        if (next === undefined) break;
        if (next === node.id) throw bad(`${field} would make a loop`);
        current = this.#store.getMemoryNode(scope, next);
      }
    }
  }

  // `retires`: the node that the same write retires.
  #checkConstraint(scope: MemoryScope, node: MemoryNode, retires?: string): void {
    const { check } = node;
    if (check === undefined) return;
    if (node.kind !== "constraint") throw bad(CHECK_NEEDS_CONSTRAINT);
    if (checkTexts(check).some(holdsCredential)) throw bad("the check looks like it holds a credential; remove it");
    if (node.status !== "active" || !isComputed(check)) return;
    const others = this.#store.checkedConstraints(scope).filter((n) => n.id !== node.id && n.id !== retires && n.check !== undefined && isComputed(n.check));
    if (others.length >= CONSTRAINT_LIMITS.active) throw new HttpError(409, `${scopeName(scope)} already has ${CONSTRAINT_LIMITS.active} active constraints with a check; retire one or remove its check first`);
  }

  #replace(actor: PersonActor, node: MemoryNode, action: "edited" | "retired" | "restored", detail: Record<string, string[]>, options: { limit?: number; ifUpdatedAt?: string }): void {
    try {
      this.#store.replaceMemoryNode(actor, node, action, detail, options);
    } catch (error) {
      if (error instanceof MemoryLimitError || error instanceof MemoryChangedError) throw new HttpError(409, error.message);
      throw error;
    }
  }

  // With `supersedes`, the node it names is retired in the same write when it is active. `ifUpdatedAt` is about that node.
  create(actor: PersonActor, request: CreateMemoryNodeRequest, way: MemoryWay = "by_hand", ifUpdatedAt?: string): MemoryNodeAnswer {
    const scope: MemoryScope = request.repo !== undefined ? { repo: request.repo } : { workspace: request.workspace as string };
    this.requireOn(scope);
    const problem = credentialProblem(request.anchors, request.source);
    if (problem !== null) throw bad(problem);
    const now = new Date().toISOString();
    const node: MemoryNode = {
      id: newMemoryNodeId(),
      ...scope,
      kind: request.kind,
      status: "active",
      title: request.title,
      body: request.body,
      anchors: request.anchors,
      source: request.source,
      text_origin: request.text_origin,
      level: request.level,
      created_at: now,
      updated_at: now,
    };
    if (request.concept !== undefined) node.concept = request.concept;
    if (request.supersedes !== undefined) node.supersedes = request.supersedes;
    if (request.parent_id !== undefined) node.parent_id = request.parent_id;
    if (request.review_after !== undefined) node.review_after = request.review_after;
    if (request.check !== undefined) node.check = request.check;
    const redacted = cleanText(node);
    this.#checkLinks(scope, node);
    const old = node.supersedes === undefined ? undefined : this.#store.getMemoryNode(scope, node.supersedes);
    if (old !== undefined && ifUpdatedAt !== undefined && ifUpdatedAt !== old.updated_at) throw new HttpError(409, new MemoryChangedError().message);
    const retire = old?.status === "active" ? { id: old.id, reason: `superseded by ${node.id}`, updatedAt: nextTime(old.updated_at) } : undefined;
    this.#checkConstraint(scope, node, retire?.id);
    try {
      this.#store.insertMemoryNode(actor, node, MEMORY_LIMITS.activeNodes, way, retire);
    } catch (error) {
      if (error instanceof MemoryLimitError || error instanceof SuggestionDoneError) throw new HttpError(409, error.message);
      throw error;
    }
    return this.#answer(scope, node, redacted ? REDACTED_NOTICE : undefined);
  }

  edit(actor: PersonActor, scope: MemoryScope, id: string, update: UpdateMemoryNodeRequest, ifUpdatedAt?: string): MemoryNodeAnswer {
    this.requireOn(scope);
    const node = this.#node(scope, id);
    if (ifUpdatedAt !== undefined && ifUpdatedAt !== node.updated_at) throw new HttpError(409, new MemoryChangedError().message);
    const problem = credentialProblem(update.anchors, undefined);
    if (problem !== null) throw bad(problem);
    const before = JSON.stringify(node);
    const changes = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
    const next = Object.fromEntries(Object.entries({ ...node, ...changes }).filter(([, value]) => value !== null)) as MemoryNode;
    const old = node as Record<string, unknown>;
    const fields = Object.keys(changes).filter((key) => JSON.stringify(old[key]) !== JSON.stringify((next as Record<string, unknown>)[key]));
    const redacted = cleanText(next);
    if (JSON.stringify(next) === before) return this.#answer(scope, node);
    this.#checkLinks(scope, next);
    this.#checkConstraint(scope, next);
    next.updated_at = nextTime(node.updated_at);
    const options: { ifUpdatedAt?: string } = {};
    if (ifUpdatedAt !== undefined) options.ifUpdatedAt = ifUpdatedAt;
    this.#replace(actor, next, "edited", { fields }, options);
    return this.#answer(scope, next, redacted ? REDACTED_NOTICE : undefined);
  }

  retire(actor: PersonActor, scope: MemoryScope, id: string, reason: string, ifUpdatedAt?: string): MemoryNodeAnswer {
    this.requireOn(scope);
    const node = this.#node(scope, id);
    if (ifUpdatedAt !== undefined && ifUpdatedAt !== node.updated_at) throw new HttpError(409, new MemoryChangedError().message);
    if (node.status === "retired") throw new HttpError(409, "the node is already retired");
    const next: MemoryNode = { ...node, status: "retired", retired_reason: reason, updated_at: nextTime(node.updated_at) };
    const redacted = cleanText(next);
    const options: { ifUpdatedAt?: string } = {};
    if (ifUpdatedAt !== undefined) options.ifUpdatedAt = ifUpdatedAt;
    this.#replace(actor, next, "retired", {}, options);
    return this.#answer(scope, next, redacted ? REDACTED_NOTICE : undefined);
  }

  restore(actor: PersonActor, scope: MemoryScope, id: string, ifUpdatedAt?: string): MemoryNodeAnswer {
    this.requireOn(scope);
    const node = this.#node(scope, id);
    if (ifUpdatedAt !== undefined && ifUpdatedAt !== node.updated_at) throw new HttpError(409, new MemoryChangedError().message);
    if (node.status === "active") throw new HttpError(409, "the node is already active");
    const next: MemoryNode = { ...node, status: "active", updated_at: nextTime(node.updated_at) };
    delete next.retired_reason;
    this.#checkConstraint(scope, next);
    const options: { limit: number; ifUpdatedAt?: string } = { limit: MEMORY_LIMITS.activeNodes };
    if (ifUpdatedAt !== undefined) options.ifUpdatedAt = ifUpdatedAt;
    this.#replace(actor, next, "restored", {}, options);
    return this.#answer(scope, next);
  }

  // "Still true": the marks of the deliveries the person saw are reset, and a review date that has passed is taken away.
  confirm(actor: PersonActor, scope: MemoryScope, id: string, touchedSince: number, ifUpdatedAt?: string): MemoryNodeAnswer {
    this.requireOn(scope);
    const node = this.#node(scope, id);
    if (ifUpdatedAt !== undefined && ifUpdatedAt !== node.updated_at) throw new HttpError(409, new MemoryChangedError().message);
    if (node.status === "retired") throw new HttpError(409, "the node is retired; restore it first");
    if (touchedSince !== (node.touched_since ?? 0)) throw new HttpError(409, "another run was delivered since you read the node; reload it and look again");
    const detail: Record<string, string | number> = { touched_since: touchedSince };
    if (node.needs_review !== undefined) detail.needs_review = node.needs_review.cause;
    const due = reviewIsDue(node);
    if (due && node.review_after !== undefined) detail.review_after = node.review_after;
    this.#store.confirmMemoryNode(actor, scope, id, nextTime(node.updated_at), due, detail);
    return this.#answer(scope, this.#node(scope, id));
  }

  // Also when memory is off: a person can always remove text.
  delete(actor: PersonActor, scope: MemoryScope, id: string, ifUpdatedAt?: string): void {
    let deleted: boolean;
    try {
      // The words of a deleted node do not come back as a suggestion of its run.
      const source = MemoryNodeId.safeParse(id).success ? this.#store.getMemoryNode(scope, id)?.source : undefined;
      deleted = source !== undefined && this.#store.deleteMemoryNode(actor, scope, id, ifUpdatedAt, evaluationKey(source));
    } catch (error) {
      if (error instanceof MemoryChangedError) throw new HttpError(409, error.message);
      throw error;
    }
    if (!deleted) throw new HttpError(404, `no memory node ${id.slice(0, 40)} in ${scopeName(scope)}`);
  }

  // "Remember this" of one evaluation: one node per repo or workspace it goes to. At most one node per evaluation and
  // scope: a second call makes only the nodes that are still missing. Each scope is written on its own, so the answer
  // says per scope what happened.
  remember(actor: PersonActor, from: EvaluationSource, input: unknown): EvaluationMemory {
    const parsed = RememberRequest.safeParse(input);
    if (!parsed.success) throw bad(parsed.error.issues[0]?.message ?? "the memory part is not valid");
    const request = parsed.data;
    const anchors = request.anchors ?? defaultAnchors(from.files).anchors;
    const { targets, left_out } = targetsOf(from, anchors);
    const out: EvaluationMemory = { evaluation: from.evaluation, results: [] };
    if (left_out.length > 0) out.left_out = left_out.map((a) => a.path);
    if (request.already_known !== undefined) {
      const scopes: MemoryScope[] = [...targets.map((t) => t.scope), ...from.repos.map((repo) => ({ repo })), ...(from.workspace !== undefined ? [{ workspace: from.workspace }] : [])];
      const scope = scopes.find((sc) => this.enabled(sc) && this.#store.getMemoryNode(sc, request.already_known as string)?.status === "active");
      if (scope === undefined) throw new HttpError(404, "the node named as already known is not an active node of this run's repo or workspace");
      this.#store.logMemoryRepeat(actor, scope, request.already_known, from.run_id, from.evaluation);
      out.results.push({ ...scope, node_id: request.already_known, repeated: true });
      return out;
    }
    const body = request.body ?? from.text;
    if (body.length > MEMORY_LIMITS.body) throw bad(`the text is longer than ${MEMORY_LIMITS.body} characters, the most a memory node keeps; shorten it and try again`);
    const title = request.title ?? firstLine(body);
    if (isBlank(title)) throw bad("give a title");
    for (const target of targets) {
      const { scope } = target;
      const result: RememberResult = { ...scope };
      out.results.push(result);
      if (!this.enabled(scope)) {
        result.error = `memory is off for ${scopeName(scope)}`;
        continue;
      }
      const done = this.#store.memoryNodeOfEvaluation(scope, from.run_id, from.evaluation);
      if (done !== undefined) {
        result.node_id = done.id;
        continue;
      }
      const commit = scope.repo !== undefined ? from.commits[scope.repo] : undefined;
      const create = CreateMemoryNodeRequest.safeParse({
        ...scope,
        kind: from.decision === "discard" ? "rejection" : "change_request",
        title,
        body,
        anchors: target.anchors,
        source: addValid(from.source, { base_sha: commit?.base_sha, tree: commit?.tree }),
        text_origin: "person",
      });
      if (!create.success) {
        result.error = create.error.issues[0]?.message ?? "the memory node is not valid";
        continue;
      }
      try {
        const answer = this.create(actor, create.data, "remember");
        result.node_id = answer.node.id;
        if (answer.notice !== undefined) result.notice = answer.notice;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        result.error = error.message;
      }
    }
    return out;
  }

  // What a person says about a note after a run that got it. null takes the mark away. The scope comes from the line
  // that says the run got the note, never from the request.
  mark(actor: PersonActor, runId: string, id: string, mark: MemoryMark | null): void {
    const scope = this.#store.memoryServedScope(id, runId);
    if (scope === undefined) throw new HttpError(404, `run ${runId} got no memory node ${id}`);
    this.requireOn(scope);
    this.#node(scope, id);
    this.#store.logMemoryMark(actor, scope, id, runId, mark);
  }

  // "Already in memory?": at most three active nodes of the run's own repos or workspace that may say the same. Nodes
  // that share an anchor and a word come first, then nodes that share a word (any word, bm25), then an anchor.
  matches(from: Pick<EvaluationSource, "repo" | "workspace" | "repos">, text: string, anchors: MemoryAnchor[]): MemoryMatch[] {
    const { targets } = targetsOf(from, anchors);
    if (from.workspace !== undefined && !targets.some((t) => t.scope.workspace !== undefined)) targets.push({ scope: { workspace: from.workspace }, anchors: [] });
    const fts = anyWordQuery(text);
    const base = { status: "active" as const, kinds: [] as MemoryKind[], limit: MEMORY_LIMITS.matches, offset: 0 };
    const byWord: MemoryNode[] = [];
    const byPath: MemoryNode[] = [];
    for (const { scope, anchors: list } of targets) {
      if (!this.enabled(scope)) continue;
      if (fts !== undefined) byWord.push(...this.#store.listMemoryNodes(scope, { ...base, fts }).nodes);
      for (const anchor of list.slice(0, MEMORY_LIMITS.anchors)) {
        const path = anchor.path.replace(/\/+$/, "");
        if (path !== "") byPath.push(...this.#store.listMemoryNodes(scope, { ...base, path }).nodes);
      }
    }
    const pathIds = new Set(byPath.map((n) => n.id));
    const wordIds = new Set(byWord.map((n) => n.id));
    const seen = new Set<string>();
    const ordered = [...byWord.filter((n) => pathIds.has(n.id)), ...byWord, ...byPath.filter((n) => !wordIds.has(n.id))].filter((n) => !seen.has(n.id) && seen.add(n.id));
    return ordered.slice(0, MEMORY_LIMITS.matches).map((n) => {
      const match: MemoryMatch = { id: n.id, kind: n.kind, title: n.title, excerpt: n.body.slice(0, MEMORY_LIMITS.excerpt) };
      if (n.repo !== undefined) match.repo = n.repo;
      if (n.workspace !== undefined) match.workspace = n.workspace;
      return match;
    });
  }

  // The notes for the prompt of a run. `scopes` come from the run record, never from a request; a scope with memory off
  // gives nothing. `only`: the ids served before, in their order, for a command sent again; nothing else is added.
  slice(scopes: readonly MemoryScope[], text: string, only?: readonly string[]): MemorySlice | undefined {
    const on = scopes.filter((scope) => this.enabled(scope));
    if (only !== undefined) {
      const nodes = only.flatMap((id) => {
        const scope = on.find((sc) => this.#store.getMemoryNode(sc, id) !== undefined);
        const node = scope === undefined ? undefined : this.#store.getMemoryNode(scope, id);
        return node === undefined ? [] : [{ node }];
      });
      return selectSlice(nodes, true);
    }
    const fts = anyWordQuery(text);
    const base = { status: "active" as const, kinds: [] as MemoryKind[], limit: SLICE_CANDIDATES, offset: 0 };
    const candidates: SliceCandidate[] = [];
    for (const scope of on) {
      if (fts !== undefined) {
        const { nodes, ranks } = this.#store.listMemoryNodes(scope, { ...base, fts });
        candidates.push(...nodes.map((node, i) => ({ node, rank: ranks?.[i] })));
      }
      candidates.push(...this.#store.listMemoryNodes(scope, { ...base, kinds: ["constraint"] }).nodes.map((node) => ({ node })));
    }
    return selectSlice(candidates);
  }

  // The checks a run of these scopes uses from its first gate round on, in the order of the scopes, then by id. It throws
  // when one cannot be read, so a rule is never left out in silence.
  constraints(scopes: readonly MemoryScope[]): FixedConstraint[] {
    return scopes
      .filter((scope) => this.enabled(scope))
      .flatMap((scope) => this.#store.checkedConstraints(scope).map((node) => ({ node_id: node.id, ...scope, node_updated_at: node.updated_at, check: ConstraintCheck.parse(node.check) })))
      .filter((constraint) => isComputed(constraint.check));
  }

  // The repos with memory on that have a check.
  checkedRepos(): string[] {
    return Object.keys(this.#settings().memory?.repos ?? {}).filter((repo) => this.constraints([{ repo }]).length > 0);
  }

  // The answer to a memory.query. `scopes` come from the run record; a scope with memory off gives nothing. A node that
  // is retired, deleted or of another scope is "not found", with the same text as an unknown id.
  query(scopes: readonly MemoryScope[], request: MemoryQueryRequest): MemoryQueryAnswer {
    const on = scopes.filter((scope) => this.enabled(scope));
    if (request.op === "expand") {
      const node = this.lookup(on, request.node_id ?? "");
      const result = node?.status === "active" ? resultNode(node, MEMORY_LIMITS.expandChars, MEMORY_LIMITS.expandChars) : undefined;
      if (result === undefined) return { nodes: [], truncated: false, chars: 0, error: "no memory node with this id was found" };
      return { nodes: [result.node], truncated: result.cut, chars: resultSize(result.node) };
    }
    const fts = toolQuery(request.query ?? "");
    if (fts === undefined) return { nodes: [], truncated: false, chars: 0 };
    const found = on.flatMap((scope) => {
      const { nodes, ranks } = this.#store.listMemoryNodes(scope, { status: "active", kinds: (request.kinds ?? []) as MemoryKind[], limit: MEMORY_LIMITS.activeNodes, offset: 0, fts });
      return nodes.map((node, i) => ({ node, rank: ranks?.[i] ?? 0 }));
    });
    return searchAnswer(rankNodes(found, request.paths ?? [], scopes.some((scope) => scope.workspace !== undefined)));
  }

  // The audit log of each served node gets the run.
  served(scopes: readonly MemoryScope[], nodeIds: readonly string[], runId: string, stage: string, round: number | undefined): void {
    for (const id of nodeIds) {
      const scope = scopes.find((sc) => this.#store.getMemoryNode(sc, id) !== undefined);
      if (scope !== undefined) this.#store.logMemoryServed(scope, id, runId, stage, round);
    }
  }

  // A run was delivered: marks the active nodes of the changed scopes that have an anchor on a changed path. Also while
  // memory is off there, so a node does not look fresh when it is switched on again. No text of a node is read.
  delivered(runId: string, changes: readonly ScopeChange[]): void {
    const touches = changes.flatMap(({ scope, files }) => {
      const test = touchTest(files);
      return this.#store.activeMemoryAnchors(scope).flatMap(({ id, anchors }) => {
        const touch = test(anchors);
        return touch === undefined ? [] : [{ scope, id, ...touch }];
      });
    });
    this.#store.touchMemoryNodes(runId, touches);
  }

  // A served node as the evidence pack shows it: read now, so an edit shows the new title and a deleted node has none.
  lookup(scopes: readonly MemoryScope[], id: string): MemoryNode | undefined {
    if (!MemoryNodeId.safeParse(id).success) return undefined;
    for (const scope of scopes) {
      const node = this.#store.getMemoryNode(scope, id);
      if (node !== undefined) return node;
    }
    return undefined;
  }

  changedSince(id: string, at: string): boolean {
    return this.#store.memoryNodeChangedSince(id, at);
  }

  // True when a save would turn memory on or off somewhere; the save then needs a person.
  switchesChange(before: Settings, after: Settings): boolean {
    return switchedScopes(before.memory, after.memory).length > 0;
  }

  // A saved Settings document that turns memory on or off for a repo or workspace writes one log line for each.
  settingsSaved(actor: PersonActor, before: Settings, after: Settings): void {
    for (const scope of switchedScopes(before.memory, after.memory)) {
      this.#store.logMemorySwitch(actor, scope, memoryEnabled(after.memory, scope));
    }
  }
}

function switchedScopes(before: MemorySettings | undefined, after: MemorySettings | undefined): MemoryScope[] {
  const scopes: MemoryScope[] = [];
  const repos = new Set([...Object.keys(before?.repos ?? {}), ...Object.keys(after?.repos ?? {})]);
  const workspaces = new Set([...Object.keys(before?.workspaces ?? {}), ...Object.keys(after?.workspaces ?? {})]);
  for (const repo of [...repos].sort()) scopes.push({ repo });
  for (const workspace of [...workspaces].sort()) scopes.push({ workspace });
  return scopes.filter((scope) => memoryEnabled(before, scope) !== memoryEnabled(after, scope));
}
