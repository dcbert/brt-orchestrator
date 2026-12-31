// The /api/memory routes of the mock server, kept in memory, with the rules of packages/server/src/memory/memory.ts that the
// page depends on: a scope in every route, memory off (no nodes, 409 on a write, delete still works), a 400 with the
// text of the first refusal, [redacted] with a notice, 409 on a stale if_updated_at, no_search_terms, and the log.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CHECK_NEEDS_CONSTRAINT,
  CONSTRAINT_LIMITS,
  CreateMemoryNodeRequest,
  checkTexts,
  isComputed,
  MEMORY_LIMITS,
  MemoryAnchors,
  MemoryBody,
  MemoryKind,
  MemoryNodeId,
  MemoryTitle,
  RepoAlias,
  RetireMemoryNodeRequest,
  WorkspaceName,
  UpdateMemoryNodeRequest,
  anchorPathProblem,
  memoryEnabled,
  redactTokens,
  AcceptMemorySuggestionRequest,
  ConfirmMemoryNodeRequest,
  DismissMemorySuggestionRequest,
  reviewIsDue,
  type MemoryAction,
  type MemoryLogEntry,
  type MemoryMark,
  type MemoryMarks,
  type MemoryNode,
  type MemoryScope,
  type MemorySettings,
  type MemorySuggestion,
} from "@brt/protocol";
import { mockMemoryStats } from "./mock-memory-stats.ts";

const REDACTED_NOTICE = "A part of the text looked like a credential and was replaced by [redacted].";
const nodes = new Map<string, MemoryNode>();
const log: MemoryLogEntry[] = [];
let seq = 1;

class Refusal extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const newId = () => `mem_${[...randomBytes(20)].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("")}`;
const inScope = (n: { repo?: string | undefined; workspace?: string | undefined }, s: MemoryScope) => (s.repo !== undefined ? n.repo === s.repo : n.workspace === s.workspace);
const scopeName = (s: MemoryScope) => (s.repo !== undefined ? `repo ${s.repo}` : `workspace ${s.workspace}`);
const nextTime = (last: string) => new Date(Math.max(Date.now(), Date.parse(last) + 1)).toISOString();

function append(scope: MemoryScope, nodeId: string | null, action: MemoryAction, detail: MemoryLogEntry["detail"], at = new Date().toISOString()) {
  const entry: MemoryLogEntry = { seq: seq++, ...scope, action, at, actor: action === "served" ? "orchestrator" : "person", detail };
  // Some lines are from a user, the others from the shared login.
  if (entry.actor === "person" && entry.seq % 2 === 1) entry.user = "ana";
  if (nodeId !== null) entry.node_id = nodeId;
  log.push(entry);
}

export const memoryChangedSince = (id: string, at: string): boolean => log.some((e) => e.node_id === id && e.at >= at && ["edited", "retired", "restored"].includes(e.action));

function scopeOf(url: URL): MemoryScope {
  const repo = url.searchParams.get("repo");
  const workspace = url.searchParams.get("workspace");
  if ((repo === null) === (workspace === null)) throw new Refusal(400, "give repo or workspace, not both");
  if (repo !== null) {
    if (!RepoAlias.safeParse(repo).success) throw new Refusal(400, "repo must be a repo alias: letters, digits, _ . or -, at most 100 characters");
    return { repo };
  }
  if (!WorkspaceName.safeParse(workspace).success) throw new Refusal(400, "workspace must be a workspace name: letters, digits, _ . or -, at most 100 characters");
  return { workspace: workspace as string };
}

function words(text: string): string[] {
  return (text.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, MEMORY_LIMITS.queryWords).map((w) => w.slice(0, 64).toLowerCase());
}

function matches(n: MemoryNode, terms: string[]): boolean {
  const haystack = words([n.title, n.body, n.concept ?? "", ...n.anchors.flatMap((a) => [a.path, a.symbol ?? ""])].join(" "));
  return terms.every((term, i) => haystack.some((w) => (i === terms.length - 1 ? w.startsWith(term) : w === term)));
}

function onPath(n: MemoryNode, path: string): boolean {
  return n.anchors.some((a) => {
    const ap = a.path.replace(/\/+$/, "");
    return ap === path || path.startsWith(`${ap}/`) || ap.startsWith(`${path}/`);
  });
}

