import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ClaimRunRequest,
  CostLimitRequest,
  CreateRunRequest,
  PlanDecisionRequest,
  AnswerDecisionsRequest,
  EvaluateRequest,
  PushBranchRequest,
  LookedAtRequest,
  RevertRequest,
  RememberEvaluationRequest,
  MemoryMarkRequest,
  MemoryMatchRequest,
  memoryRepos,
  type EvaluationMemory,
  SendMessageRequest,
  UpdateRunRequest,
} from "@brt/protocol";
import type { AccessWho } from "../access/access-log.ts";
import type { Auth } from "../access/auth.ts";
import { HttpError } from "../http-error.ts";
import { sendJson, type ApiRequest, readJson, parseBody, Cursor, notAllowed } from "./http-helpers.ts";
import { serverLog } from "../log.ts";
import { LoginEndedError, personFromRequest } from "../access/memory-actor.ts";
import type { MemoryUse } from "../memory/memory-stats.ts";
import { type Memory, evaluationSource } from "../memory/memory.ts";
import { type Orchestrator, clientEvent } from "../orchestrator/orchestrator.ts";
import { person, personWho, whoFromRequest } from "./request-login.ts";

// "Remember this" of an evaluation that is already recorded: a problem here never undoes or refuses the decision, it
// comes back as memory.error. Only a request of a logged-in person makes a node.
function rememberEvaluation(orchestrator: Orchestrator, memory: Memory, auth: Auth, req: IncomingMessage, runId: string, request: EvaluateRequest): EvaluationMemory | undefined {
  if (request.decision !== "request_changes" && request.decision !== "discard") return undefined;
  const from = evaluationSource(orchestrator.store, runId);
  if (from === undefined) return undefined;
  try {
    const actor = personFromRequest(auth, req);
    if (actor === null) return { evaluation: from.evaluation, results: [], error: "memory is written with the login cookie of a person, not with a token" };
    return memory.remember(actor, from, request.remember);
  } catch (error) {
    if (error instanceof HttpError || error instanceof LoginEndedError) return { evaluation: from.evaluation, results: [], error: error.message };
    serverLog("error", `the memory node of run ${runId} could not be made: ${error instanceof Error ? error.name : "unknown error"}`);
    return { evaluation: from.evaluation, results: [], error: "the memory node could not be saved; try again" };
  }
}

