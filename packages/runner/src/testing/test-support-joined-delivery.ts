// Server and runner together, on the local forge.

import { DatabaseSync } from "node:sqlite";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer as createSocketServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, expect } from "vitest";
import { FIXTURES, createFakeDriver, loadFixture, splitTurns, type DriverMessage, type SessionDriver } from "@brt/testkit";
import type { AutoDeliveryState, BindingCandidate, EvidencePack, MachineToken, Run } from "@brt/protocol";
import { createServer } from "../../../server/src/http/server.ts";
import { api, login } from "../../../server/src/testing/test-support.ts";
import { LocalForge, sshScript } from "./local-forge-test-support.ts";
import { createRunner } from "../runs/runner.ts";
import type { ResolvedSandbox } from "../sandbox/sandbox.ts";
import { disk } from "./test-support-disk.ts";
import { gitT, makeRepo, waitFor } from "./test-support.ts";
import { removeTree } from "../workspace/workspace.ts";

export const REPOS = ["api", "web", "docs"];
const UI_TOKEN = "ui-token-for-joined-tests";

// A recorded session whose last answer is this report.
function reporting(report: object): DriverMessage[] {
  const text = `Done.\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`\n`;
  const turn = splitTurns(loadFixture(FIXTURES.toolUse))[0] as DriverMessage[];
  const last = turn.findLast((message) => message.type === "assistant") as DriverMessage & { message: object };
  return turn.map((message) => {
    if (message === last) return { ...message, message: { ...last.message, content: [{ type: "text", text }] } };
    return message.type === "result" ? { ...message, result: text } : message;
  });
}

// The gates run with no isolation; the run only reports the sandbox that an automatic delivery asks for.
const sandbox = (home: string, stateDir: string): ResolvedSandbox => ({
  context: { home, state_dir: stateDir, env_file: null },
  gates: { bin: "/usr/bin/env", args: () => [], check: () => [] },
  sessions: false,
  gate_network: true,
  net: "proxy",
  cache: "overlay",
  notes: [],
});

// Between the runner and the server. cut(): from this moment nothing passes, as when the process of the runner ended.
async function link(port: number) {
  const open = new Set<Socket>();
  let dead = false;
  let toRunner = "";
  const proxy = createSocketServer((from) => {
    if (dead) return void from.destroy();
    const to = connect(port, "127.0.0.1");
    for (const [socket, other] of [[from, to], [to, from]] as const) {
      open.add(socket);
      if (socket === to) to.on("data", (chunk) => void (toRunner += chunk.toString()));
      socket.on("error", () => {}).on("close", () => (open.delete(socket), other.destroy()));
      socket.pipe(other);
    }
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const cut = (): void => {
    dead = true;
    for (const socket of open) socket.destroy();
  };
  return {
    to: (next: number): void => void (port = next),
    url: `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    cut,
    // What the server has sent through since the last cut() and mend(), as raw frames.
    sent: () => toRunner,
    forget: () => void (toRunner = ""),
    mend: () => void (dead = false),
    close: () => (cut(), new Promise<void>((done) => proxy.close(() => done()))),
  };
}

export const spooled = (stateDir: string): number => {
  const spool = join(stateDir, "spool");
  return readdirSync(spool).flatMap((file) => (file.endsWith(".jsonl") ? readFileSync(join(spool, file), "utf8").split("\n").filter(Boolean) : [])).length;
};