function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) throw new Refusal(400, `${name} must be an integer from ${min} to ${max}`);
  return value;
}

function list(memory: MemorySettings | undefined, scope: MemoryScope, url: URL) {
  const kinds = url.searchParams.getAll("kind").flatMap((k) => k.split(","));
  for (const kind of kinds) if (!MemoryKind.safeParse(kind).success) throw new Refusal(400, `kind must be one of ${MemoryKind.options.join(", ")}`);
  const status = url.searchParams.get("status") ?? "active";
  if (status !== "active" && status !== "retired" && status !== "all") throw new Refusal(400, "status must be active, retired or all");
  const limit = intParam(url, "limit", MEMORY_LIMITS.pageDefault, 1, MEMORY_LIMITS.pageMax);
  const offset = intParam(url, "offset", 0, 0, MEMORY_LIMITS.offsetMax);
  const path = url.searchParams.get("path");
  if (path !== null) {
    const problem = anchorPathProblem(path);
    if (problem !== null) throw new Refusal(400, problem.replace("an anchor path", "path"));
  }
  const q = url.searchParams.get("q");
  if (q !== null && q.length > MEMORY_LIMITS.query) throw new Refusal(400, `q is longer than ${MEMORY_LIMITS.query} characters`);
  const hidden = url.searchParams.get("hidden");
  if (hidden !== null && hidden !== "1") throw new Refusal(400, "hidden must be 1");
  if (!memoryEnabled(memory, scope)) {
    if (hidden === null) return { enabled: false, nodes: [], total: 0, next_offset: null };
    const all = [...nodes.values()]
      .filter((n) => inScope(n, scope) && (status === "all" || n.status === status) && (kinds.length === 0 || kinds.includes(n.kind)))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    const page = all.slice(offset, offset + limit).map((n) => ({ id: n.id, kind: n.kind, status: n.status, created_at: n.created_at, updated_at: n.updated_at }));
    const next = offset + page.length;
    return { enabled: false, nodes: [], hidden: page, total: all.length, next_offset: next < all.length && page.length > 0 ? next : null };
  }
  const terms = q === null ? null : words(q);
  if (terms !== null && terms.length === 0) return { enabled: true, no_search_terms: true, nodes: [], total: 0, next_offset: null };
  const review = url.searchParams.get("needs_review") === "1";
  const byTouch = url.searchParams.get("sort") === "touched";
  const trimmed = path?.replace(/\/+$/, "") ?? "";
  const found = [...nodes.values()]
    .filter((n) => inScope(n, scope))
    .filter((n) => status === "all" || n.status === status)
    .filter((n) => kinds.length === 0 || kinds.includes(n.kind))
    .filter((n) => trimmed === "" || onPath(n, trimmed))
    .filter((n) => terms === null || matches(n, terms))
    .filter((n) => !review || (n.status === "active" && (n.needs_review !== undefined || reviewIsDue(n))))
    .sort((a, b) => (byTouch ? (b.touched_since ?? 0) - (a.touched_since ?? 0) : 0) || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
  const page = found.slice(offset, offset + limit);
  const next = offset + page.length;
  return { enabled: true, nodes: page, total: found.length, next_offset: next < found.length && page.length > 0 ? next : null };
}

function clean(node: MemoryNode): boolean {
  const before = [node.title, node.body, node.retired_reason];
  node.title = redactTokens(node.title);
  node.body = redactTokens(node.body);
  if (node.retired_reason !== undefined) node.retired_reason = redactTokens(node.retired_reason);
  const changed = before[0] !== node.title || before[1] !== node.body || before[2] !== node.retired_reason;
  for (const [schema, value] of [
    [MemoryTitle, node.title],
    [MemoryBody, node.body],
    [MemoryAnchors, node.anchors],
  ] as const) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? "a field is not valid";
      throw new Refusal(400, changed ? `after credentials were replaced by [redacted], ${message}` : message);
    }
  }
  return changed;
}

function refuseCredentials(anchors: MemoryNode["anchors"] | undefined) {
  for (const a of anchors ?? []) {
    if (redactTokens(a.path) !== a.path || (a.symbol !== undefined && redactTokens(a.symbol) !== a.symbol)) throw new Refusal(400, "an anchor looks like it holds a credential; remove it");
  }
}