// /api/runs and everything below one run.
export function handleRuns(orchestrator: Orchestrator, memory: Memory, memoryUse: MemoryUse, auth: Auth, req: ApiRequest, res: ServerResponse, url: URL, parts: string[]): void | Promise<void> {
  // For the changes that check the login again in their write transaction: another process can end it at any moment.
  const who = (): AccessWho => whoFromRequest(auth, req);
  const method = req.method ?? "GET";
  const [, id, action] = parts;

  if (id === undefined) {
    if (method === "GET") return sendJson(res, 200, orchestrator.store.listRuns());
    if (method === "POST") {
      const request = parseBody(CreateRunRequest, readJson(req));
      return sendJson(res, 201, orchestrator.createRun(request, who()));
    }
    throw notAllowed("GET", "POST");
  }

  if (action === undefined) {
    if (method === "GET") {
      const run = orchestrator.store.getRun(id);
      if (run === undefined) throw new HttpError(404, `unknown run ${id}`);
      return sendJson(res, 200, run);
    }
    if (method === "PATCH") {
      const { priority } = parseBody(UpdateRunRequest, readJson(req));
      return sendJson(res, 200, orchestrator.updatePriority(id, priority));
    }
    throw notAllowed("GET", "PATCH");
  }
  if (parts.length !== 3) throw new HttpError(404, "not found");

  if (action === "events") {
    if (method !== "GET") throw notAllowed("GET");
    if (orchestrator.store.getRun(id) === undefined) throw new HttpError(404, `unknown run ${id}`);
    const after = Cursor.safeParse(url.searchParams.get("after") ?? 0);
    if (!after.success) throw new HttpError(400, "after must be a non-negative integer");
    return sendJson(res, 200, orchestrator.store.eventsAfter(id, after.data).map(clientEvent));
  }
  if (action === "evidence") {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, orchestrator.evidence(id));
  }
  if (action === "file") {
    if (method !== "GET") throw notAllowed("GET");
    const tree = url.searchParams.get("tree");
    const path = url.searchParams.get("path");
    if (!tree || !path) throw new HttpError(400, "tree and path are required");
    const { check } = who();
    const login = (auth.required ? auth.loginHash(req) : null) ?? "no-login";
    return orchestrator.readFile(id, { tree, path, repo: url.searchParams.get("repo") ?? undefined }, login).then((result) => {
      // The login can have ended while the machine read the file.
      check();
      res.setHeader("cache-control", "no-store");
      sendJson(res, 200, result);
    });
  }
  if (action === "change") {
    if (method !== "GET") throw notAllowed("GET");
    const { check } = who();
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    return orchestrator.readChange(id, gone.signal).then(({ name, bytes }) => {
      check();
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${name}"`, "content-length": String(bytes.length), "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(bytes);
    });
  }
  if (action === "stats") {
    if (method !== "GET") throw notAllowed("GET");
    return sendJson(res, 200, orchestrator.stats(id));
  }
  if (action === "messages") {
    if (method !== "POST") throw notAllowed("POST");
    const { text } = parseBody(SendMessageRequest, readJson(req));
    orchestrator.sendMessage(id, text, who());
    return sendJson(res, 202, {});
  }
  if (action === "interrupt") {
    if (method !== "POST") throw notAllowed("POST");
    orchestrator.interrupt(id, who());
    return sendJson(res, 202, {});
  }
  if (action === "stop") {
    if (method !== "POST") throw notAllowed("POST");
    orchestrator.stop(id, who());
    return sendJson(res, 202, {});
  }
  if (action === "evaluate") {
    if (method !== "POST") throw notAllowed("POST");
    const request = parseBody(EvaluateRequest, readJson(req));
    const run = orchestrator.evaluate(id, request, who());
    const remembered = request.remember === undefined ? undefined : rememberEvaluation(orchestrator, memory, auth, req, id, request);
    return sendJson(res, 202, remembered === undefined ? run : { ...run, memory: remembered });
  }
  if (action === "push-branch") {
    if (method !== "POST") throw notAllowed("POST");
    return sendJson(res, 202, orchestrator.pushBranch(id, parseBody(PushBranchRequest, readJson(req)), who()));
  }
  if (action === "plan") {
    if (method !== "POST") throw notAllowed("POST");
    // A plan is approved by a person: a token of a script, a machine or an MCP client cannot do it.
    person(auth, req, "a plan is decided with the login cookie of a person, not with a token");
    return sendJson(res, 202, orchestrator.decidePlan(id, parseBody(PlanDecisionRequest, readJson(req)), who()));
  }
  if (action === "answers") {
    if (method !== "POST") throw notAllowed("POST");
    return sendJson(res, 202, orchestrator.answerDecisions(id, parseBody(AnswerDecisionsRequest, readJson(req)), who()));
  }
  if (action === "remember") {
    if (method !== "POST") throw notAllowed("POST");
    const actor = person(auth, req);
    const { evaluation, ...rest } = parseBody(RememberEvaluationRequest, readJson(req));
    const from = evaluationSource(orchestrator.store, id, evaluation);
    if (from === undefined) throw new HttpError(404, `run ${id} has no request changes or discard with a text at evaluation ${evaluation}`);
    return sendJson(res, 200, memory.remember(actor, from, rest));
  }
  if (action === "memory-matches") {
    if (method !== "POST") throw notAllowed("POST");
    const run = orchestrator.store.getRun(id);
    if (run === undefined || run.kind !== "ticket") throw new HttpError(404, `no ticket run ${id}`);
    const { text, anchors } = parseBody(MemoryMatchRequest, readJson(req));
    return sendJson(res, 200, { matches: memory.matches({ repo: run.repo, repos: memoryRepos(run), ...(run.workspace !== undefined ? { workspace: run.workspace } : {}) }, text, anchors) });
  }
  if (action === "memory-marks") {
    if (method === "GET") return sendJson(res, 200, memoryUse.marks(id));
    if (method !== "POST") throw notAllowed("GET", "POST");
    const actor = person(auth, req);
    const { node_id, mark } = parseBody(MemoryMarkRequest, readJson(req));
    memory.mark(actor, id, node_id, mark);
    return sendJson(res, 200, memoryUse.marks(id));
  }
  if (action === "claim") {
    if (method === "POST") return sendJson(res, 200, orchestrator.claim(id, who(), parseBody(ClaimRunRequest, readJson(req)).take_over));
    if (method === "DELETE") return sendJson(res, 200, orchestrator.release(id, who()));
    throw notAllowed("POST", "DELETE");
  }
  if (action === "looked-at") {
    if (method !== "POST") throw notAllowed("POST");
    const { name, note } = parseBody(LookedAtRequest, readJson(req));
    return sendJson(res, 200, orchestrator.markLookedAt(id, personWho(auth, req, name), note));
  }
  if (action === "revert") {
    if (method === "GET") return sendJson(res, 200, orchestrator.revertPreview(id, url.searchParams.get("repo") ?? undefined));
    if (method !== "POST") throw notAllowed("GET", "POST");
    const { name, repo } = parseBody(RevertRequest, readJson(req));
    return sendJson(res, 202, orchestrator.requestRevert(id, personWho(auth, req, name), repo));
  }
  if (action === "retry-comment") {
    if (method !== "POST") throw notAllowed("POST");
    return sendJson(res, 202, orchestrator.retryComment(id));
  }
  if (action === "cost-limit") {
    if (method !== "POST") throw notAllowed("POST");
    const { max_cost_usd } = parseBody(CostLimitRequest, readJson(req));
    return sendJson(res, 200, orchestrator.updateCostLimit(id, max_cost_usd, who()));
  }
  throw new HttpError(404, "not found");
}
