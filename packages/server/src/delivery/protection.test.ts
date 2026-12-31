import { afterEach, describe, expect, it } from "vitest";
import { FORGE_PROTECTION, PROTOCOL_VERSION, protectionSummary, type AutoDeliveryState, type ProtectionCheckResult, type RepoRemote, type ServerFrame, type SettingsLogPage } from "@brt/protocol";
import type { RunnerConn } from "../orchestrator/orchestrator.ts";
import { PROTECTION_PREVIEW_MS } from "./auto-delivery.ts";
import { createServer, type RunningServer } from "../http/server.ts";
import { api, login } from "../testing/test-support.ts";

const UI_TOKEN = "ui-token-for-protection-tests";
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

type Ctx = { url: string; cookie: string | undefined; server: RunningServer };
async function start(protectionTimeoutMs = 2_000): Promise<Ctx> {
  const server = await createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, runnerToken: "runner-token-for-protection-tests", dbPath: ":memory:", protectionTimeoutMs });
  servers.push(server);
  return { url: server.url, cookie: await login(server.url, UI_TOKEN), server };
}

const project = { forge: "github", host: "github.com", path: "acme/solar" } as const;
const remote: RepoRemote = { alias: "solar", forge: "github", project: "acme/solar", origin: "git@github.com:acme/solar.git" };

type Asks = Extract<ServerFrame, { type: "forge.protection" }>[];

// A runner of machine `id` with a token of its own that reports solar at acme/solar. Every forge.protection frame the
// server sends it lands in `asks`.
function runner(ctx: Ctx, id: string, capabilities: string[] = ["ticket", FORGE_PROTECTION]): { conn: RunnerConn; asks: Asks } {
  const o = ctx.server.orchestrator;
  if (o.store.getMachine(id) === undefined) o.enrolMachine({ id, labels: [] });
  const asks: Asks = [];
  const conn: RunnerConn = {
    send: (frame: ServerFrame) => {
      if (frame.type === "forge.protection") asks.push(frame);
      return true;
    },
    close: () => {},
  };
  const hello = { type: "hello", protocol: PROTOCOL_VERSION, machine_id: id, hostname: `host-${id}`, runner_version: "0", labels: [], repos: ["solar"], capacity: 1, capabilities, repo_remotes: [remote] };
  expect(o.runnerHello(conn, hello as never, { kind: "machine", machineId: id, tokenHash: o.store.getMachine(id)?.token_hash ?? "" })).toBe(true);
  return { conn, asks };
}

const call = <T>(ctx: Ctx, method: string, path: string, body?: unknown) => api<T>(ctx.url, method, `/api/auto-delivery${path}`, body, ctx.cookie);
const check = (ctx: Ctx) => call<ProtectionCheckResult & { error?: string }>(ctx, "POST", "/repos/solar/protection", {});
// Waits until the entry holds n claims.
async function stored(ctx: Ctx, n: number) {
  for (let i = 0; i < 200 && ((await entry(ctx))?.protection?.length ?? 0) < n; i++) await new Promise((r) => setTimeout(r, 5));
}
const entry = async (ctx: Ctx) => (await call<AutoDeliveryState>(ctx, "GET", "")).body.auto_delivery.repos.solar;
const logLines = async (ctx: Ctx) => (await call<SettingsLogPage>(ctx, "GET", "/log?repo=solar")).body.entries;
async function switchOn(ctx: Ctx) {
  const bind = (await call<{ bind: unknown }>(ctx, "GET", "/repos/solar/binding")).body.bind;
  const res = await call<AutoDeliveryState>(ctx, "PUT", "/repos/solar/enabled", { enabled: true, confirm: "solar", name: "Ada", if_changed_at: (await entry(ctx))?.changed_at ?? null, bind });
  expect(res.status).toBe(200);
}