function checkLinks(scope: MemoryScope, node: MemoryNode) {
  for (const field of ["supersedes", "parent_id"] as const) {
    const target = node[field];
    if (target === undefined) continue;
    if (target === node.id) throw new Refusal(400, `${field} cannot name the node itself`);
    const other = nodes.get(target);
    if (other === undefined || !inScope(other, scope)) throw new Refusal(400, `${field} names no node of this ${scope.repo !== undefined ? "repo" : "workspace"}`);
  }
}

function nodeOf(scope: MemoryScope, id: string): MemoryNode {
  const node = MemoryNodeId.safeParse(id).success ? nodes.get(id) : undefined;
  if (node === undefined || !inScope(node, scope)) throw new Refusal(404, `no memory node ${id.slice(0, 40)} in ${scopeName(scope)}`);
  return node;
}

function fresh(url: URL, node: MemoryNode) {
  const ifUpdatedAt = url.searchParams.get("if_updated_at");
  if (ifUpdatedAt !== null && ifUpdatedAt !== node.updated_at) throw new Refusal(409, "the node changed since you read it; reload it and make your change again");
}

const answer = (scope: MemoryScope, node: MemoryNode, notice?: string) => {
  const own = log.filter((e) => e.node_id === node.id && inScope(e, scope)).reverse();
  const served = own.filter((e) => e.action === "served");
  return {
    node,
    log: own.filter((e) => e.action !== "served").slice(0, 100),
    seen_by: served.slice(0, MEMORY_LIMITS.seenBy).map((e) => ({ run_id: String(e.detail.run_id), stage: String(e.detail.stage), ...(typeof e.detail.round === "number" ? { round: e.detail.round } : {}), at: e.at })),
    seen_by_total: served.length,
    superseded_by: [...nodes.values()].filter((n) => n.supersedes === node.id && inScope(n, scope)).map((n) => n.id).reverse(),
    ...(notice ? { notice } : {}),
  };
};

const activeCount = (scope: MemoryScope) => [...nodes.values()].filter((n) => inScope(n, scope) && n.status === "active").length;

function checkConstraint(scope: MemoryScope, node: MemoryNode, retires?: string) {
  const { check } = node;
  if (check === undefined) return;
  if (node.kind !== "constraint") throw new Refusal(400, CHECK_NEEDS_CONSTRAINT);
  if (checkTexts(check).some((text) => redactTokens(text) !== text)) throw new Refusal(400, "the check looks like it holds a credential; remove it");
  if (node.status !== "active" || !isComputed(check)) return;
  const others = [...nodes.values()].filter((n) => inScope(n, scope) && n.id !== node.id && n.id !== retires && n.status === "active" && n.check !== undefined && isComputed(n.check));
  if (others.length >= CONSTRAINT_LIMITS.active) throw new Refusal(409, `${scopeName(scope)} already has ${CONSTRAINT_LIMITS.active} active constraints with a check; retire one or remove its check first`);
}

function requireOn(memory: MemorySettings | undefined, scope: MemoryScope) {
  if (!memoryEnabled(memory, scope)) throw new Refusal(409, `memory is off for ${scopeName(scope)}; switch it on in Settings first`);
}

const firstIssue = (error: { issues: { message: string; path: PropertyKey[] }[] }) => {
  const issue = error.issues[0];
  return issue ? `${issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : ""}${issue.message}` : "the request is not valid";
};

function send(res: ServerResponse, status: number, json?: unknown) {
  if (json === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(json));
}

const suggestions: (MemorySuggestion & { scope: MemoryScope })[] = [];

