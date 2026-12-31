import {
  MEMORY_LIMITS,
  MEMORY_SUGGESTION_LIMITS,
  isBlank,
  memoryTargets,
  redactTokens,
  unusableAnchorPath,
  type AcceptMemorySuggestionRequest,
  type CreateMemoryNodeRequest,
  type EvaluationDecision,
  type Finding,
  type MemoryAnchor,
  type MemoryKind,
  type MemoryNodeAnswer,
  type MemoryScope,
  type MemorySource,
  type MemorySuggestion,
  type MemorySuggestionFrom,
  type MemorySuggestionList,
  type Run,
  type RunState,
  type StoredEvent,
} from "@brt/protocol";
import { emptyFacts, foldFacts, memoryRunRepos } from "../runs/facts.ts";
import type { PersonActor } from "../access/memory-actor.ts";
import { addValid, firstLine, runTicket, scopeName, type Memory } from "./memory.ts";
import { HttpError } from "../http-error.ts";
import type { Store } from "../store/store.ts";

const STATES: readonly RunState[] = ["delivered", "discarded"];
const DAY_MS = 86_400_000;
// How long one part of a read may hold the server, in ms.
const PART_MS = 20;

// `cursor`: the stored event it was made from. `evaluation`: that event is an evaluation. `until`: the event before which
// the last capture is the tree it is about.
type Found = { suggestion: MemorySuggestion; scope: MemoryScope; cursor: number; until: number; decision?: EvaluationDecision; evaluation?: true };

const EVALUATION_KIND: Partial<Record<EvaluationDecision, MemoryKind>> = { approve: "decision", request_changes: "change_request", discard: "rejection" };

const keyOf = (runId: string, kind: MemoryKind, cursor: number, index?: number): string => `${runId}:${kind}:${cursor}${index === undefined ? "" : `.${index}`}`;

// The key of the suggestion with the words of the evaluation that a node was made from.
export function evaluationKey(source: MemorySource): string | undefined {
  const kind = source.decision === undefined ? undefined : EVALUATION_KIND[source.decision];
  return kind === undefined || source.run_id === undefined || source.evaluation === undefined ? undefined : keyOf(source.run_id, kind, source.evaluation);
}

// Without the characters that the fields of a node refuse, and with credentials replaced: the page shows what can be saved.
const clean = (text: string): string =>
  redactTokens(text.replace(/(?![\t\n\r])\p{Cc}|[\u202a-\u202e\u2066-\u2069]/gu, "")).trim();

const oneLine = (text: string): string => firstLine(text).replace(/[\t\r]/g, " ");

