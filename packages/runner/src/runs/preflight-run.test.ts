import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeDriver, FIXTURES, loadFixture } from "@brt/testkit";
import { PREFLIGHT_RUN, type Machine, type MachineToken } from "@brt/protocol";
import { createServer, type RunningServer } from "../../../server/src/http/server.ts";
import { api, connectFeed, type FakeFeed } from "../../../server/src/testing/test-support.ts";
import { createRunner, type Runner } from "./runner.ts";
import { waitFor } from "../testing/test-support.ts";
import { removeTree } from "../workspace/workspace.ts";

type MachineFrame = { type: "machine"; machine: Machine; preflight_unchanged?: true };

describe("preflight on demand, server and runner together", () => {
  const cleanup: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  it("starts a preflight on the runner and the new result reaches the browser feed", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "brt-preflight-run-")));
    cleanup.push(() => removeTree(root));
    const server: RunningServer = await createServer({ auth: { mode: "off" }, dbPath: ":memory:" });
    cleanup.push(() => server.close());
    const { token } = (await api<MachineToken>(server.url, "POST", "/api/machines", { id: "m1", labels: [] })).body;
    let checks = 0;
    const runner: Runner = createRunner({
      config: { server_url: server.url.replace(/^http/, "ws"), token, machine_id: "m1", hostname: "worker-1", labels: [], state_dir: join(root, "state"), capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000, preflight: { interval_ms: null } },
      repos: new Map(),
      workspace_root: null,
      driver: createFakeDriver({ messages: loadFixture(FIXTURES.toolUse) }),
      hub: { heartbeatMs: 60_000, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
      claude_check: async () => {
        checks += 1;
        return { id: "claude_code", status: "ok", message: "stub" };
      },
    });
    runner.start();
    cleanup.push(() => runner.stop());
    const feed: FakeFeed = await connectFeed(server.url);
    cleanup.push(() => feed.ws.close());
    const machine = async () => (await api<Machine[]>(server.url, "GET", "/api/machines")).body[0] as Machine;
    await waitFor(() => checks === 1, 10_000);
    await waitFor(() => feed.frames.seen.some((f) => f.type === "machine" && f.machine.preflight !== undefined), 10_000);
    const before = (await machine()).preflight?.finished_at;
    expect((await machine()).capabilities).toContain(PREFLIGHT_RUN);

    const res = await api<Machine>(server.url, "POST", "/api/machines/m1/preflight");
    expect(res.status).toBe(202);
    const done = await feed.frames.take<MachineFrame>((f) => f.type === "machine" && f.machine.preflight_run?.finished_at !== undefined, 10_000);
    expect(checks).toBe(2);
    expect(done.machine.preflight_run).toMatchObject({ changed: false });
    expect(done.machine.preflight_run?.error).toBeUndefined();
    expect(done.machine.preflight?.finished_at).toBeDefined();
    expect((done.machine.preflight?.finished_at ?? "") > (before ?? "")).toBe(true);
  });
});
