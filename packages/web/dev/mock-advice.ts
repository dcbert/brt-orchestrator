import { ADVICE_ENTRIES, AdviceKey, DIGEST_RUNS, isFinalRunState, RecordAdviceRequest, RunDigestQuery, runSort, type AdviceEntry, type AdviceLog, type FetchFailures, type Run, type RunDigest } from "@brt/protocol";

// The log of the suggestions advisor in memory, with the rules of Store.recordAdvice.
const entries = new Map<string, { rule: string; subject: string; entry: AdviceEntry; at: string }>();
const id = (rule: string, subject: string, entry: AdviceEntry) => JSON.stringify([rule, subject, entry]);

function log(): AdviceLog {
  const all = [...entries.values()].reverse();
  const counts: AdviceLog["counts"] = {};
  for (const e of all) (counts[e.rule] ??= { shown: 0, accepted: 0, dismissed: 0, expired: 0 })[e.entry] += 1;
  return { dismissed: all.filter((e) => e.entry === "dismissed").map(({ rule, subject, at }) => ({ rule, subject, at })), counts };
}

// Every finished run looks the same: stopped once by the cost limit, a gate that fails on the base commit, refused calls.
const digest = (r: Run): RunDigest => ({
  run_id: r.id,
  state: r.state,
  created_at: r.created_at,
  started: true,
  ...runSort(r),
  cost_complete: r.usage?.cost_usd_estimate !== undefined,
  cost_limit: { first: 5, last: 12, stops: 1, not_raised: 0 },
  gates: r.kind === "ticket" ? [{ gate_id: "lint", verdict: "passed" }, { gate_id: "test", verdict: "baseline_broken" }] : [],
  denials: [{ tool: "WebFetch", count: 4 }],
  ...(r.state === "discarded" ? { ended_by: "person" as const } : {}),
});

function digests(url: URL, runs: Iterable<Run>): [number, unknown] {
  const parsed = RunDigestQuery.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) return [400, { error: "Invalid request." }];
  const { kind, repo, workspace, ticket, review, follow_up } = parsed.data;
  const wanted = [...runs].filter(
    (r) => isFinalRunState(r.state) && r.kind === kind && r.mode === undefined && (review ?? runSort(r).review) === runSort(r).review && (follow_up ?? runSort(r).follow_up) === runSort(r).follow_up && (ticket === undefined ? (workspace === undefined ? r.repo === repo && r.workspace === undefined : r.workspace === workspace) : typeof ticket === "string" ? r.ticket?.key === ticket : r.repo === repo && r.ticket?.number === ticket),
  );
  return [200, { runs: wanted.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, DIGEST_RUNS).map(digest) }];
}

export async function adviceRoute(method: string, url: URL, body: () => Promise<unknown>, runs: Iterable<Run>, failures: FetchFailures["machines"]): Promise<[number, unknown?]> {
  const path = url.pathname;
  if (method === "GET" && path === "/api/advice/runs") return digests(url, runs);
  if (method === "GET" && path === "/api/advice/fetch-failures") return [200, { machines: failures }];
  if (path === "/api/advice") return method === "GET" ? [200, log()] : [405, { error: "method not allowed" }];
  if (method !== "POST") return [405, { error: "method not allowed" }];
  if (path === "/api/advice/show-again") {
    const parsed = AdviceKey.safeParse(await body());
    if (!parsed.success) return [400, { error: "Invalid request." }];
    entries.delete(id(parsed.data.rule, parsed.data.subject, "dismissed"));
    return [204];
  }
  if (path !== "/api/advice/log") return [404, { error: "not found" }];
  const parsed = RecordAdviceRequest.safeParse(await body());
  if (!parsed.success) return [400, { error: "Invalid request." }];
  const { rule, subject, entry } = parsed.data;
  const has = (e: AdviceEntry) => entries.has(id(rule, subject, e));
  const answered = has("accepted") || has("dismissed");
  if (entry === "accepted" || entry === "dismissed") entries.delete(id(rule, subject, "expired"));
  for (const e of ADVICE_ENTRIES) {
    if ((e === "shown" || e === entry) && !has(e) && !(e === "expired" && answered)) entries.set(id(rule, subject, e), { rule, subject, entry: e, at: new Date().toISOString() });
  }
  return [204];
}