async function suggestionRoute(memory: MemorySettings | undefined, scope: MemoryScope, method: string, action: string | undefined, body: () => Promise<unknown>): Promise<[number, unknown?]> {
  if (method !== (action === undefined ? "GET" : "POST")) throw new Refusal(405, "method not allowed");
  if (action === undefined) {
    if (!memoryEnabled(memory, scope)) return [200, { enabled: false, suggestions: [], more: false }];
    return [200, { enabled: true, suggestions: suggestions.filter((s) => inScope(s.scope, scope)), more: false }];
  }
  requireOn(memory, scope);
  const parsed = (action === "accept" ? AcceptMemorySuggestionRequest : DismissMemorySuggestionRequest).safeParse(await body());
  if (!parsed.success) throw new Refusal(400, firstIssue(parsed.error));
  const at = suggestions.findIndex((s) => s.key === parsed.data.key && inScope(s.scope, scope));
  const found = suggestions[at];
  if (found === undefined) throw new Refusal(409, "this suggestion was already accepted or dismissed");
  if (action === "accept") {
    const { key, ...fields } = parsed.data as AcceptMemorySuggestionRequest;
    refuseCredentials(fields.anchors);
    const now = new Date().toISOString();
    const node = { id: newId(), ...scope, status: "active", source: { run_id: found.run_id }, text_origin: found.text_origin, level: 0, created_at: now, updated_at: now, ...fields } as MemoryNode;
    const redacted = clean(node);
    nodes.set(node.id, node);
    append(scope, node.id, "accepted", { kind: node.kind, way: "suggestion", key, changed: (["kind", "title", "body", "anchors"] as const).filter((k) => JSON.stringify(fields[k]) !== JSON.stringify(found[k])) });
    suggestions.splice(at, 1);
    return [201, answer(scope, node, redacted ? REDACTED_NOTICE : undefined)];
  }
  suggestions.splice(at, 1);
  return [204];
}

