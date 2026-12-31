import type { WebSocket } from "ws";
import { Event, EventEnvelope, PROTOCOL_VERSION, decodeRunnerFrame, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { z } from "zod";
import { wsSender, errorText } from "./http-helpers.ts";
import { serverLog } from "../log.ts";
import type { HubAuth } from "../access/machines.ts";
import { type Orchestrator, type HubEvent, type RunnerConn } from "../orchestrator/orchestrator.ts";
import { type RunnerTraffic, FLOOD_CLOSE, heldReason, type RunnerLane } from "./runner-traffic.ts";
import { isTemporaryError } from "../store/store.ts";

const KNOWN_EVENTS: ReadonlySet<string> = new Set(Event.options.map((option) => option.shape.type.value));
const EnvelopeHead = EventEnvelope.extend({ event: z.looseObject({ type: z.string() }) });
const shorten = (text: string): string => (text.length > 500 ? `${text.slice(0, 500)}…` : text);

// The events of a frame are still to be decoded, one by one.
type HubFrame = Exclude<RunnerFrame, { type: "events" }> | { type: "events"; events: unknown[] };

function decodeHubFrame(raw: string): { ok: true; frame: HubFrame } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "frame is not valid JSON" };
  }
  const events = (json as { type?: unknown; events?: unknown } | null)?.events;
  if ((json as { type?: unknown } | null)?.type !== "events" || !Array.isArray(events)) {
    const decoded = decodeRunnerFrame(raw);
    if (!decoded.ok) return decoded;
    return { ok: true, frame: decoded.frame };
  }
  if (events.length === 0) return { ok: false, error: "events frame without events" };
  return { ok: true, frame: { type: "events", events } };
}

// An event of a known type whose body fails validation is a runner bug that a resend cannot fix. It comes back as
// `rejected` so the rest of the frame is kept. Everything else that fails, including an unknown event type, fails
// the whole frame: a newer runner keeps such an event in its spool until the orchestrator is upgraded.
function decodeHubEvent(item: unknown, index: number): HubEvent | { error: string } {
  const full = EventEnvelope.safeParse(item);
  if (full.success) return { envelope: full.data };
  const head = EnvelopeHead.safeParse(item);
  if (!head.success) return { error: `event ${index}: ${z.prettifyError(head.error)}` };
  const type = head.data.event.type;
  if (!KNOWN_EVENTS.has(type)) return { error: `unknown event type ${type}; upgrade the orchestrator` };
  const { run_id, origin, seq } = head.data;
  return { rejected: { run_id, origin, seq, error: shorten(z.prettifyError(full.error)) } };
}

const closeReason = (text: string): string => Buffer.from(text).subarray(0, 120).toString("utf8");

