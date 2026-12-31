// The server and the real runner: from the timer through `gh` to a queued run.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFakeDriver } from "@brt/testkit";
import { createRunner, type Runner } from "../../../runner/src/runs/runner.ts";
import { makeRepo } from "../../../runner/src/testing/test-support.ts";
import { removeTree } from "../../../runner/src/workspace/workspace.ts";
import { RUNNER_TOKEN, history, makeSchedule, tickets, world } from "../testing/test-support-schedules.ts";

let runner: Runner | undefined;
let root: string | undefined;
afterEach(async () => {
  await runner?.stop();
  if (root !== undefined) removeTree(root);
});

it("starts the tickets that the runner lists, and no pull request", async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "brt-joined-schedule-")));
  const gh = join(root, "gh");
  const rows = [
    { number: 4, url: "https://github.com/acme/web-shop/issues/4", pull: false },
    { number: 5, url: "https://github.com/acme/web-shop/pull/5", pull: true },
  ];
  writeFileSync(join(root, "page.json"), JSON.stringify(rows));
  writeFileSync(gh, `#!/usr/bin/env bash\ncase "$*" in *issues?*) cat "$(dirname "$0")/page.json" ;; *) echo "not in this test" >&2; exit 1 ;; esac\n`);
  chmodSync(gh, 0o755);
  const repo = makeRepo(root, { "README.md": "hi\n" });
  const ws = join(root, "ws");
  mkdirSync(join(ws, "agent-docs"), { recursive: true });
  writeFileSync(join(ws, "agent-docs", "workflow.env"), 'DEFAULT_BRANCH="main"\nTICKET_KEY="GH"\nREPOS=(\n  "billing|billing|acme/web-shop"\n)\n');

  // The fake runner of the world has other repos: only the real one has `billing`.
  const w = await world();
  runner = createRunner({
    config: { server_url: w.url.replace(/^http/, "ws"), token: RUNNER_TOKEN, machine_id: "m2", hostname: "h2", labels: [], state_dir: join(root, "state"), capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
    repos: new Map([["billing", repo.source]]),
    workspace_root: ws,
    gh,
    driver: createFakeDriver({ messages: [] }),
    hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
    log: () => {},
  });
  runner.start();
  await expect.poll(() => w.server.orchestrator.listMachines().some((m) => m.id === "m2" && m.online)).toBe(true);
  const { id, unavailable } = await makeSchedule(w, { repo: "billing" });
  expect(unavailable).toBeUndefined();

  w.clock.now = Date.parse("2026-03-10T02:00:05Z");
  w.server.schedules.tick();
  await w.server.schedules.settled();
  expect(await history(w, id)).toMatchObject([{ outcome: "started", runs: [{ ticket: 4 }] }]);
  expect(tickets(w)).toEqual([4]);
});