// Called inside the describe of a file. `top` is the folder of joinedSsh.
export function useJoined(top: string) {
  const cleanup: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });
  afterAll(() => removeTree(top));

  async function setUp(idleDoctor = false) {
    const logs: string[] = [];
    const root = mkdtempSync(join(top, "run-"));
    writeFileSync(join(top, "ssh"), sshScript(join(root, "forge")));
    chmodSync(join(top, "ssh"), 0o755);
    const ws = join(root, "shop");
    const stateDir = join(root, "state");
    for (const dir of [join(ws, "agent-docs"), join(ws, ".claude", "agents"), join(root, "home")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `TICKET_KEY="GH"\nREPOS=(\n${REPOS.map((repo) => `  "${repo}|${repo}|o/${repo}"\n`).join("")})\n`);
    writeFileSync(join(ws, "agent-docs", "gates.json"), JSON.stringify(Object.fromEntries(REPOS.map((repo) => [repo, { gates: [{ id: "test", cmd: "test -f README.md" }] }]))));
    writeFileSync(join(ws, ".claude", "agents", "reviewer.md"), "reviewer\n");
    writeFileSync(join(ws, "AGENTS.md"), "rules\n");
    const forge = new LocalForge(join(root, "forge"));
    const clones = REPOS.map((repo) => {
      const made = makeRepo(ws, { "README.md": `${repo}\n` }, repo);
      forge.add(`o/${repo}`, made, (clone, url) => void gitT(clone, "remote", "set-url", "origin", url));
      return made;
    });

    const db = join(root, "server.sqlite");
    const newServer = (dbPath: string) => createServer({ auth: { mode: "on", uiToken: UI_TOKEN }, dbPath, autoDeliveryOn: true, mergeGapMs: 0, mergeCheckMs: 50 });
    let server = await newServer(db);
    cleanup.push(() => server.close());
    let cookie = await login(server.url, UI_TOKEN);
    const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const res = await api<T>(server.url, method, path, body, cookie);
      if (res.status >= 300) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const { token } = await call<MachineToken>("POST", "/api/machines", { id: "m1", labels: [] });

    // A session that may write implements, one turn per message of a person; every other one is a review.
    const fixes = Array.from({ length: 4 }, () => reporting({ summary: "Fixed the thing.", commit_subject: "fix the thing", open_decisions: [] })).flat();
    const perSession: DriverMessage[][] = [];
    const recorded = createFakeDriver({ messages: reporting({ summary: "Looks right.", findings: [] }), perSession, distinctSessionIds: true });
    let changes = 0;
    let free: DriverMessage[] | undefined;
    // The next review reports no cost, and a blocker when `blocker` says so.
    const nextReviewFree = (blocker = false): void => {
      const findings = blocker ? [{ severity: "blocker", title: "flag is ignored", detail: "it is never read", file: "README.md", line: 1 }] : [];
      free = reporting({ summary: "Looked.", findings }).map((message) => (message.type === "result" ? { ...message, total_cost_usd: 0, modelUsage: {} } : message));
    };
    let turns = Promise.resolve();
    // Every turn of a session stays open from now on until the returned function is called.
    const holdTurns = (): (() => void) => {
      let release = () => {};
      turns = new Promise((done) => (release = done));
      return release;
    };
    async function* held(messages: AsyncIterable<DriverMessage>): AsyncGenerator<DriverMessage> {
      for await (const message of messages) {
        if (message.type === "result") await turns;
        yield message;
      }
    }
    const driver: SessionDriver = {
      start: (options) => {
        if (options.workspace === undefined) {
          if (free !== undefined) perSession[recorded.started.length] = free;
          free = undefined;
          const reading = recorded.start(options);
          return { messages: held(reading.messages), send: (text, uuid) => reading.send(text, uuid), interrupt: () => reading.interrupt(), stop: () => reading.stop() };
        }
        // A run in one repo works in the clone itself.
        const inWorkspace = REPOS.map((repo) => join(options.cwd, repo)).filter((clone) => existsSync(clone));
        const write = (text: string): void => {
          for (const clone of inWorkspace.length > 0 ? inWorkspace : [options.cwd]) writeFileSync(join(clone, "fix.txt"), text);
        };
        write(changes++ === 0 ? "fixed\n" : `fixed ${changes}\n`);
        perSession[recorded.started.length] = fixes;
        const session = recorded.start(options);
        const send: typeof session.send = (text, uuid) => {
          write(`fixed ${++changes}\n`);
          session.send(text, uuid);
        };
        return { messages: held(session.messages), send, interrupt: () => session.interrupt(), stop: () => session.stop() };
      },
    };
    const wire = await link(Number(new URL(server.url).port));
    cleanup.push(() => wire.close());
    const newRunner = () => createRunner({
      config: { server_url: wire.url, token, machine_id: "m1", hostname: "worker-1", labels: [], state_dir: stateDir, capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000, ...(idleDoctor ? { idle_doctor: true } : {}) },
      doctor_check_ms: 20,
      repos: new Map(REPOS.map((repo, i) => [repo, (clones[i] as { source: string }).source])),
      kit_root: ws,
      gh: forge.gh,
      sandbox: sandbox(join(root, "home"), stateDir),
      driver,
      hub: { heartbeatMs: 1_000, backoffMinMs: 20, backoffMaxMs: 40 },
      log: (_level, message) => void logs.push(message),
    });
    let runner = newRunner();
    cleanup.push(() => runner.stop());
    runner.start();
    await waitFor(() => server.orchestrator.listMachines().some((machine) => machine.online), 10_000);

    for (const path of [...REPOS.map((repo) => `/api/auto-delivery/repos/${repo}`), "/api/auto-delivery/workspaces/shop"]) {
      const { bind } = await call<BindingCandidate>("GET", `${path}/binding`);
      await call<AutoDeliveryState>("PUT", `${path}/enabled`, { enabled: true, confirm: path.split("/").at(-1), name: "Ada", if_changed_at: null, bind });
    }
    // The process of the runner ends right after its nth write in this state of the run, and the next one starts from the
    // disk and the forge of that moment. false: the run left the state before, or `over`, for work that keeps the state.
    const endsAfterWrite = async (id: string, state: Run["state"], n: number, act: () => Promise<unknown> = async () => {}, over?: () => boolean): Promise<boolean> => {
      const now = () => server.orchestrator.store.getRun(id)?.state;
      const snap = `${root}-snap`;
      let left = n;
      let ended = false;
      let entered = false;
      disk.written = (path) => {
        if (ended || !path.startsWith(`${stateDir}/`) || now() !== state || --left > 0) return;
        ended = true;
        wire.cut();
        cpSync(root, snap, { recursive: true, verbatimSymlinks: true });
        // The old runner can outlive stop(): from here on it reaches no forge. The snapshot has the working gh.
        writeFileSync(forge.gh, "#!/bin/sh\nexit 1\n");
      };
      try {
        await act();
        await waitFor(() => {
          entered ||= now() === state;
          return ended || (over?.() ?? (entered && now() !== state));
        }, 60_000);
      } finally {
        disk.written = undefined;
      }
      if (!ended) return false;
      await fromSnap(snap);
      return true;
    };
    const fromSnap = async (snap: string): Promise<void> => {
      await runner.stop();
      removeTree(root);
      cpSync(snap, root, { recursive: true, verbatimSymlinks: true });
      removeTree(snap);
      wire.mend();
      runner = newRunner();
      runner.start();
    };
    // The same while a push to this repo is at its end: the branch is on the forge, and the runner does not know it yet.
    const endsInPush = async (repo: number): Promise<void> => {
      const hook = join((clones[repo] as { origin: string }).origin, "hooks", "post-receive");
      const [at, go] = [join(root, "at"), join(root, "go")];
      writeFileSync(hook, `#!/bin/sh\ntouch '${at}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\n`, { mode: 0o755 });
      await waitFor(() => existsSync(at), 60_000);
      wire.cut();
      cpSync(root, `${root}-snap`, { recursive: true, verbatimSymlinks: true });
      writeFileSync(go, "");
      await fromSnap(`${root}-snap`);
      rmSync(hook);
    };
    const backup = (): string => {
      const copy = join(root, "backup.sqlite");
      const from = new DatabaseSync(db);
      from.exec(`VACUUM INTO '${copy}'`);
      from.close();
      return copy;
    };
    // The server starts again with the copy, and so does the runner, with the state that it has now.
    const restore = async (copy: string, beforeRunner = () => {}): Promise<void> => {
      // Nothing is on its way any more, so only the answer to a command can tell the restored server what was done.
      await waitFor(() => spooled(stateDir) === 0, 10_000);
      wire.cut();
      await runner.stop();
      await server.close();
      joined.server = server = await newServer(copy);
      cookie = await login(server.url, UI_TOKEN);
      beforeRunner();
      wire.to(Number(new URL(server.url).port));
      wire.mend();
      runner = newRunner();
      runner.start();
      await waitFor(() => server.orchestrator.listMachines().some((machine) => machine.online), 10_000);
    };
    // Only the server: the runner and its sessions go on, and it connects again.
    const restartServer = async (between: (db: string) => void = () => {}): Promise<void> => {
      wire.cut();
      await server.close();
      between(db);
      joined.server = server = await newServer(db);
      cookie = await login(server.url, UI_TOKEN);
      wire.to(Number(new URL(server.url).port));
      wire.forget();
      wire.mend();
      await waitFor(() => server.orchestrator.listMachines().some((machine) => machine.online), 10_000);
    };
    const restartRunner = async (between = () => {}): Promise<void> => {
      await runner.stop();
      between();
      runner = newRunner();
      runner.start();
    };
    const joined = { server, call, forge, clones, logs, ws, stateDir, wire, endsAfterWrite, endsInPush, backup, restore, restartServer, restartRunner, holdTurns, nextReviewFree };
    return joined;
  }
  return { setUp, cleanup };
}

