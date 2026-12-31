import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, TICKET_LOOKUP, type MachineToken, type RunnerFrame, type ServerFrame, type TicketLookupResult } from "@brt/protocol";
import { MAX_TICKET_LOOKUPS, Orchestrator, type RunnerConn } from "./orchestrator.ts";
import { Store } from "../store/store.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import { api, connectRunner, type FakeRunner } from "../testing/test-support.ts";

const servers: RunningServer[] = [];
const sockets: { close(): void }[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
});

type LookupFrame = Extract<ServerFrame, { type: "ticket.lookup" }>;

async function setup(machines: { id: string; hello?: Parameters<typeof connectRunner>[2] }[]): Promise<{ url: string; runners: FakeRunner[] }> {
  const server = await createServer({ auth: { mode: "off" }, dbPath: ":memory:" });
  servers.push(server);
  const runners: FakeRunner[] = [];
  for (const m of machines) {
    const res = await api<MachineToken>(server.url, "POST", "/api/machines", { id: m.id, labels: [] });
    const r = await connectRunner(server.url, res.body.token, { machine_id: m.id, capabilities: ["ticket", TICKET_LOOKUP], ...m.hello });
    r.ws.on("error", () => {});
    sockets.push(r.ws);
    runners.push(r);
  }
  return { url: server.url, runners };
}

const lookup = (url: string, body: unknown) => api<TicketLookupResult>(url, "POST", "/api/tickets/lookup", body);
const asked = (r: FakeRunner) => r.frames.take((f): f is LookupFrame => f.type === "ticket.lookup") as Promise<LookupFrame>;

describe("POST /api/tickets/lookup", () => {
  it("asks a machine with the repo and the capability, and answers with the title it reads", async () => {
    const { url, runners } = await setup([{ id: "old", hello: { capabilities: ["ticket"] } }, { id: "m1" }]);
    const pending = lookup(url, { repo: "solar", ticket_number: 42 });
    const frame = await asked(must(runners[1]));
    expect(frame).toMatchObject({ type: "ticket.lookup", repo: "solar", number: 42 });
    expect(frame.key).toBeUndefined();
    must(runners[1]).send({ type: "ticket.lookup", lookup_id: frame.lookup_id, title: "Add a --csv flag", url: "https://github.com/o/solar/issues/42" });
    expect(await pending).toEqual({ status: 200, body: { status: "found", title: "Add a --csv flag", url: "https://github.com/o/solar/issues/42", machine_id: "m1" } });
  });

  it("says when the ticket does not exist, and when the machine cannot read it", async () => {
    const { url, runners } = await setup([{ id: "m1" }]);
    const r = must(runners[0]);
    let pending = lookup(url, { repo: "solar", ticket_number: 9 });
    let frame = await asked(r);
    r.send({ type: "ticket.lookup", lookup_id: frame.lookup_id, not_found: true, error: "Could not resolve to an issue" });
    expect((await pending).body).toEqual({ status: "not_found", machine_id: "m1", message: "#9 was not found: Could not resolve to an issue" });
    pending = lookup(url, { repo: "solar", ticket_number: 9 });
    frame = await asked(r);
    r.send({ type: "ticket.lookup", lookup_id: frame.lookup_id, error: "gh is not logged in" });
    expect((await pending).body).toEqual({ status: "failed", machine_id: "m1", message: "machine m1 could not read #9: gh is not logged in" });
  });

  it("is unavailable when no online machine has the repo and a runner that knows the lookup", async () => {
    const { url } = await setup([{ id: "old", hello: { capabilities: ["ticket"] } }, { id: "m1", hello: { repos: ["other"] } }]);
    const res = await lookup(url, { repo: "solar", ticket_number: 42 });
    expect(res.body.status).toBe("unavailable");
    expect(res.body.status === "unavailable" && res.body.message).toContain("The run can still start");
    expect((await lookup(url, { repo: "other", ticket_key: "PROJ-7" })).body.status).toBe("unavailable");
  });

  it("asks a GitHub worker for a number and a Jira worker for a key, and says when only a key can be read", async () => {
    const jira = { capabilities: ["ticket", "ticket_key", TICKET_LOOKUP] };
    const both = await setup([{ id: "a", hello: jira }, { id: "g" }]);
    const number = lookup(both.url, { repo: "solar", ticket_number: 42 });
    const asked1 = await asked(must(both.runners[1]));
    must(both.runners[1]).send({ type: "ticket.lookup", lookup_id: asked1.lookup_id, title: "By number" });
    expect((await number).body).toMatchObject({ status: "found", machine_id: "g" });
    const key = lookup(both.url, { repo: "solar", ticket_key: "PROJ-7" });
    const asked2 = await asked(must(both.runners[0]));
    must(both.runners[0]).send({ type: "ticket.lookup", lookup_id: asked2.lookup_id, title: "By key" });
    expect((await key).body).toMatchObject({ status: "found", machine_id: "a" });

    const alone = await setup([{ id: "a", hello: jira }]);
    expect((await lookup(alone.url, { repo: "solar", ticket_number: 42 })).body).toEqual({
      status: "unavailable",
      message: "No online machine with the repo solar reads issue numbers. Machine a is a Jira worker, so start the run with the ticket key, such as PROJ-123.",
    });
  });

  it("sends the key and the workspace of a workspace run to a machine of that workspace", async () => {
    const { url, runners } = await setup([{ id: "m1", hello: { capabilities: ["ticket", "ticket_key", "workspace", TICKET_LOOKUP], workspace: "work", repos: ["api", "web"] } }]);
    const pending = lookup(url, { workspace: "work", ticket_key: "PROJ-7" });
    const frame = await asked(must(runners[0]));
    expect(frame).toMatchObject({ repo: "work", workspace: "work", key: "PROJ-7" });
    must(runners[0]).send({ type: "ticket.lookup", lookup_id: frame.lookup_id, title: "Fix login" });
    expect((await pending).body).toEqual({ status: "found", title: "Fix login", machine_id: "m1" });
  });

  it("fails when the machine goes offline before it answers, ignores the answer of another machine, and checks the body", async () => {
    const { url, runners } = await setup([{ id: "m1" }, { id: "m2", hello: { repos: ["elsewhere"] } }]);
    const pending = lookup(url, { repo: "solar", ticket_number: 1 });
    const frame = await asked(must(runners[0]));
    must(runners[1]).send({ type: "ticket.lookup", lookup_id: frame.lookup_id, title: "forged" });
    must(runners[0]).ws.close();
    expect((await pending).body).toEqual({ status: "failed", machine_id: "m1", message: "machine m1 went offline before it answered" });
    expect((await lookup(url, { repo: "solar" })).status).toBe(400);
    expect((await lookup(url, { ticket_number: 1 })).status).toBe(400);
    expect((await api(url, "GET", "/api/tickets/lookup")).status).toBe(405);
  });
});