export function attachRunner(orchestrator: Orchestrator, traffic: RunnerTraffic, ws: WebSocket, auth: HubAuth, helloTimeoutMs: number): void {
  let machineId: string | null = null;
  let lane: RunnerLane | null = null;
  let heardMs = 0;
  // The runner writes its spool file again at each ack, so a frame gets one ack per run, after its last event.
  let acks: Map<string, number> | null = null;
  const sendNow = wsSender<ServerFrame>(ws);
  const conn: RunnerConn = {
    send: (frame) => {
      if (frame.type !== "ack" || acks === null) return sendNow(frame);
      acks.set(frame.run_id, Math.max(acks.get(frame.run_id) ?? -1, frame.seq));
      return ws.readyState === ws.OPEN;
    },
    close: (code, reason) => {
      lane?.stop();
      ws.close(code, closeReason(reason));
    },
    behind: () => lane?.behind === true,
    heard: () => ({ atMs: heardMs, waiting: lane?.hasWork === true }),
  };
  const flushAcks = (): void => {
    for (const [run_id, seq] of acks ?? []) sendNow({ type: "ack", run_id, seq });
    acks = null;
  };
  const gone = (id: string): void => {
    try {
      orchestrator.runnerClosed(conn, id);
    } catch (error) {
      serverLog("error", `the end of the connection of machine ${id} failed: ${errorText(error)}`);
    }
  };
  // What was not stored is not acked. The frames that wait behind it are dropped with the lane: after the reconnect
  // the runner sends all of them again, in order.
  const failed = (id: string, type: string, error: unknown): void => {
    serverLog("error", `a ${type} frame of machine ${id} failed, so its connection is closed: ${errorText(error)}`);
    conn.close(1011, "the server could not store a frame");
    gone(id);
  };
  const helloTimer = setTimeout(() => conn.close(1008, "no hello"), helloTimeoutMs);
  // ws closes the socket itself after an error such as a frame over maxPayload; without a listener the error would throw.
  ws.on("error", () => {});

  const handle = (id: string, frame: Exclude<HubFrame, { type: "events" }>): void => {
    switch (frame.type) {
      case "hello":
        return conn.close(1008, "hello sent twice");
      case "heartbeat":
        return orchestrator.runnerHeartbeat(id, frame);
      case "command.result":
        return orchestrator.runnerCommandResult(frame, id);
      case "pr.status":
        return orchestrator.runnerPrStatus(id, frame);
      case "terminal.session":
        return orchestrator.runnerTerminalSession(id, frame);
      case "ticket.lookup":
        return orchestrator.runnerTicketLookup(id, frame);
      case "ticket.list":
        return orchestrator.runnerTicketList(conn, id, frame);
      case "preflight.run":
        return orchestrator.runnerPreflightRun(conn, id, frame);
      case "protection.read":
        return orchestrator.runnerProtectionRead(conn, id, frame);
      case "change.content":
        return orchestrator.runnerChangeContent(conn, id, frame);
      case "file.content":
        return orchestrator.runnerFileContent(conn, id, frame);
      case "memory.query":
        return orchestrator.runnerMemoryQuery(conn, id, frame);
    }
  };

  // Caught here and not around the lane: a later slice runs from a timer, where an error would end the server.
  function* work(id: string, raw: string): Generator<number, void> {
    try {
      yield* takeFrame(id, raw);
    } catch (error) {
      failed(id, "runner", error);
    }
  }

  function* takeFrame(id: string, raw: string): Generator<number, void> {
    const decoded = decodeHubFrame(raw);
    if (!decoded.ok) return conn.close(1008, `bad frame: ${decoded.error}`);
    if (decoded.frame.type !== "events") {
      const type = decoded.frame.type;
      try {
        handle(id, decoded.frame);
      } catch (error) {
        // Of these frames only results are sent again, so a reconnect helps no other one.
        if (type === "command.result" || isTemporaryError(error)) return failed(id, type, error);
        serverLog("error", `a ${type} frame of machine ${id} failed: ${errorText(error)}`);
      }
      yield 1;
      return;
    }
    yield 0;
    const events: HubEvent[] = [];
    for (const [index, item] of decoded.frame.events.entries()) {
      const event = decodeHubEvent(item, index);
      if ("error" in event) return conn.close(1008, `bad frame: ${event.error}`);
      events.push(event);
      yield 0;
    }
    acks = new Map();
    for (const event of events) {
      try {
        orchestrator.runnerEvents(conn, id, [event]);
      } catch (error) {
        return failed(id, "events", error);
      }
      yield 1;
    }
    flushAcks();
  }

  const hello = (raw: string): void => {
    const peek = (() => {
      try {
        return JSON.parse(raw) as { type?: unknown; protocol?: unknown };
      } catch {
        return null;
      }
    })();
    if (peek?.type === "hello" && peek.protocol !== PROTOCOL_VERSION) {
      return conn.close(4001, `protocol mismatch: server speaks ${PROTOCOL_VERSION}`);
    }
    const decoded = decodeHubFrame(raw);
    if (!decoded.ok) return conn.close(1008, `bad frame: ${decoded.error}`);
    const frame = decoded.frame;
    if (frame.type !== "hello") return conn.close(1008, "first frame must be hello");
    clearTimeout(helloTimer);
    const id = frame.machine_id;
    const held = traffic.heldMs(id);
    try {
      if (!orchestrator.runnerHello(conn, frame, auth, held > 0 ? { code: FLOOD_CLOSE, reason: heldReason(held) } : undefined)) return;
    } catch (error) {
      return failed(id, "hello", error);
    }
    machineId = id;
    lane = traffic.connect(id, {
      work: (next) => work(id, next),
      pause: () => ws.pause(),
      resume: () => ws.resume(),
      dropped: flushAcks,
      close: (code, reason) => {
        ws.close(code, closeReason(reason));
        gone(id);
      },
    });
  };

  ws.on("message", (data) => {
    if (ws.readyState !== ws.OPEN && lane === null) return;
    try {
      if (lane === null) hello(data.toString());
      else {
        heardMs = Date.now();
        lane.push(data.toString());
      }
    } catch (error) {
      serverLog("error", `a frame of ${machineId === null ? "a runner before its hello" : `machine ${machineId}`} failed, so its connection is closed: ${errorText(error)}`);
      conn.close(1011, "internal error");
    }
  });

  ws.on("close", () => {
    clearTimeout(helloTimer);
    const id = machineId;
    if (id !== null) lane?.finish(() => gone(id));
  });
}