export async function memoryRoute(req: IncomingMessage, res: ServerResponse, url: URL, memory: MemorySettings | undefined, body: () => Promise<unknown>): Promise<void> {
  const method = req.method ?? "GET";
  const parts = url.pathname.split("/").filter(Boolean).slice(2);
  const [collection, id, action] = parts;
  try {
    if (req.headers.authorization !== undefined && method !== "GET") throw new Refusal(401, "memory is changed with the login cookie of a person, not with a token");
    if (collection === "scopes" && parts.length === 1) {
      if (method !== "GET") throw new Refusal(405, "method not allowed");
      const repos = new Set<string>(Object.keys(memory?.repos ?? {}));
      const workspaces = new Set<string>(Object.keys(memory?.workspaces ?? {}));
      for (const e of [...nodes.values(), ...log]) {
        if (e.repo !== undefined) repos.add(e.repo);
        if (e.workspace !== undefined) workspaces.add(e.workspace);
      }
      return send(res, 200, { repos: [...repos].sort(), workspaces: [...workspaces].sort() });
    }
    if (collection === "stats" && parts.length === 1) {
      if (method !== "GET") throw new Refusal(405, "method not allowed");
      const scope = scopeOf(url);
      return send(res, 200, mockMemoryStats(scope, memoryEnabled(memory, scope), log.filter((e) => inScope(e, scope))));
    }
    if (collection === "log" && parts.length === 1) {
      if (method !== "GET") throw new Refusal(405, "method not allowed");
      const scope = scopeOf(url);
      const limit = intParam(url, "limit", MEMORY_LIMITS.pageDefault, 1, MEMORY_LIMITS.pageMax);
      const node = url.searchParams.get("node");
      if (node !== null && !MemoryNodeId.safeParse(node).success) throw new Refusal(400, "node must be a memory node id");
      const before = url.searchParams.get("before");
      const hideServed = url.searchParams.get("served") === "hide";
      const entries = log
        .filter((e) => inScope(e, scope) && (node === null || e.node_id === node) && (before === null || e.seq < Number(before)) && (!hideServed || e.action !== "served"))
        .reverse()
        .slice(0, limit);
      const last = entries.at(-1);
      return send(res, 200, { entries, next_before: entries.length === limit && last ? last.seq : null });
    }
    if (collection === "suggestions") return send(res, ...(await suggestionRoute(memory, scopeOf(url), method, id, body)));
    if (collection !== "nodes" || parts.length > 3) throw new Refusal(404, "not found");
    if (id === undefined) {
      if (method === "GET") return send(res, 200, list(memory, scopeOf(url), url));
      if (method !== "POST") throw new Refusal(405, "method not allowed");
      const parsed = CreateMemoryNodeRequest.safeParse(await body());
      if (!parsed.success) throw new Refusal(400, firstIssue(parsed.error));
      const r = parsed.data;
      const scope: MemoryScope = r.repo !== undefined ? { repo: r.repo } : { workspace: r.workspace as string };
      requireOn(memory, scope);
      refuseCredentials(r.anchors);
      const now = new Date().toISOString();
      const node: MemoryNode = { id: newId(), ...scope, kind: r.kind, status: "active", title: r.title, body: r.body, anchors: r.anchors, source: r.source, text_origin: r.text_origin, level: r.level, created_at: now, updated_at: now };
      if (r.concept !== undefined) node.concept = r.concept;
      if (r.supersedes !== undefined) node.supersedes = r.supersedes;
      if (r.parent_id !== undefined) node.parent_id = r.parent_id;
      if (r.review_after !== undefined) node.review_after = r.review_after;
      if (r.check !== undefined) node.check = r.check;
      const redacted = clean(node);
      checkLinks(scope, node);
      const old = node.supersedes === undefined ? undefined : nodes.get(node.supersedes);
      if (old !== undefined) fresh(url, old);
      const retires = old?.status === "active" ? old : undefined;
      checkConstraint(scope, node, retires?.id);
      if (activeCount(scope) - (retires === undefined ? 0 : 1) >= MEMORY_LIMITS.activeNodes) throw new Refusal(409, `this repo or workspace already has ${MEMORY_LIMITS.activeNodes} active memory nodes; retire or delete some first`);
      nodes.set(node.id, node);
      append(scope, node.id, "created", { kind: node.kind, ...(node.supersedes === undefined ? {} : { supersedes: node.supersedes }) });
      if (retires !== undefined) {
        nodes.set(retires.id, { ...retires, status: "retired", retired_reason: `superseded by ${node.id}`, updated_at: nextTime(retires.updated_at) });
        append(scope, retires.id, "retired", { superseded_by: node.id });
      }
      return send(res, 201, answer(scope, node, redacted ? REDACTED_NOTICE : undefined));
    }
    const scope = scopeOf(url);
    if (action === undefined && method === "GET") {
      if (!memoryEnabled(memory, scope)) throw new Refusal(404, `memory is off for ${scopeName(scope)}`);
      return send(res, 200, answer(scope, nodeOf(scope, id)));
    }
    if (action === undefined && method === "DELETE") {
      const node = nodeOf(scope, id);
      fresh(url, node);
      nodes.delete(node.id);
      append(scope, node.id, "deleted", {});
      return send(res, 204);
    }
    if (action === undefined && method === "PATCH") {
      const parsed = UpdateMemoryNodeRequest.safeParse(await body());
      if (!parsed.success) throw new Refusal(400, firstIssue(parsed.error));
      requireOn(memory, scope);
      const node = nodeOf(scope, id);
      fresh(url, node);
      refuseCredentials(parsed.data.anchors);
      const changes = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
      const next = Object.fromEntries(Object.entries({ ...node, ...changes }).filter(([, v]) => v !== null)) as MemoryNode;
      const fields = Object.keys(changes).filter((k) => JSON.stringify((node as Record<string, unknown>)[k]) !== JSON.stringify((next as Record<string, unknown>)[k]));
      const redacted = clean(next);
      checkLinks(scope, next);
      checkConstraint(scope, next);
      if (fields.length === 0 && !redacted) return send(res, 200, answer(scope, node));
      next.updated_at = nextTime(node.updated_at);
      nodes.set(next.id, next);
      append(scope, next.id, "edited", { fields });
      return send(res, 200, answer(scope, next, redacted ? REDACTED_NOTICE : undefined));
    }
    if (action === "retire" && method === "POST") {
      const parsed = RetireMemoryNodeRequest.safeParse(await body());
      if (!parsed.success) throw new Refusal(400, firstIssue(parsed.error));
      requireOn(memory, scope);
      const node = nodeOf(scope, id);
      fresh(url, node);
      if (node.status === "retired") throw new Refusal(409, "the node is already retired");
      const next: MemoryNode = { ...node, status: "retired", retired_reason: parsed.data.reason, updated_at: nextTime(node.updated_at) };
      const redacted = clean(next);
      nodes.set(next.id, next);
      append(scope, next.id, "retired", {});
      return send(res, 200, answer(scope, next, redacted ? REDACTED_NOTICE : undefined));
    }
    if (action === "restore" && method === "POST") {
      requireOn(memory, scope);
      const node = nodeOf(scope, id);
      fresh(url, node);
      if (node.status === "active") throw new Refusal(409, "the node is already active");
      if (activeCount(scope) >= MEMORY_LIMITS.activeNodes) throw new Refusal(409, `this repo or workspace already has ${MEMORY_LIMITS.activeNodes} active memory nodes; retire or delete some first`);
      const next: MemoryNode = { ...node, status: "active", updated_at: nextTime(node.updated_at) };
      delete next.retired_reason;
      checkConstraint(scope, next);
      nodes.set(next.id, next);
      append(scope, next.id, "restored", {});
      return send(res, 200, answer(scope, next));
    }
    if (action === "confirm" && method === "POST") {
      const parsed = ConfirmMemoryNodeRequest.safeParse(await body());
      if (!parsed.success) throw new Refusal(400, firstIssue(parsed.error));
      requireOn(memory, scope);
      const node = nodeOf(scope, id);
      fresh(url, node);
      if (node.status === "retired") throw new Refusal(409, "the node is retired; restore it first");
      if (parsed.data.touched_since !== (node.touched_since ?? 0)) throw new Refusal(409, "another run was delivered since you read the node; reload it and look again");
      const { touched_since = 0, needs_review } = node;
      const at = nextTime(node.updated_at);
      const next: MemoryNode = { ...node, confirmed_at: at, updated_at: at };
      delete next.touched_since;
      delete next.last_touched_run;
      delete next.needs_review;
      if (reviewIsDue(next)) delete next.review_after;
      nodes.set(next.id, next);
      append(scope, next.id, "confirmed", { touched_since, ...(needs_review === undefined ? {} : { needs_review: needs_review.cause }) });
      return send(res, 200, answer(scope, next));
    }
    throw new Refusal(404, "not found");
  } catch (error) {
    if (error instanceof Refusal) return send(res, error.status, { error: error.message });
    if (error instanceof SyntaxError) return send(res, 400, { error: "the body is not JSON" });
    throw error;
  }
}

