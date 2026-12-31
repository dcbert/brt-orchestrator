import type { ServerResponse } from "node:http";
import { ADVICE_DAYS, AdviceKey, DIGEST_RUNS, FETCH_FAILURE_DAYS, type FetchFailures, RunDigestQuery, RecordAdviceRequest } from "@brt/protocol";
import { HttpError } from "../http-error.ts";
import { sendJson, type ApiRequest, readJson, parseBody, notAllowed, noContent } from "./http-helpers.ts";
import { digestRun } from "../runs/run-digest.ts";
import type { Store } from "../store/store.ts";

// /api/advice, /api/advice/log and /api/advice/show-again: the log of the suggestions advisor. It holds no person.
// /api/advice/runs and /api/advice/fetch-failures: what its rules read from the events of finished runs.
export function handleAdvice(store: Store, req: ApiRequest, res: ServerResponse, url: URL, parts: string[]): void {
  const method = req.method ?? "GET";
  const [, verb] = parts;
  if (verb === undefined) {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, store.adviceLog());
  }
  if (parts.length === 2 && (verb === "runs" || verb === "fetch-failures")) {
    if (method !== "GET") throw notAllowed("GET");
    const since = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    if (verb === "fetch-failures") return sendJson(res, 200, { machines: store.fetchFailures(since(FETCH_FAILURE_DAYS), since(ADVICE_DAYS)) } satisfies FetchFailures);
    const query = parseBody(RunDigestQuery, Object.fromEntries(url.searchParams));
    const runs = store.finishedRuns(query, since(ADVICE_DAYS), DIGEST_RUNS);
    return sendJson(res, 200, { runs: runs.map((run) => digestRun(run, store.digestEvents(run.id), store.deniedTools(run.id))) });
  }
  if (parts.length !== 2 || (verb !== "log" && verb !== "show-again")) throw new HttpError(404, "not found");
  if (method !== "POST") throw notAllowed("POST");
  const body = readJson(req, true);
  if (verb === "log") store.recordAdvice(parseBody(RecordAdviceRequest, body));
  else store.showAdviceAgain(parseBody(AdviceKey, body));
  return noContent(res);
}