export type SetUp = ReturnType<typeof useJoined>["setUp"];
export type Joined = Awaited<ReturnType<SetUp>>;

export const start = async ({ call }: Joined, target: object): Promise<string> =>
  (await call<Run>("POST", "/api/runs", { kind: "ticket", repo: "api", ticket_number: 12, limits: {}, ...target })).id;
export const events = ({ server }: Joined, id: string) => server.orchestrator.store.eventsAfter(id, 0).map((row) => row.envelope.event);
export async function settled(joined: Joined, id: string): Promise<Run> {
  const run = () => joined.server.orchestrator.store.getRun(id) as Run;
  await waitFor(() => ["delivered", "needs_attention", "to_evaluate", "failed"].includes(run().state), 60_000);
  return run();
}
export async function delivered(joined: Joined, target: object): Promise<Run> {
  const id = await start(joined, target);
  const run = await settled(joined, id);
  expect(run.state, JSON.stringify(events(joined, id).slice(-6))).toBe("delivered");
  return run;
}

export function expectMerged({ forge, clones }: Joined, repos: string[]): void {
  expect(forge.merges()).toEqual(repos.map((repo) => `o/${repo}`));
  for (const [i, { origin, base_sha }] of clones.entries()) {
    const [merge, ...parents] = gitT(origin, "rev-list", "--parents", "-n", "1", "main").split(" ");
    if (!repos.includes(REPOS[i] as string)) {
      expect([merge, ...parents]).toEqual([base_sha]);
      continue;
    }
    expect(parents).toEqual([base_sha, gitT(origin, "rev-parse", "feature/GH-12")]);
    expect(gitT(origin, "show", `${merge}:fix.txt`)).toBe("fixed");
  }
}