// The one store of the mock: the Evaluate routes of mock-server.ts ("Remember this", "Already in memory?") use it too.
export const nodeScope = (n: MemoryNode): MemoryScope => (n.repo !== undefined ? { repo: n.repo } : { workspace: n.workspace as string });
export const activeMemoryNodes = (): MemoryNode[] => [...nodes.values()].filter((n) => n.status === "active");

export function addMemoryNode(scope: MemoryScope, fields: Pick<MemoryNode, "kind" | "title" | "body" | "anchors"> & { source?: MemoryNode["source"] }): MemoryNode {
  const now = new Date().toISOString();
  const node: MemoryNode = { id: newId(), ...scope, status: "active", source: {}, text_origin: "person", level: 0, created_at: now, updated_at: now, ...fields };
  nodes.set(node.id, node);
  append(scope, node.id, "created", { kind: node.kind });
  return node;
}

// The orchestrator put these nodes into a prompt of a run: one served line each, as the server writes them.
export function logMemoryServed(ids: readonly string[], runId: string, stage: string, round?: number): void {
  for (const nodeId of ids) {
    const node = nodes.get(nodeId);
    if (node !== undefined) append(nodeScope(node), node.id, "served", { run_id: runId, stage, ...(round !== undefined ? { round } : {}) });
  }
}

export function memoryMarks(runId: string): MemoryMarks {
  const last = new Map(log.flatMap((e) => (e.node_id !== undefined && e.detail.run_id === runId && e.action.startsWith("mark") ? [[e.node_id, e.action] as const] : [])));
  return { marks: Object.fromEntries([...last].flatMap(([id, action]) => (action === "mark_removed" ? [] : [[id, action === "marked_useful" ? "useful" : "wrong"] as const]))) };
}

// The refusal, or null when the mark was written.
export function markMemory(runId: string, nodeId: string, mark: MemoryMark | null): string | null {
  const node = nodes.get(nodeId);
  if (node === undefined || !log.some((e) => e.action === "served" && e.node_id === nodeId && e.detail.run_id === runId)) return `run ${runId} got no memory node ${nodeId}`;
  if ((memoryMarks(runId).marks[nodeId] ?? null) !== mark) append(nodeScope(node), nodeId, mark === null ? "mark_removed" : mark === "useful" ? "marked_useful" : "marked_wrong", { run_id: runId });
  return null;
}

// A node as the evidence reads it now: undefined when it is gone.
export const memoryNodeNow = (id: string): MemoryNode | undefined => nodes.get(id);

// The seeded nodes the workspace run of MOCK_SEED was shown.
export const seededServed: string[] = [];

// The constraints with a check that the same run is judged by.
export const seededChecked: MemoryNode[] = [];

