import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURES, createFakeDriver, loadFixture } from "@brt/testkit";
import { networkOfGate, sandboxMissing } from "../testing/sandbox-test-support.ts";
import { DEFAULT_HOME_RO, createGateSandbox } from "../sandbox/sandbox.ts";
import { SESSION_HOME_NOTE } from "./runner.ts";
import { NOT_ON_BASE } from "../sandbox/sandbox-hints.ts";
import { must, waitFor } from "../testing/test-support.ts";
import { clonePath, fakeBox, hub, logs, makeRunner, ofType, restartRunner, root, sandboxHome, stateDir, stopRunner, ticketStart, useTicketFixture, writeGates } from "../testing/ticket-test-support.ts";

describe("ticket runs", () => {
  useTicketFixture();

  const countInterfaces = `echo interfaces $(${networkOfGate()})`;
  const openedNotes = (runId: string) => logs(runId).filter((message) => message.includes("gate sandbox"));

  it("with the sandbox: the settings of the repo in gates.json open its folders for setup and gates, and the run says so", async ({ skip }) => {
    const context = sandboxHome();
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
    const missing = await sandboxMissing(gates, stateDir);
    if (missing) skip(missing);
    const look = `cat ${context.home}/tools/sdk/version; touch ${context.home}/.gradle/caches/lock && echo written; ${countInterfaces}`;
    const opened = { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"] };
    writeGates({ solar: { setup: [{ cmd: look }], gates: [{ id: "look", cmd: look }], sandbox: opened } });
    makeRunner(undefined, { context, gates, sessions: false, gate_network: true, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "setup.finished")[0]?.output_tail).toBe("sdk-7\nwritten\ninterfaces host\n");
    expect(ofType("r1", "workspace.prepared")[0]?.sandbox_opened).toEqual({ ...opened, network_off: false });
    expect(openedNotes("r1")).toEqual(['gates.json changes the gate sandbox for repo "solar": read-only ~/tools/sdk; writable ~/.gradle/caches']);
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(ofType("r1", "gate.finished")[0]).toMatchObject({ status: "passed", output_tail: "sdk-7\nwritten\ninterfaces host\n" });
    expect(openedNotes("r1")).toHaveLength(1);
  });

  it("with the session sandbox: the home folders of the repo in gates.json are readable for the implement session, after the same check", async () => {
    const context = sandboxHome();
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
    writeGates({ solar: { gates: [{ id: "look", cmd: "true" }], sandbox: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"] } } });
    const fake = createFakeDriver({ messages: loadFixture(FIXTURES.toolUse), distinctSessionIds: true });
    makeRunner(fake, { context, gates, sessions: true, gate_network: true, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect((await hub.command("c2", { type: "session.start", run_id: "r1", stage: "implement", prompt: "Fix.", read_only: false, limits: {} })).ok).toBe(true);
    await waitFor(() => fake.started.length === 1);
    expect(fake.started[0]?.home_read).toEqual(["tools/sdk", ".gradle/caches"]);
    // No cache of its own, so the session is not told that it has one.
    expect(fake.started[0]?.prompt).not.toContain(SESSION_HOME_NOTE);
    expect(gates.homeReads?.({ home_ro: [".ssh", "tools/sdk"], home_rw: [".config/x"] })).toEqual(["tools/sdk"]);
  });

  it("with both sandboxes: the implement session gets a copy of what the setup downloaded, and no gate reads that copy", async ({ skip }) => {
    const context = sandboxHome();
    const gates = createGateSandbox({ mode: "auto", home_rw: [".cache"], home_ro: DEFAULT_HOME_RO, gate_network: true, cache: "run" }, context);
    const missing = await sandboxMissing(gates, stateDir);
    if (missing) skip(missing);
    const look = 'cat "$HOME/.cache/crates/lib"; ls -A "$BRT_OUT/../../.session-home" 2>/dev/null; echo end';
    writeGates({ solar: { setup: [{ cmd: 'mkdir -p "$HOME/.cache/crates" && echo setup > "$HOME/.cache/crates/lib"' }], gates: [{ id: "look", cmd: look }] } });
    const fake = createFakeDriver({ messages: loadFixture(FIXTURES.toolUse), distinctSessionIds: true });
    makeRunner(fake, { context, gates, sessions: true, gate_network: true, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect((await hub.command("c2", { type: "session.start", run_id: "r1", stage: "implement", prompt: "Fix.", read_only: false, limits: {} })).ok).toBe(true);
    expect(fake.started[0]?.prompt).toContain(SESSION_HOME_NOTE);
    const lib = join(must(fake.started[0]?.shell_home).dir, ".cache", "crates", "lib");
    expect(readFileSync(lib, "utf8")).toBe("setup\n");
    writeFileSync(lib, "poisoned\n");
    await hub.command("c3", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(must(ofType("r1", "gate.finished")[0]).output_tail).toBe("setup\nend\n");
    expect(existsSync(join(context.home, ".cache", "crates"))).toBe(false);
  });

  it("with the sandbox: a repo can turn the network off for its gates on a worker that gives it; setup keeps it", async ({ skip }) => {
    const context = sandboxHome();
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
    const missing = await sandboxMissing(gates, stateDir);
    if (missing) skip(missing);
    writeGates({ solar: { setup: [{ cmd: countInterfaces }], gates: [{ id: "net", cmd: countInterfaces }], sandbox: { network: false } } });
    makeRunner(undefined, { context, gates, sessions: false, gate_network: true, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "setup.finished")[0]?.output_tail).toBe("interfaces host\n");
    expect(ofType("r1", "workspace.prepared")[0]?.sandbox_opened).toEqual({ home_ro: [], home_rw: [], network_off: true });
    expect(openedNotes("r1")).toEqual(['gates.json changes the gate sandbox for repo "solar": no network for gates']);
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(must(ofType("r1", "gate.finished")[0]).output_tail).toBe("interfaces 1\n");
  });

  it("with the sandbox: a repo cannot give its gates the network on a worker that turns it off", async ({ skip }) => {
    const context = sandboxHome();
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: false }, context);
    const missing = await sandboxMissing(gates, stateDir);
    if (missing) skip(missing);
    writeGates({ solar: { gates: [{ id: "net", cmd: countInterfaces }], sandbox: { network: true } } });
    makeRunner(undefined, { context, gates, sessions: false, gate_network: false, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "workspace.prepared")[0]).not.toHaveProperty("sandbox_opened");
    expect(openedNotes("r1")).toEqual([]);
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(must(ofType("r1", "gate.finished")[0]).output_tail).toBe("interfaces 1\n");
  });

  it("with the sandbox: a later round keeps hint settings only for what round 0 named, and a gate that breaks the probe is still stored", async ({ skip }) => {
    const context = sandboxHome();
    mkdirSync(join(context.home, "tools", "data"), { recursive: true });
    writeFileSync(join(context.home, "tools", "data", "in.csv"), "x\n");
    const gates = createGateSandbox({ mode: "auto", home_rw: [".cache"], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
    const missing = await sandboxMissing(gates, stateDir);
    if (missing) skip(missing);
    mkdirSync(join(context.home, ".cache"), { recursive: true });
    const clone = clonePath("r1");
    const lock = `mkdir -p ${context.home}/.cache/d && chmod 000 ${context.home}/.cache/d; rmdir ${clone}/sub; echo "ENOENT: no such file or directory, open '${context.home}/.cache/d/x'"; exit 1`;
    writeGates({
      solar: {
        gates: [
          { id: "read", cmd: `cat ${context.home}/tools/sdk/version; test ! -f forge.sh || bash forge.sh; exit 1` },
          { id: "lock", cmd: lock, cwd: "sub" },
        ],
      },
    });
    makeRunner(undefined, { context, gates, sessions: false, gate_network: true, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    mkdirSync(join(clone, "sub"));
    try {
      await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
      await waitFor(() => ofType("r1", "gates.finished").length === 1);
    } finally {
      if (existsSync(join(context.home, ".cache", "d"))) chmodSync(join(context.home, ".cache", "d"), 0o755);
    }
    const [read0, lock0] = ofType("r1", "gate.finished");
    expect(lock0).toMatchObject({ gate_id: "lock", round: 0, status: "failed", exit_code: 1 });
    const sdk = { kind: "hidden", certainty: "checked", target: "~/tools/sdk/version", settings: [{ where: "gates.json", name: "sandbox.home_ro", value: "tools/sdk" }] };
    expect(read0?.sandbox_hints).toEqual([sdk]);
    writeFileSync(join(clone, "forge.sh"), `echo "ENOENT: no such file or directory, open '${context.home}/tools/data/in.csv'"\n`);
    await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
    await waitFor(() => ofType("r1", "gates.finished").length === 2);
    const read1 = ofType("r1", "gate.finished").find((g) => g.round === 1 && g.gate_id === "read");
    expect(read1?.sandbox_hints).toEqual([sdk, { kind: "hidden", certainty: "checked", target: "~/tools/data/in.csv", settings: [], no_setting: NOT_ON_BASE }]);
  });

  it("with the sandbox: a folder that becomes a link after the start is not opened, and the log names it", async ({ skip }) => {
    const context = sandboxHome();
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: true }, context);
    const missing = await sandboxMissing(gates, stateDir);
    if (missing) skip(missing);
    writeGates({ solar: { gates: [{ id: "look", cmd: `cat ${context.home}/tools/sdk/version 2>&1 | grep -c 'No such file'; ls -A ${context.home} | tr '\\n' ' '` }], sandbox: { home_ro: ["tools/sdk"] } } });
    makeRunner(undefined, { context, gates, sessions: false, gate_network: true, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(openedNotes("r1")).toHaveLength(1);
    rmSync(join(context.home, "tools"), { recursive: true });
    symlinkSync(join(context.home, ".ssh"), join(context.home, "tools"));
    mkdirSync(join(context.home, ".ssh", "sdk"));
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(must(ofType("r1", "gate.finished")[0]).output_tail).toBe("1\n");
    expect(openedNotes("r1")[1]).toBe('the gate sandbox does not open a folder of gates.json for the gates of round 0: sandbox.home_ro: "tools/sdk" is a link or lies behind one');
  });

  it("says in the log before the setup which folder of gates.json the sandbox no longer opens", async () => {
    // A stand-in for bwrap that confines nothing; its check passes at the start of the run and refuses afterwards.
    let checks = 0;
    const gates = { bin: "env", args: () => [], check: () => ((checks += 1) === 1 ? [] : ['sandbox.home_rw: "caches" is or holds a git checkout (~/caches/x/.git), so it cannot be writable']) };
    writeGates({ solar: { setup: [{ cmd: "echo setup-ran" }], gates: [{ id: "ok", cmd: "true" }], sandbox: { home_rw: ["caches"] } } });
    makeRunner(undefined, { context: { home: join(root, "home"), state_dir: stateDir, env_file: null }, gates, sessions: false, gate_network: true, notes: [] });
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "setup.finished")[0]).toMatchObject({ ok: true, output_tail: "setup-ran\n" });
    expect(openedNotes("r1")).toEqual([
      'gates.json changes the gate sandbox for repo "solar": writable ~/caches',
      'the gate sandbox does not open a folder of gates.json for the setup: sandbox.home_rw: "caches" is or holds a git checkout (~/caches/x/.git), so it cannot be writable',
    ]);
  });

  it("without the sandbox: the sandbox settings of a repo change nothing and nothing says that they do", async () => {
    writeGates({ solar: { setup: [{ cmd: "true" }], gates: [{ id: "ok", cmd: "true" }], sandbox: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network: false } } });
    makeRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(ofType("r1", "workspace.prepared")[0]).not.toHaveProperty("sandbox_opened");
    expect(roundReport("r1", 0)).toEqual({ sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false });
    expect(openedNotes("r1")).toEqual([]);
  });
  const roundReport = (runId: string, round: number) => {
    const finished = ofType(runId, "gates.finished").find((e) => e.round === round);
    return { sandbox_opened: finished?.sandbox_opened, gate_sandbox: finished?.gate_sandbox };
  };

  it("reports on each gate round what the sandbox really bound, also after a restart that turned the sandbox on", async () => {
    const context = sandboxHome();
    // A folder the worker opens by default is bound too, but it is not a change of the repo.
    mkdirSync(join(context.home, must(DEFAULT_HOME_RO[0])));
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }], sandbox: { home_ro: ["tools/sdk", "not-there"], home_rw: [".gradle/caches"], network: false } } });
    const first = makeRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "workspace.prepared")[0]).not.toHaveProperty("sandbox_opened");
    await stopRunner(first.runner);

    await restartRunner(undefined, fakeBox(context));
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(roundReport("r1", 0)).toEqual({ sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: true }, gate_sandbox: true });
  });

  it("says that a gate round ran without the gate sandbox after a restart that turned the sandbox off", async () => {
    const context = sandboxHome();
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }], sandbox: { home_ro: ["tools/sdk"] } } });
    const first = makeRunner(undefined, fakeBox(context));
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "workspace.prepared")[0]?.sandbox_opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [], network_off: false });
    await stopRunner(first.runner);

    await restartRunner();
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(roundReport("r1", 0)).toEqual({ sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: false });
  });

  it("leaves out of the round's report a folder that the sandbox refuses after the start", async () => {
    const context = sandboxHome();
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }], sandbox: { home_ro: ["tools/sdk"], home_rw: [".gradle/caches"] } } });
    makeRunner(undefined, fakeBox(context));
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    mkdirSync(join(context.home, ".gradle", "caches", "x", ".git"), { recursive: true });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(roundReport("r1", 0)).toEqual({ sandbox_opened: { home_ro: ["tools/sdk"], home_rw: [], network_off: false }, gate_sandbox: true });
  });

  it("joins over the gates of a round what the sandbox bound for each of them", async () => {
    const context = sandboxHome();
    writeGates({ solar: { gates: [{ id: "make", cmd: `mkdir -p ${context.home}/tools/late` }, { id: "ok", cmd: "true" }], sandbox: { home_ro: ["tools/sdk", "tools/late"] } } });
    makeRunner(undefined, fakeBox(context));
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(roundReport("r1", 0).sandbox_opened).toEqual({ home_ro: ["tools/sdk", "tools/late"], home_rw: [], network_off: false });
  });

  it("does not report as a change of the repo a folder that the worker opens anyway", async () => {
    const context = sandboxHome();
    for (const dir of [".cache/tool", ".nvm/versions"]) mkdirSync(join(context.home, dir), { recursive: true });
    // A read-only entry over a writable folder of the worker (.npm) is refused at the start, so it never gets here.
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }], sandbox: { home_ro: [".nvm", ".nvm/versions", "tools/sdk"], home_rw: [".cache/tool", ".gradle/caches"] } } });
    makeRunner(undefined, fakeBox(context, true, [".npm", ".cache"], "shared"));
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(roundReport("r1", 0).sandbox_opened).toEqual({ home_ro: ["tools/sdk"], home_rw: [".gradle/caches"], network_off: false });
  });

  it("reports a writable folder of the repo inside a worker cache when each run has its own copy of that cache", async () => {
    const context = sandboxHome();
    mkdirSync(join(context.home, ".cache", "tool"), { recursive: true });
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }], sandbox: { home_rw: [".cache/tool"] } } });
    makeRunner(undefined, fakeBox(context, true, [".npm", ".cache"]));
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    // The worker's .cache is private to the run; the repo's folder in it is shared, so it is a change.
    expect(roundReport("r1", 0).sandbox_opened).toEqual({ home_ro: [], home_rw: [".cache/tool"], network_off: false });
  });

  it("does not report the network as turned off by the repo on a worker that gives the gates no network", async () => {
    const context = sandboxHome();
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }], sandbox: { network: false } } });
    makeRunner(undefined, fakeBox(context, false));
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: true });
    expect(ofType("r1", "workspace.prepared")[0]).not.toHaveProperty("sandbox_opened");
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    expect(roundReport("r1", 0)).toEqual({ sandbox_opened: { home_ro: [], home_rw: [], network_off: false }, gate_sandbox: true });
  });

  it("with the sandbox: a run is refused when gates.json asks to open a credential folder, before anything is cloned", async () => {
    const context = { home: realpathSync(mkdtempSync(join(root, "home-"))), state_dir: stateDir, env_file: null };
    const gates = createGateSandbox({ mode: "auto", home_rw: [], home_ro: DEFAULT_HOME_RO, gate_network: false }, context);
    writeGates({ solar: { gates: [{ id: "look", cmd: "true" }], sandbox: { home_ro: [".ssh"], home_rw: ["bin"] } } });
    makeRunner(undefined, { context, gates, sessions: false, gate_network: false, notes: [] });
    const result = await hub.command("c1", ticketStart("r1"));
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toMatch(/sandbox settings of repo "solar" in .*gates\.json are refused: sandbox\.home_ro: "\.ssh" holds credentials.*; sandbox\.home_rw: "bin" holds programs/);
    expect(existsSync(clonePath("r1"))).toBe(false);
    expect(ofType("r1", "ticket.fetched")).toEqual([]);
  });
});