function cutTo(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

// Where a finding of a workspace run goes. The review names the repo, or the path starts with its alias. A repo outside
// `repos` is only a word of the agent: the note is then one of the workspace.
function placeOf(run: Run, repos: readonly string[], finding: Finding): { scope: MemoryScope; anchors: MemoryAnchor[] } {
  const file = finding.file;
  if (run.workspace === undefined) return { scope: { repo: run.repo }, anchors: file === undefined ? [] : [{ path: file }] };
  const inFolder = file !== undefined && finding.repo !== undefined && !file.startsWith(`${finding.repo}/`) ? `${finding.repo}/${file}` : file;
  const anchors = [{ path: inFolder ?? `${finding.repo ?? ""}/` }];
  const target = memoryTargets(run.workspace, repos, anchors).targets[0];
  if (target !== undefined && target.scope.repo !== undefined) return target;
  return { scope: { workspace: run.workspace }, anchors: inFolder === undefined ? [] : anchors };
}

/**
 * Pure. The suggestions of one run from its stored history (Store.historyEvents), oldest first, of every scope the run may
 * write a note for. Text comes from review.parsed, report.parsed and evaluation.recorded only. Two with the same words,
 * scope and anchors count as one, with the keys of both. `leftOut`: the run has more than the limit.
 */
export function runSuggestions(run: Run, events: readonly StoredEvent[]): { found: (Found & { keys: string[] })[]; leftOut: boolean } {
  const facts = emptyFacts();
  const blockers: { cursor: number; at: string; findings: Finding[] }[] = [];
  const evaluations: { cursor: number; at: string; decision: EvaluationDecision; override: boolean; text: string }[] = [];
  let report: { cursor: number; at: string; entries: string[] } | undefined;
  let approved: (NonNullable<typeof report> & { until: number }) | undefined;
  for (const { cursor, envelope } of events) {
    const sent = facts.blockers_sent_to_fix.length;
    foldFacts(facts, envelope);
    if (envelope.origin !== "orchestrator") continue;
    const { event, ts: at } = envelope;
    const fix = facts.blockers_sent_to_fix[sent];
    if (fix !== undefined && fix.not_sent !== true) blockers.push({ cursor, at, findings: fix.blockers });
    if (event.type === "report.parsed" && event.report !== undefined) report = { cursor, at, entries: event.report.open_decisions };
    if (event.type === "evaluation.recorded") {
      evaluations.push({ cursor, at, decision: event.decision, override: event.override, text: event.text ?? "" });
      if (event.decision === "approve") approved = report && { ...report, until: cursor };
    }
  }

  const found: Found[] = [];
  const add = (from: MemorySuggestionFrom, kind: MemoryKind, at: string, cursor: number, index: number | undefined, place: { scope: MemoryScope; anchors: MemoryAnchor[] }, words: { title: string; text: string }, more: Partial<Pick<Found, "decision" | "evaluation" | "until">> = {}): void => {
    const text = clean(words.text);
    const title = oneLine(clean(words.title));
    if (isBlank(title)) return;
    const suggestion: MemorySuggestion = {
      key: keyOf(run.id, kind, cursor, index),
      from,
      kind,
      title,
      body: isBlank(text) ? "" : cutTo(text, MEMORY_LIMITS.body),
      anchors: place.anchors.filter((a) => !unusableAnchorPath(a.path)),
      text_origin: more.evaluation === true ? "person" : "agent",
      run_id: run.id,
      at,
    };
    if (text.length > MEMORY_LIMITS.body) suggestion.cut = true;
    const ticket = runTicket(run);
    if (ticket !== undefined) suggestion.ticket = ticket;
    found.push({ suggestion, scope: place.scope, cursor, until: cursor, ...more });
  };

  const own: { scope: MemoryScope; anchors: MemoryAnchor[] } = { scope: run.workspace === undefined ? { repo: run.repo } : { workspace: run.workspace }, anchors: [] };
  const repos = memoryRunRepos(run, facts);
  const { perRun } = MEMORY_SUGGESTION_LIMITS;
  let room: number = perRun;
  for (const { cursor, at, findings } of blockers) {
    findings.slice(0, room).forEach((f, i) => add("review_blocker", "finding", at, cursor, i, placeOf(run, repos, f), { title: f.title, text: f.title.length > MEMORY_LIMITS.title ? `${f.title}\n\n${f.detail}` : f.detail }));
    room = Math.max(0, room - findings.length);
  }
  const decisions = run.state === "delivered" ? approved : undefined;
  decisions?.entries.slice(0, perRun).forEach((text, i) => add("open_decision", "decision", decisions.at, decisions.cursor, i, own, { title: text, text }, { decision: "approve", until: decisions.until }));
  for (const { cursor, at, decision, override, text } of evaluations) {
    const kind = EVALUATION_KIND[decision];
    if (kind === undefined || (decision === "approve" && !override)) continue;
    add(decision === "approve" ? "override" : (decision as "request_changes" | "discard"), kind, at, cursor, undefined, own, { title: text, text }, { decision, evaluation: true });
  }

  found.sort((a, b) => a.cursor - b.cursor);
  const groups = new Map<string, Found & { keys: string[] }>();
  for (const f of found) {
    const same = JSON.stringify([f.scope.repo ?? null, f.scope.workspace ?? null, f.suggestion.title, f.suggestion.body, f.suggestion.anchors]);
    const group = groups.get(same);
    if (group === undefined) groups.set(same, { ...f, keys: [f.suggestion.key] });
    else group.keys.push(f.suggestion.key);
  }
  const leftOut = blockers.reduce((sum, b) => sum + b.findings.length, 0) > perRun || (decisions?.entries.length ?? 0) > perRun;
  return { found: [...groups.values()], leftOut };
}

const sameScope = (a: MemoryScope, b: MemoryScope): boolean => a.repo === b.repo && a.workspace === b.workspace;

export class MemorySuggestions {
  readonly #store: Store;
  readonly #memory: Memory;

  constructor(store: Store, memory: Memory) {
    this.#store = store;
    this.#memory = memory;
  }

  // Those of the scope that nobody accepted, dismissed or remembered.
  #open(run: Run, scope: MemoryScope, remembered: ReadonlyMap<string, ReadonlySet<number>>): { all: Found[]; open: Found[]; leftOut: boolean } {
    const { found, leftOut } = runSuggestions(run, this.#store.historyEvents(run));
    const all = found.filter((f) => sameScope(f.scope, scope));
    if (all.length === 0) return { all, open: [], leftOut };
    const done = new Set(this.#store.memorySuggestionsDone(run.id));
    for (const evaluation of remembered.get(run.id) ?? []) for (const kind of Object.values(EVALUATION_KIND)) done.add(keyOf(run.id, kind, evaluation));
    return { all, open: all.filter((f) => !f.keys.some((key) => done.has(key))), leftOut };
  }

  // The store is synchronous: other work goes in between the parts.
  async list(scope: MemoryScope, now = Date.now()): Promise<MemorySuggestionList> {
    if (!this.#memory.enabled(scope)) return { enabled: false, suggestions: [], more: false };
    const { days, runs: maxRuns, suggestions: max } = MEMORY_SUGGESTION_LIMITS;
    const runs = this.#store.endedTicketRuns(scope, STATES, new Date(now - days * DAY_MS).toISOString(), maxRuns + 1);
    const remembered = this.#store.rememberedEvaluations();
    const found: MemorySuggestion[] = [];
    let entriesLeftOut = false;
    let started = performance.now();
    for (const run of runs.slice(0, maxRuns)) {
      if (found.length > max) break;
      if (performance.now() - started > PART_MS) {
        await new Promise((done) => setImmediate(done));
        started = performance.now();
      }
      const { open, leftOut } = this.#open(run, scope, remembered);
      found.push(...open.map((f) => f.suggestion));
      if (leftOut) entriesLeftOut = true;
    }
    // Memory can be switched off while other work went in between.
    if (!this.#memory.enabled(scope)) return { enabled: false, suggestions: [], more: false };
    const list: MemorySuggestionList = { enabled: true, suggestions: found.slice(0, max), more: found.length > max };
    if (runs.length > maxRuns) list.runs_left_out = true;
    if (entriesLeftOut) list.entries_left_out = true;
    return list;
  }

  // Read again from the stored run, so nothing of the scope, the source or the origin comes from the request.
  #find(scope: MemoryScope, key: string): { run: Run; found: Found; open: boolean } {
    this.#memory.requireOn(scope);
    const run = this.#store.getRun(key.slice(0, key.indexOf(":")));
    const missing = new HttpError(404, `no such suggestion in ${scopeName(scope)}`);
    if (run === undefined || run.kind !== "ticket" || run.mode === "verify" || !STATES.includes(run.state)) throw missing;
    const { all, open } = this.#open(run, scope, this.#store.rememberedEvaluations());
    const found = all.find((f) => f.suggestion.key === key);
    if (found === undefined) throw missing;
    return { run, found, open: open.includes(found) };
  }

  accept(actor: PersonActor, scope: MemoryScope, request: AcceptMemorySuggestionRequest): MemoryNodeAnswer {
    const { run, found, open } = this.#find(scope, request.key);
    if (!open) throw new HttpError(409, "this suggestion was already accepted or dismissed");
    const { suggestion, cursor, until, decision, evaluation } = found;
    const { key, ...fields } = request;
    const capture = this.#store.captureBefore(run.id, until, run.workspace === undefined ? undefined : (scope.repo ?? ""));
    const source = addValid({}, { run_id: run.id, ticket: suggestion.ticket, decision, evaluation: evaluation === true ? cursor : undefined, base_sha: capture?.base_sha, tree: capture?.tree });
    const changed = (["kind", "title", "body", "anchors"] as const).filter((name) => JSON.stringify(fields[name]) !== JSON.stringify(suggestion[name]));
    const node: CreateMemoryNodeRequest = { ...fields, ...scope, source, text_origin: suggestion.text_origin, level: 0 };
    return this.#memory.create(actor, node, { key, changed });
  }

  // Twice is fine: only the key is kept.
  dismiss(actor: PersonActor, scope: MemoryScope, key: string): void {
    this.#find(scope, key);
    this.#store.dismissMemorySuggestion(actor, key);
  }
}