// A run that failed to deliver, delivered on a later approval, and then had its server restored from a backup.
export function restored(setUp: SetUp) {
  // As many tries fail after the copy as the case says, and the next one delivers.
  const story = async (target: { workspace?: "shop" }, tries: number, during = false) => {
    const joined = await setUp();
    const { forge, call, clones } = joined;
    const last = target.workspace === undefined ? "o/api" : "o/web";
    const repos = target.workspace === undefined ? ["api"] : REPOS;
    const run = () => joined.server.orchestrator.store.getRun(id) as Run;
    const approve = async (): Promise<Run> => {
      const pack = await call<{ tree?: string; trees?: { repo: string; tree: string }[] }>("GET", `/api/runs/${id}/evidence`);
      const seen = events(joined, id).length;
      await call("POST", `/api/runs/${id}/evaluate`, { decision: "approve", override: false, ...(target.workspace === undefined ? { tree: pack.tree } : { trees: pack.trees }) });
      await waitFor(() => events(joined, id).slice(seen).some((e) => e.type === "stage.ended" && e.stage === "deliver") || run().state === "delivered", 60_000);
      return run();
    };
    const work = async (): Promise<Run> => {
      const seen = events(joined, id).length;
      const news = (type: string) => events(joined, id).slice(seen).some((e) => e.type === type);
      await call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
      await waitFor(() => news("delivery.decided") || (news("stage.ended") && run().state === "needs_attention"), 60_000);
      return settled(joined, id);
    };
    const onForge = () => repos.map((repo) => gitT((clones[REPOS.indexOf(repo)] as { origin: string }).origin, "rev-parse", "feature/GH-12^{tree}"));
    const approved = async (): Promise<string[]> => {
      const pack = await call<{ tree?: string; trees?: { tree: string }[] }>("GET", `/api/runs/${id}/evidence`);
      return target.workspace === undefined ? [pack.tree as string] : (pack.trees ?? []).map(({ tree }) => tree);
    };
    const commands = () => events(joined, id).flatMap((e) => (e.type === "delivery.finished" && e.repo === undefined ? [e.command_id] : [])).map((name) => Number(name?.split(":").at(-1)));
    forge.fail("create_before", last);
    if (during) forge.hold("pr create");
    const id = await start(joined, target);
    let copy = "";
    if (during) {
      await waitFor(() => forge.held(), 60_000);
      copy = joined.backup();
      forge.release();
    }
    expect((await settled(joined, id)).state).toBe("needs_attention");
    if (!during) copy = joined.backup();
    for (let n = 0; n < tries; n++) expect((await approve()).state).toBe("needs_attention");
    forge.fail("create_before", last, false);
    expect((await approve()).state).toBe("delivered");
    expect(onForge()).toEqual(await approved());
    const before = { trees: onForge(), writes: forge.writes(), calls: forge.calls() };
    await joined.restore(copy);
    return { joined, run, id, approve, work, approved, onForge, commands, before, repos };
  };
  const TARGETS = [[{}], [{ workspace: "shop" }]] as const;
  const now = ({ onForge, joined }: Awaited<ReturnType<typeof story>>) => ({ trees: onForge(), writes: joined.forge.writes(), calls: joined.forge.calls() });
  return { story, TARGETS, now };
}