describe("the lookup of one orchestrator", () => {
  const request = { repo: "solar", ticket_number: 1 };
  const hello = (id: string): Extract<RunnerFrame, { type: "hello" }> => ({
    type: "hello",
    protocol: PROTOCOL_VERSION,
    machine_id: id,
    hostname: "h",
    runner_version: "0",
    labels: [],
    repos: ["solar"],
    capabilities: ["ticket", TICKET_LOOKUP],
    capacity: 1,
  });
  const conn = (sent: ServerFrame[] = [], ok = true): RunnerConn => ({ send: (frame) => (ok && sent.push(frame), ok), close: () => {} });
  let token = "";
  const start = (): Orchestrator => {
    const orchestrator = new Orchestrator({ store: new Store(":memory:") });
    token = orchestrator.enrolMachine({ id: "m1", labels: [] }).token;
    return orchestrator;
  };
  const join = (orchestrator: Orchestrator, c: RunnerConn): void => {
    const auth = orchestrator.authenticateHub(`Bearer ${token}`);
    if (typeof auth === "number") throw new Error(`hub auth failed: ${auth}`);
    expect(orchestrator.runnerHello(c, hello("m1"), auth)).toBe(true);
  };

  it("fails when the machine does not answer in time", async () => {
    const orchestrator = start();
    join(orchestrator, conn());
    const result = await orchestrator.lookupTicket(request, 20);
    expect(result).toMatchObject({ status: "failed", machine_id: "m1" });
    expect(result.status === "failed" && result.message).toContain("did not answer");
    orchestrator.close();
  });

  it("refuses the lookup past the limit of waiting ones, and ends the waiting ones when it closes", async () => {
    const orchestrator = start();
    join(orchestrator, conn());
    const waiting = Array.from({ length: MAX_TICKET_LOOKUPS }, () => orchestrator.lookupTicket(request));
    expect(await orchestrator.lookupTicket(request)).toMatchObject({ status: "failed", message: expect.stringContaining("Too many") });
    orchestrator.close();
    for (const result of await Promise.all(waiting)) expect(result).toEqual({ status: "failed", message: "the server is shutting down" });
    expect(await orchestrator.lookupTicket(request)).toEqual({ status: "failed", message: "the server is shutting down" });
  });

  it("fails at once when the frame cannot be sent", async () => {
    const orchestrator = start();
    join(orchestrator, conn([], false));
    // runnerHello's welcome also fails to send, so the machine is still the live one
    expect(await orchestrator.lookupTicket(request)).toEqual({ status: "failed", machine_id: "m1", message: "machine m1 could not be reached" });
    orchestrator.close();
  });

  it("ends the lookup of a connection that a newer one replaced, without waiting for the timeout", async () => {
    const orchestrator = start();
    const first = conn();
    join(orchestrator, first);
    const pending = orchestrator.lookupTicket(request);
    join(orchestrator, conn());
    orchestrator.runnerClosed(first, "m1");
    expect(await pending).toEqual({ status: "failed", machine_id: "m1", message: "machine m1 went offline before it answered" });
    orchestrator.close();
  });
});

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}