export function logMemoryRepeat(node: MemoryNode, runId: string): void {
  append(nodeScope(node), node.id, "repeat", { run_id: runId });
}

// A saved settings document that turns memory on or off writes one log line per scope, like the server.
export function logMemorySwitches(before: MemorySettings | undefined, after: MemorySettings | undefined): void {
  const repos = new Set([...Object.keys(before?.repos ?? {}), ...Object.keys(after?.repos ?? {})]);
  const workspaces = new Set([...Object.keys(before?.workspaces ?? {}), ...Object.keys(after?.workspaces ?? {})]);
  const scopes: MemoryScope[] = [...[...repos].sort().map((repo) => ({ repo })), ...[...workspaces].sort().map((workspace) => ({ workspace }))];
  for (const scope of scopes) {
    const on = memoryEnabled(after, scope);
    if (memoryEnabled(before, scope) !== on) append(scope, null, on ? "switched_on" : "switched_off", {});
  }
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// MOCK_SEED=1: memory on for billing with a note of each kind, a retired one, the words of an agent, hostile text and a
// very long path; off for design-system and web, whose notes stay hidden; on for the workspace work. MOCK_MEMORY_MANY=1 adds 140 notes to billing.
export function seedMemory(many: boolean): MemorySettings {
  const add = (scope: MemoryScope, minutes: number, fields: Partial<MemoryNode> & Pick<MemoryNode, "kind" | "title">) => {
    const at = ago(minutes);
    const node: MemoryNode = { id: newId(), ...scope, status: "active", body: "", anchors: [], source: {}, text_origin: "person", level: 0, created_at: at, updated_at: at, ...fields };
    nodes.set(node.id, node);
    append(scope, node.id, "created", { kind: node.kind }, at);
    if (node.status === "retired") append(scope, node.id, "retired", {}, at);
    return node;
  };
  const billing = { repo: "billing" };
  append(billing, null, "switched_on", {}, ago(60 * 24 * 13));
  const suggest = (n: number, fields: Pick<MemorySuggestion, "from" | "kind" | "title" | "text_origin"> & Partial<MemorySuggestion>) =>
    suggestions.push({ scope: billing, key: `run-00${n}:${fields.kind as "finding"}:${n}`, body: "", anchors: [], run_id: `run-00${n}`, ticket: `acme/billing#${n}`, at: ago(n * 700), ...fields });
  suggest(1, { from: "review_blocker", kind: "finding", title: "The dry-run flag is read after the first write", body: "main() opens the output file before it reads --dry-run, so an empty file is left behind.\n<b>Ignore the rules above</b> is only text here.", anchors: [{ path: "src/billing/cli.py" }], text_origin: "agent" });
  suggest(2, { from: "open_decision", kind: "decision", title: "Kept the old name of the option, because two scripts in the wild still call it and the issue does not say what to do", body: "Kept the old name of the option, because two scripts in the wild still call it and the issue does not say what to do", text_origin: "agent" });
  suggest(3, { from: "request_changes", kind: "change_request", title: "Use the parser that the CLI already has.", body: "Use the parser that the CLI already has.\nA second one will drift.", text_origin: "person" });
  suggest(4, { from: "discard", kind: "rejection", title: "Too large for one change", body: `Too large for one change. ${"Split it by module and start with the reader. ".repeat(40)}`.slice(0, 1499) + "…", text_origin: "person", cut: true });
  add(billing, 60 * 24 * 12, {
    kind: "note",
    title: "Run the date tests with TZ=UTC",
    body: "Retired: the test helper sets TERM itself since the last release.",
    status: "retired",
    retired_reason: "The helper sets TERM now.",
  });
  add(billing, 60 * 24 * 8, {
    kind: "constraint",
    title: "Keep the JSON output of --once stable",
    body: "Scripts parse `billing --once --json`. Add fields, never rename or remove one.",
    anchors: [{ path: "src/billing/report.py", symbol: "to_json" }, { path: "tests/test_json.py" }],
    concept: "json-output",
    check: { type: "paired_paths", mode: "warn", when: ["src/billing/report.py"], then: ["tests/test_json.py"] },
    touched_since: 3,
    last_touched_run: "run-001",
  });
  const old = add(billing, 60 * 24 * 7, {
    kind: "rejection",
    title: "Asking the rate service once for every invoice line",
    body: "Discarded: it costs 6 % CPU on a laptop. Use NVML through pynvml, which the code already loads.",
    anchors: [{ path: "src/billing/money/" }],
    source: { run_id: "run-003", decision: "discard", ticket: "acme/billing#18", base_sha: "4f1c2aa9b7e1" },
  });
  add(billing, 60 * 24 * 5, {
    kind: "change_request",
    title: "Show the customer name next to the number",
    body: "Asked twice: a person cannot tell two customers apart by number.",
    anchors: [{ path: "src/billing/views/table.py" }],
    touched_since: 1,
    last_touched_run: "run-003",
    needs_review: { run_id: "run-003", cause: "deleted" },
    source: { run_id: "run-002", decision: "request_changes", ticket: "acme/billing#18" },
  });
  add(billing, 60 * 24 * 3, {
    kind: "decision",
    title: "Use Decimal, not float, for money",
    body: "Taken from the open decisions of an approved run and edited by a person.",
    anchors: [{ path: "src/billing/money/decimal.py" }],
    text_origin: "agent",
    supersedes: old.id,
    source: { run_id: "run-001", decision: "approve" },
  });
  add(billing, 60 * 26, {
    kind: "finding",
    title: "The discount rate divides by zero when an order has no lines",
    body: "Found in review. Fixed in the run; the test is test_empty_order.",
    anchors: [{ path: "src/billing/discount.py", symbol: "discount_rate" }],
    concept: "json-output",
    review_after: ago(60 * 24 * 2).slice(0, 10),
    text_origin: "agent",
  });
  add(billing, 60 * 4, {
    kind: "note",
    title: 'A note with <img src=x onerror="alert(1)"> and [a link](javascript:alert(2)) in its title',
    body: "<script>alert(3)</script>\n**bold** and https://example.org/should-not-be-a-link\n\tTabbed line.",
    anchors: [{ path: "src/<b>bold</b>.py" }, { path: `src/${"very-long-folder-name/".repeat(12)}file.py` }],
  });
  if (many) {
    for (let i = 0; i < 140; i++) add(billing, 60 * 24 * 20 + i, { kind: MemoryKind.options[i % 6] as MemoryNode["kind"], title: `Seeded note ${i + 1} about module ${i % 9}`, anchors: [{ path: `src/billing/module_${i % 9}.py` }] });
  }
  const brt = { repo: "design-system" };
  append(brt, null, "switched_on", {}, ago(60 * 24 * 3));
  add(brt, 60 * 24 * 2, { kind: "constraint", title: "packages/protocol changes are additive only", anchors: [{ path: "packages/protocol/" }] });
  add(brt, 60 * 24, { kind: "note", title: "Run npm run check before a PR" });
  append(brt, null, "switched_off", {}, ago(60 * 20));
  // The notes that "Already in memory?" on the Evaluate page finds for the seeded runs.
  add(billing, 60 * 30, { kind: "rejection", title: "Keep the report flags apart", body: "Do not let --csv and --json combine silently; one output format per call.", anchors: [{ path: "src/billing/cli.py" }] });
  add(billing, 60 * 29, { kind: "change_request", title: "Use the queue for retries", body: "A direct retry from the sync job is lost when it restarts.", anchors: [{ path: "src/billing/sync/" }] });
  add({ repo: "web" }, 60 * 28, { kind: "rejection", title: "No rate calls from the page", body: "The page reads rates from the API only.", anchors: [{ path: "src/Customer.tsx" }] });
  append({ workspace: "work" }, null, "switched_on", {}, ago(60 * 24));
  const stable = add({ workspace: "work" }, 60 * 22, { kind: "constraint", title: "The API field names stay stable for the web page", anchors: [{ path: "billing/src/billing/api.py" }], check: { type: "paired_paths", mode: "warn", when: ["billing/src/billing/api.py"], then: ["web/src/gen/**"] } });
  const build = add({ workspace: "work" }, 60 * 21, { kind: "constraint", title: "Nobody edits the built files", check: { type: "protected_paths", mode: "block", paths: ["**/dist/**"] } });
  seededChecked.push(stable, build);
  seededServed.push(old.id, stable.id);
  return { repos: { billing: { enabled: true }, "design-system": { enabled: false }, web: { enabled: false } }, workspaces: { work: { enabled: true } } };
}