// The runner ends right after one of its writes for a push that a person asked for before the approval.
const results = (joined: Joined, id: string) => events(joined, id).filter((e) => e.type === "branch.pushed");
const run = (joined: Joined, id: string) => joined.server.orchestrator.store.getRun(id) as Run;
const pack = (joined: Joined, id: string) => joined.call<EvidencePack>("GET", `/api/runs/${id}/evidence`);

// second: the push of a newer version, on top of an earlier push. Ends the runner after write 1, 1 + step, and so on,
// until the push has no more writes; returns a number at least as high as the last one tried.
export async function everyPushWrite({ setUp, cleanup }: ReturnType<typeof useJoined>, target: { workspace?: "shop" }, second: boolean, step: number): Promise<number> {
  for (let n = 1; ; n += step) {
    const joined = await setUp();
    await joined.call("POST", "/api/auto-delivery/stop", {});
    const id = await start(joined, target);
    await settled(joined, id);
    const asking = async () => {
      const { latest, tree, trees } = await pack(joined, id);
      const body = { round: latest?.round, ...(target.workspace === undefined ? { tree } : { trees }) };
      return () => joined.call("POST", `/api/runs/${id}/push-branch`, body);
    };
    if (second) {
      await (await asking())();
      await waitFor(() => results(joined, id).length === 1, 60_000);
      const before = events(joined, id).length;
      await joined.call("POST", `/api/runs/${id}/evaluate`, { decision: "request_changes", override: false, text: "Rename it." });
      await waitFor(() => events(joined, id).slice(before).some((e) => e.type === "review.parsed") && run(joined, id).state === "to_evaluate", 60_000);
    }
    const done = results(joined, id).length + 1;
    const post = await asking();
    // A late write of the work before can end the runner before the server has the request: then it is asked again.
    const early = (err: unknown): void => {
      if (!String(err).includes("is offline")) throw err;
    };
    if (!(await joined.endsAfterWrite(id, "to_evaluate", n, () => post().catch(early), () => results(joined, id).length >= done))) return n - 1;
    try {
      await waitFor(() => joined.server.orchestrator.listMachines().some((machine) => machine.online), 10_000);
      if (events(joined, id).filter((e) => e.type === "branch.push_requested").length < done) await post();
      await waitFor(() => results(joined, id).length >= done, 60_000);
      expect(results(joined, id)).toHaveLength(done);
      expect(results(joined, id).at(-1)).toMatchObject({ ok: true });
      const names = target.workspace === undefined ? ["api"] : REPOS;
      const { tree, trees } = await pack(joined, id);
      const judged = target.workspace === undefined ? [tree] : trees?.map((t) => t.tree);
      const clones = names.map((repo) => joined.clones[REPOS.indexOf(repo)] as (typeof joined.clones)[number]);
      expect(clones.map(({ origin }) => gitT(origin, "rev-parse", "feature/GH-12^{tree}"))).toEqual(judged);
      expect(names.map((repo) => joined.forge.prs(`o/${repo}`).length)).toEqual(names.map(() => 0));
      await joined.call("POST", `/api/runs/${id}/evaluate`, { decision: "approve", override: false, ...(target.workspace === undefined ? { tree } : { trees }) });
      await waitFor(() => run(joined, id).state === "delivered", 60_000);
      expect(clones.map(({ origin, base_sha }) => Number(gitT(origin, "rev-list", "--count", `${base_sha}..feature/GH-12`)))).toEqual(names.map(() => (second ? 2 : 1)));
      expect(names.map((repo) => joined.forge.prs(`o/${repo}`).length)).toEqual(names.map(() => 1));
    } catch (err) {
      throw new Error(`write ${n}: ${run(joined, id).state}: ${String(err)}`, { cause: err });
    }
    for (const stop of cleanup.splice(0).reverse()) await stop();
  }
}