// Waits until the server sent `n` asks, then answers each as the runner would.
async function answer(ctx: Ctx, who: { conn: RunnerConn; asks: Asks }, id: string, reply: Record<string, unknown>, n = 1) {
  for (let i = 0; i < 100 && who.asks.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  const ask = who.asks[n - 1];
  expect(ask).toBeDefined();
  ctx.server.orchestrator.runnerProtectionRead(who.conn, id, { type: "protection.read", request_id: ask?.request_id ?? "", ...reply } as never);
}

describe("the protection state of the default branch", () => {
  it("asks one machine for the confirmation, stores that answer when the person switches on, with the server's time and the machine, and logs it", async () => {
    const ctx = await start();
    const m1 = runner(ctx, "m1");
    const before = Date.now();
    const pending = check(ctx);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: ["ci", "lint"], branch: "main" });
    const preview = await pending;
    expect(preview.status).toBe(200);
    expect(m1.asks).toEqual([{ type: "forge.protection", request_id: expect.any(String), repo: "solar", project }]);
    expect(preview.body.stored).toBe(false);
    expect(preview.body.claims).toEqual([{ state: "protected", required_checks: ["ci", "lint"], branch: "main", read_at: expect.any(String), machine_id: "m1", enrolled_at: expect.any(String), project }]);
    expect(Date.parse(preview.body.claims[0]?.read_at ?? "")).toBeGreaterThanOrEqual(before);
    // Nothing is stored before the switch is on.
    expect(await entry(ctx)).toBeUndefined();
    await switchOn(ctx);
    const stored = await entry(ctx);
    expect(stored?.protection).toEqual(preview.body.claims);
    expect(m1.asks).toHaveLength(1);
    const lines = await logLines(ctx);
    expect(lines.map((l) => l.field).sort()).toEqual(["binding", "enabled", "protection"]);
    expect(lines.find((l) => l.field === "protection")).toMatchObject({ old_value: null, new_value: { state: "protected", machine_id: "m1" }, actor: { name: "Ada" } });
  });

  it("without a read for the confirmation, switching on asks the bound machine and stores its answer when it comes", async () => {
    const ctx = await start();
    const m1 = runner(ctx, "m1");
    await switchOn(ctx);
    await answer(ctx, m1, "m1", { state: "unprotected", reason: "no_required_check", branch: "main" });
    for (let i = 0; i < 100 && (await entry(ctx))?.protection === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    expect((await entry(ctx))?.protection).toMatchObject([{ state: "unprotected", reason: "no_required_check", machine_id: "m1" }]);
  });

  it("a runner that does not answer, an older runner and an offline machine each give not known with the reason, never protected", async () => {
    const ctx = await start(50);
    runner(ctx, "m1");
    const silent = await check(ctx);
    expect(silent.body.claims).toMatchObject([{ state: "unknown", reason: "no_answer", by_server: true, machine_id: "m1" }]);
    const old = await start();
    const m1 = runner(old, "m1", ["ticket"]);
    const tooOld = await check(old);
    expect(tooOld.body.claims).toMatchObject([{ state: "unknown", reason: "too_old", by_server: true }]);
    // The server never sends the frame to a runner that does not say the capability.
    expect(m1.asks).toEqual([]);
  });

  it("only the answer to its own request, from the machine it asked, on that connection, becomes a claim", async () => {
    const ctx = await start(100);
    const m1 = runner(ctx, "m1");
    const m2 = runner(ctx, "m2");
    const pending = check(ctx);
    for (let i = 0; i < 100 && m1.asks.length + m2.asks.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const asked = m1.asks[0] ?? m2.asks[0];
    const [own, other] = m1.asks[0] ? [{ conn: m1.conn, id: "m1" }, { conn: m2.conn, id: "m2" }] : [{ conn: m2.conn, id: "m2" }, { conn: m1.conn, id: "m1" }];
    const o = ctx.server.orchestrator;
    // Another machine answers the request, also with only the connection or only the id being the wrong one, and an
    // answer to a request never sent: all ignored.
    for (const [conn, id] of [[other.conn, other.id], [other.conn, own.id], [own.conn, other.id]] as const) {
      o.runnerProtectionRead(conn, id, { type: "protection.read", request_id: asked?.request_id ?? "", state: "protected", required_checks: ["ci"] });
    }
    o.runnerProtectionRead(m1.conn, "m1", { type: "protection.read", request_id: "never-sent", state: "protected", required_checks: ["ci"] });
    expect((await pending).body.claims).toMatchObject([{ state: "unknown", reason: "no_answer" }]);
  });

  it("a runner's 'protected' without a check is not protected", async () => {
    const ctx = await start();
    const m1 = runner(ctx, "m1");
    const pending = check(ctx);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: [] });
    expect((await pending).body.claims).toMatchObject([{ state: "unknown", reason: "answer_invalid", required_checks: [] }]);
  });

  it("Check now asks every bound machine that is online; when they disagree the strict answer wins and both are kept", async () => {
    const ctx = await start();
    const m1 = runner(ctx, "m1");
    const m2 = runner(ctx, "m2");
    await switchOn(ctx);
    // Switching on asked every bound machine.
    expect([m1.asks.length, m2.asks.length]).toEqual([1, 1]);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: ["ci"] });
    await answer(ctx, m2, "m2", { state: "protected", required_checks: ["ci"] });
    await stored(ctx, 2);
    const pending = check(ctx);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: ["ci"] }, 2);
    await answer(ctx, m2, "m2", { state: "unknown", reason: "rules_unreadable", detail: "Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)" }, 2);
    const result = await pending;
    expect(result.status).toBe(200);
    expect(result.body.stored).toBe(true);
    const kept = await entry(ctx);
    expect(kept?.protection?.map((c) => [c.machine_id, c.state]).sort()).toEqual([
      ["m1", "protected"],
      ["m2", "unknown"],
    ]);
    expect(protectionSummary(kept, Date.now())).toMatchObject({ state: "unknown", differ: true });
    // One log line per change of a machine's state: m1 said protected twice, m2 changed.
    expect((await logLines(ctx)).filter((l) => l.field === "protection").map((l) => [(l.new_value as { machine_id: string }).machine_id, (l.new_value as { state: string }).state])).toEqual([
      ["m2", "unknown"],
      ["m2", "protected"],
      ["m1", "protected"],
    ]);
    // A second Check now within the minute is refused with the time to wait.
    const again = await check(ctx);
    expect(again.status).toBe(429);
    expect(again.body.error).toMatch(/check again in \d+ s$/);
    // Switching off drops the claims: switched on again, the old answers do not count before new ones come.
    await call(ctx, "PUT", "/repos/solar/enabled", { enabled: false });
    expect((await entry(ctx))?.protection).toBeUndefined();
    await switchOn(ctx);
    expect((await entry(ctx))?.protection ?? []).toEqual([]);
    expect(protectionSummary(await entry(ctx), Date.now())).toMatchObject({ state: "unknown", deciding: { reason: "not_asked" } });
  });

  it("refuses a second read of the same repo while one runs, and a repo no online machine reports", async () => {
    const ctx = await start(200);
    runner(ctx, "m1");
    const first = check(ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect((await check(ctx)).status).toBe(409);
    await first;
    expect((await call(ctx, "POST", "/repos/web/protection", {})).status).toBe(409);
    expect((await call(ctx, "GET", "/repos/solar/protection")).status).toBe(405);
  });

  it("the claim of a machine removed from the binding is not used", async () => {
    const ctx = await start();
    const m1 = runner(ctx, "m1");
    const m2 = runner(ctx, "m2");
    await switchOn(ctx);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: ["ci"] });
    await answer(ctx, m2, "m2", { state: "unprotected", reason: "no_required_check" });
    await stored(ctx, 2);
    expect(protectionSummary(await entry(ctx), Date.now()).state).toBe("unprotected");
    expect((await call(ctx, "DELETE", "/repos/solar/machines/m2")).status).toBe(200);
    const after = await entry(ctx);
    expect(after?.protection?.map((c) => c.machine_id)).toEqual(["m1"]);
    expect(protectionSummary(after, Date.now()).state).toBe("protected");
  });

  it("A and B bound, only A answered: not known, until B answers; adding a machine asks it", async () => {
    const ctx = await start(50);
    const m1 = runner(ctx, "m1");
    const pending = check(ctx);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: ["ci"] });
    await pending;
    runner(ctx, "m2");
    await switchOn(ctx);
    // The confirmation's answer of m1 is stored; m2 is asked and does not answer in time.
    for (let i = 0; i < 100 && (await entry(ctx))?.protection?.length !== 2; i++) await new Promise((r) => setTimeout(r, 5));
    const both = await entry(ctx);
    expect(both?.protection).toMatchObject([{ machine_id: "m1", state: "protected" }, { machine_id: "m2", state: "unknown", reason: "no_answer", by_server: true }]);
    expect(protectionSummary(both, Date.now())).toMatchObject({ state: "unknown", differ: true, deciding: { machine_id: "m2" } });
    // A third machine is added to the binding: it is asked at once.
    const m3 = runner(ctx, "m3");
    const bind = (await call<{ machines: { id: string; enrolled_at: string }[] }>(ctx, "GET", "/repos/solar/binding")).body.machines.find((m) => m.id === "m3");
    const changedAt = (await entry(ctx))?.changed_at;
    expect((await call(ctx, "POST", "/repos/solar/machines", { machine: { id: "m3", enrolled_at: bind?.enrolled_at }, confirm: "solar", name: "Ada", if_changed_at: changedAt })).status).toBe(200);
    await answer(ctx, m3, "m3", { state: "protected", required_checks: ["ci"] });
    for (let i = 0; i < 100 && !(await entry(ctx))?.protection?.some((c) => c.machine_id === "m3"); i++) await new Promise((r) => setTimeout(r, 5));
    expect((await entry(ctx))?.protection?.find((c) => c.machine_id === "m3")).toMatchObject({ state: "protected" });
  });

  it("switching on stores each machine's answer when it comes: a silent machine does not hold back the other", async () => {
    const ctx = await start(5_000);
    const m1 = runner(ctx, "m1");
    runner(ctx, "m2");
    await switchOn(ctx);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: ["ci"] });
    await stored(ctx, 1);
    const now = await entry(ctx);
    expect(now?.protection).toMatchObject([{ machine_id: "m1", state: "protected" }]);
    expect(protectionSummary(now, Date.now())).toMatchObject({ state: "unknown", deciding: { machine_id: "m2", reason: "not_asked" } });
  });

  it("a confirmation answer older than ten minutes is not stored at switch-on; the machine is asked again", async () => {
    const ctx = await start();
    const m1 = runner(ctx, "m1");
    const pending = check(ctx);
    await answer(ctx, m1, "m1", { state: "protected", required_checks: ["ci"] });
    await pending;
    const real = Date.now;
    Date.now = () => real() + PROTECTION_PREVIEW_MS + 1_000;
    try {
      await switchOn(ctx);
    } finally {
      Date.now = real;
    }
    expect((await entry(ctx))?.protection ?? []).toEqual([]);
    expect(m1.asks).toHaveLength(2);
  });
});
