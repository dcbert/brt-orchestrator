import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { GATE_TEMPLATES, RepoGatesEntry, type RepoGatesInput, newRepoAliasProblem, newRepoCommand, newRepoProjectProblem, preflightStatus, allowInsecureWs, insecureWsNote, brtCommand, inCompose, newRepoReposLine, SAMPLE_REPO } from "@brt/protocol";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentCheck } from "./agents/agent-check.ts";
import { createAgentLauncher } from "./agents/agent-sandbox.ts";
import { loadConfig, loadEnvFile, serverDatabase } from "./config.ts";
import { doctorRunId, formatDoctorReport, removeDoctorRun, runDoctor } from "./setup/doctor.ts";
import { initGates, planGates } from "./setup/gate-templates.ts";
import { chooseGates, isYes, proposalText, proposeGates, tryQuestion, type GatesProposal } from "./setup/propose-gates.ts";
import { terminalText } from "./setup/terminal-text.ts";
import { missingTools, toolsHelp } from "./setup/worker-tools.ts";
import { SocketPathTooLong, describeGateAllow, gateProxyLimit, gateProxySocketPath, startGateProxy, upstreamProxyNote } from "./sandbox/gate-net.ts";
import { parseSetupEnvNames, setupEnvOnlyInFile } from "./gates/gates.ts";
import { ghEnvWarnings } from "./forge/gh-env.ts";
import { gitEnvWarnings } from "./forge/git-env.ts";
import { ignoredGlabVariables } from "./forge/gitlab.ts";
import { recordDoctor, runDoctorCommand } from "./setup/idle-doctor.ts";
import { newRepo } from "./setup/new-repo.ts";
import { PREFLIGHT_TIMEOUT_MS, formatPreflight, runPreflight } from "./setup/preflight.ts";
import { makeSampleRepo } from "./setup/sample-repo.ts";
import { findWorkspaceRoot, readReposFolder, resolveRepos } from "./workspace/repos.ts";
import { createRunner } from "./runs/runner.ts";
import { databaseHiding, resolveSandbox, type ResolvedSandbox } from "./sandbox/sandbox.ts";
import { sessionLoginWarning } from "./session/sdk-driver.ts";

const OWN_GATES_GUIDE = "https://github.com/dcbert/brt-orchestrator/blob/main/docs/guides/gates-from-a-template.md#write-your-own-commands";

const USAGE = `usage: node packages/runner/src/main.ts [doctor [<repo>] | gates-init <repo> [<template> | --yes] |
                                            new-repo <alias> --project <owner/name> [--template <name>] |
                                            sample-repo [<folder>]]
  (no command)    start the runner
  doctor          run the preflight the runner runs at its start (git identity, tracker login, REPOS, fetch,
                  origin/HEAD and gates of each repo) and print it. Exit code 1 when a check failed
  doctor <repo>   run the setup and the gates of <repo> on a new clone in the gate sandbox, as a run does, and print
                  the sandbox hints; no server and no Claude Code session. Exit code 1 when setup or a required gate fails
  gates-init <repo>
                  propose gates from the files of the checkout, such as the scripts of package.json. In a terminal: try
                  them as doctor <repo> does, then ask which ones to keep. Without a terminal it only prints them
  gates-init <repo> --yes
                  the same without a question: the gates are kept only when all of them passed
  gates-init <repo> <template>
                  add the entry of <repo> to agent-docs/gates.json of the workspace from the template (refused when
                  the repo has one), then run doctor <repo>
  new-repo <alias> --project <owner/name>
                  list the starters for a new application
  new-repo <alias> --project <owner/name> --template <name>
                  make a local repo <alias> in the workspace folder from a starter, with one commit and its entry in
                  agent-docs/gates.json, and print the steps that are left. It makes no remote and pushes nothing.
                  Exit code 1 when it is refused or stops half way
  sample-repo [<folder>]
                  make the sample repo brt-sample, to try a run with a typed task, in <folder> or in the workspace
                  folder, with one commit and its entry in agent-docs/gates.json. It makes no remote and calls no forge.
                  A repo and an entry that are there stay. Exit code 1 when it is refused`;

function newRepoArgs(args: string[]): { alias: string; project: string; template?: string } | undefined {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: "string" }, template: { type: "string" } } });
    const [alias, ...more] = positionals;
    if (alias === undefined || more.length > 0 || values.project === undefined) return undefined;
    return { alias, project: values.project, ...(values.template !== undefined ? { template: values.template } : {}) };
  } catch {
    return undefined;
  }
}

const [command, ...rest] = process.argv.slice(2);
const doctorRepo = command === "doctor" && rest.length === 1 && !rest[0]?.startsWith("-") ? rest[0] : undefined;
const preflightOnly = command === "doctor" && rest.length === 0;
const gatesYes = command === "gates-init" && rest.length === 2 && rest[1] === "--yes";
const gatesArgs = gatesYes ? rest.slice(0, 1) : rest;
const gatesInit = command === "gates-init" && (gatesArgs.length === 1 || gatesArgs.length === 2) && !gatesArgs.some((arg) => arg.startsWith("-")) ? { repo: gatesArgs[0] as string, template: gatesArgs[1] } : undefined;
const newRepoAsked = command === "new-repo" ? newRepoArgs(rest) : undefined;
const sampleAsked = command === "sample-repo" && rest.length <= 1 && !rest[0]?.startsWith("-") ? { folder: rest[0] } : undefined;
if (command !== undefined && doctorRepo === undefined && !preflightOnly && gatesInit === undefined && newRepoAsked === undefined && sampleAsked === undefined) {
  console.error(USAGE);
  process.exit(2);
}

function fail(err: unknown): never {
  console.error(`[error] BRT runner cannot start: ${terminalText(err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
}

for (const warning of [...gitEnvWarnings(process.env), ...ghEnvWarnings(process.env)]) console.error(`[warn] ${warning}`);
const glabIgnored = ignoredGlabVariables(process.env);
if (glabIgnored.length > 0) {
  console.error(`[warn] BRT runner does not pass these glab variables of its environment to glab (the host ones only when it knows the host): ${glabIgnored.join(", ")}`);
}

let env: NodeJS.ProcessEnv;
let envFile: string | null;
let config;
let setupEnvNames: string[] = [];
try {
  ({ env, file: envFile } = loadEnvFile(process.env));
  const fromFile = Object.fromEntries(Object.entries(env).filter(([name]) => !(name in process.env)));
  for (const warning of [...gitEnvWarnings({}, fromFile), ...ghEnvWarnings({}, fromFile)]) console.error(`[warn] ${warning}`);
  config = loadConfig(env, { token_required: command === undefined });
  const setupEnv = parseSetupEnvNames(env.BRT_SETUP_ENV);
  setupEnvNames = setupEnv.names;
  for (const warning of setupEnv.warnings) console.error(`[warn] ${warning}`);
  const onlyInFile = setupEnvOnlyInFile(setupEnvNames, process.env, fromFile);
  if (onlyInFile.length > 0) console.error(`[warn] these BRT_SETUP_ENV names are set only in the env file; setup steps get the runner's environment, not the env file: ${onlyInFile.join(", ")}`);
} catch (err) {
  fail(err);
}
const insecureWs = insecureWsNote(config.server_url, allowInsecureWs(env.BRT_ALLOW_INSECURE_WS));
if (insecureWs !== null) console.error(`[warn] ${insecureWs}`);
const here = dirname(fileURLToPath(import.meta.url));
const lookFrom = findWorkspaceRoot(process.cwd()) ? process.cwd() : here;
const kitRoot = env.BRT_WORKSPACE_ROOT ?? findWorkspaceRoot(lookFrom);
let repos;
try {
  repos = resolveRepos(env, lookFrom);
} catch (err) {
  fail(err);
}
if (newRepoAsked !== undefined) {
  const { alias, project, template } = newRepoAsked;
  if (template === undefined) {
    const problem = newRepoAliasProblem(alias) ?? newRepoProjectProblem(project);
    if (problem !== null) {
      console.error(`[error] nothing was made: ${problem}`);
      process.exit(1);
    }
    const lines = GATE_TEMPLATES.map((t) => `  ${t.name.padEnd(14)} ${t.title}`);
    process.stdout.write(`starters for a new repo:\n${lines.join("\n")}\n\nto make ${alias}, for example: ${newRepoCommand(newRepoAsked, "node-npm", undefined, inCompose(process.env))}\n`);
    process.exit(0);
  }
  // Ctrl-C stops the git or gradle at work, and this process still says what is there.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
  const made = newRepo({ alias, project, template, workspace_root: kitRoot || null, repos, repos_from_env: Boolean(env.BRT_REPOS), env: process.env });
  if ("refused" in made) console.error(`[error] nothing was made: ${made.refused}`);
  else if ("stopped" in made) console.error(`[error] stopped half way: ${made.stopped}\n[error] this is left: ${made.left}`);
  else process.stdout.write(made.text);
  process.exit("text" in made ? 0 : 1);
}
if (sampleAsked !== undefined) {
  const folder = sampleAsked.folder !== undefined ? resolve(sampleAsked.folder) : kitRoot ? resolve(readReposFolder(kitRoot)) : null;
  if (folder === null) fail(new Error("no workspace root (BRT_WORKSPACE_ROOT): give the folder for the sample repo"));
  // A given folder gets the gates only of its own kit, never of one that was found around the code.
  const root = sampleAsked.folder !== undefined ? folder : kitRoot || null;
  const sample = makeSampleRepo(folder, root, process.env);
  if ("error" in sample) {
    console.error(`[error] ${sample.error}`);
    process.exit(1);
  }
  const line = newRepoReposLine({ alias: SAMPLE_REPO, project: `local/${SAMPLE_REPO}` }) ?? "";
  const known = repos.has(SAMPLE_REPO);
  process.stdout.write(
    [
      `${sample.made ? "made" : "there already:"} ${sample.path}`,
      ...(sample.gates === "added" ? [`added its gates to agent-docs/gates.json`] : []),
      ...(sampleAsked.folder !== undefined || known || sample.gates === "no_kit" ? [] : [`add this line to REPOS of agent-docs/workflow.env, then start the runner again:`, `  ${line}`]),
      "",
    ].join("\n"),
  );
  process.exit(0);
}
const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true;

// terminal: false keeps Ctrl-C a signal of this process.
async function ask(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    return await new Promise((done) => {
      lines.once("close", () => done("n"));
      lines.question(question, (answer) => done(answer.trim()));
    });
  } finally {
    lines.close();
  }
}

function writeGates(root: string, repo: string, entry: string | RepoGatesInput): string {
  const written = initGates(root, repo, entry);
  if ("path" in written) return written.path;
  console.error(`[error] ${terminalText(written.error)}`);
  process.exit(1);
}

// Prints what fits the repo. Returns only when it can be tried now.
function proposeFor(repo: string, source: string, root: string): RepoGatesInput {
  const command = (args: string) => brtCommand("runner", args, inCompose(process.env));
  const out: string[] = [];
  const say = (code: number): never => {
    process.stdout.write(terminalText(`${out.join("\n")}\n`));
    process.exit(code);
  };
  const plan = planGates(root, repo, { gates: [] });
  if ("error" in plan) {
    out.push(plan.error, `to run them: ${command(`doctor ${repo}`)}`);
    say(gatesYes ? 1 : 0);
  }
  const missing = missingTools(source);
  const proposal = proposeGates(source);
  if (proposal === null) out.push(`nothing in ${repo} says how it is tested, so there is no proposal. Write its commands yourself: ${OWN_GATES_GUIDE}`);
  else out.push(`gates for ${repo}, from ${proposal.from}:`, proposalText(proposal), ...proposal.notes.map((note) => `note: ${note}`));
  for (const { title, tools } of missing) out.push(`${repo} has files of ${title}, and this worker has no ${tools.join(" and no ")}. ${toolsHelp(tools)}`);
  const list = ["", "templates to start from:", ...GATE_TEMPLATES.map((t) => `  ${t.name.padEnd(14)} ${t.title}`), `to use one: ${command(`gates-init ${repo} <template>`)}`];
  if (proposal === null) {
    out.push(...list);
    say(gatesYes ? 1 : 0);
  }
  const entry = (proposal as GatesProposal).entry;
  // Commands of a language that is not there can only fail.
  const program = [...(entry.setup ?? []), ...(entry.gates ?? [])].flatMap(({ cmd }) => missing.flatMap(({ tools }) => tools.filter((tool) => new RegExp(`(^|[\\s&])${tool}\\s`).test(cmd))))[0];
  if (program !== undefined) {
    out.push(`nothing was tried or written: the gates need ${program}.`);
    say(1);
  }
  if (!gatesYes && !terminal) {
    out.push(`to try them, and to keep them when they pass: ${command(`gates-init ${repo} --yes`)}`, ...list);
    say(0);
  }
  process.stdout.write(terminalText(`${out.join("\n")}\n`));
  return entry;
}

let proposed: RepoGatesInput | undefined;
if (gatesInit !== undefined) {
  const source = repos.get(gatesInit.repo);
  if (source === undefined) fail(new Error(`unknown repo "${gatesInit.repo}"; this worker has ${repos.size > 0 ? [...repos.keys()].join(", ") : "no repos (BRT_REPOS or REPOS of agent-docs/workflow.env)"}`));
  if (!kitRoot) fail(new Error("no workspace root (BRT_WORKSPACE_ROOT): agent-docs/gates.json lives there"));
  if (gatesInit.template === undefined) proposed = proposeFor(gatesInit.repo, source, kitRoot);
  else {
    const path = writeGates(kitRoot, gatesInit.repo, gatesInit.template);
    console.error(`[info] added the entry of ${gatesInit.repo} to ${path} from the template ${gatesInit.template}; edit its commands to fit the repo, then run the doctor again`);
  }
}
let sandbox: ResolvedSandbox;
const settings = config.sandbox ?? { mode: "off", home_rw: [], home_ro: [], gate_network: true };
let netSocket: { net_socket: string; net_socket_for: (runDir: string) => string; net_release: (runDir: string) => void } | undefined;
if (settings.mode !== "off" && (settings.net ?? "proxy") === "proxy") {
  const allow = settings.gate_allow;
  if (allow && (allow.cidrs.length > 0 || allow.endpoints.length > 0)) {
    console.error(`[warn] BRT_SANDBOX_GATE_ALLOW lets gate code reach these non-public targets: ${describeGateAllow(allow)}`);
  }
  try {
    const proxy = await startGateProxy(gateProxySocketPath(config.state_dir), { max_open: gateProxyLimit(config.capacity), ...(allow ? { allow } : {}) });
    netSocket = { net_socket: proxy.socket, net_socket_for: proxy.socketFor, net_release: proxy.release };
    process.once("exit", () => void proxy.close());
  } catch (err) {
    if (err instanceof SocketPathTooLong) fail(err);
    const message = err instanceof Error ? err.message : String(err);
    if (settings.mode === "auto") {
      console.error(
        `[warn] BRT_SANDBOX=auto, degraded: the gate proxy could not start (${message}). If the bridge probe fails as well, gate commands with the network use this machine's network, loopback included`,
      );
    } else {
      fail(
        new Error(
          `the gate proxy could not start: ${message}. The runner refuses to start (BRT_SANDBOX=require, the default). Fix it, or set BRT_SANDBOX_NET=host to use this machine's network (loopback and private addresses included; the start log warns), or BRT_SANDBOX=auto to start anyway`,
        ),
      );
    }
  }
}
const slowCheck = setTimeout(() => console.error("[info] the sandbox check is still running; on a busy disk it can take some minutes"), 15_000);
try {
  sandbox = await resolveSandbox(settings, {
    home: env.HOME ?? homedir(),
    state_dir: config.state_dir,
    env_file: envFile,
    secret_files: env.BRT_OPENCODE_KEY_FILE ? [env.BRT_OPENCODE_KEY_FILE] : [],
    hidden_dirs: [env.XDG_RUNTIME_DIR ?? "", homedir()],
    database: serverDatabase(env),
    workspace_dirs: [kitRoot ?? "", ...repos.values()],
    home_read: [...settings.home_ro, ...settings.home_rw],
    home_cache: settings.home_rw,
    ...netSocket,
  });
} catch (err) {
  fail(err);
} finally {
  clearTimeout(slowCheck);
}
for (const note of sandbox.notes) console.error(`[warn] ${note}`);
const databaseFiles = databaseHiding(sandbox.context, (sandbox.context.home_read ?? []).map((rel) => join(sandbox.context.home, rel))).files;
if (sandbox.gates && databaseFiles.length > 0) {
  console.error(`[warn] the folder of BRT_DB also holds something a run needs, so only these files are hidden from runs: ${databaseFiles.join(", ")}. A file of the database that appears while a command of a gate or of a session runs is not hidden from that command. Give the database a folder of its own`);
}
const upstream = sandbox.gates && sandbox.net === "proxy" ? upstreamProxyNote(env) : null;
if (upstream) console.error(`[warn] ${upstream}`);
const loginWarning = sessionLoginWarning(env, sandbox.sessions);
if (loginWarning) console.error(`[warn] ${loginWarning}`);
console.error(
  `[info] BRT runner sandbox: gates ${sandbox.gates ? `on (gate network ${sandbox.gate_network ? "on" : "off"}, ${sandbox.net === "proxy" ? "no loopback" : "loopback reachable"}, caches ${sandbox.cache === "shared" ? "shared" : "per run"})` : "off"}, sessions ${sandbox.sessions ? "on" : "off"}, ` +
    `dedicated user ${config.dedicated_user ? "yes" : "no"}`,
);
if (proposed !== undefined && gatesInit !== undefined) {
  const question = tryQuestion(sandbox.gates !== null);
  if (gatesYes && sandbox.gates === null) {
    process.stdout.write("nothing was tried or written: this worker has no gate sandbox, and --yes runs the commands of a repo only in it\n");
    process.exit(1);
  }
  if (!gatesYes && !isYes(await ask(question.text), question.default_yes)) {
    process.stdout.write(`nothing was written. Later: ${brtCommand("runner", `gates-init ${gatesInit.repo}`, inCompose(process.env))}\n`);
    process.exit(0);
  }
}
const agentPlace = { sandbox, env, home: sandbox.context.home, state_dir: config.state_dir };
const checkAgents = createAgentCheck(agentPlace);
if (preflightOnly) {
  const report = await runPreflight({
    repos,
    workspace_root: kitRoot,
    state_dir: config.state_dir,
    sandbox,
    tools: { gh: "gh", glab: "glab", twg: "twg" },
    agents_check: checkAgents,
    timeout_ms: Math.min(config.fetch_timeout_ms, PREFLIGHT_TIMEOUT_MS),
    ...(config.preflight?.ticket !== undefined ? { ticket: config.preflight.ticket } : {}),
    ...(config.tracker !== undefined ? { tracker: config.tracker } : {}),
  });
  process.stdout.write(formatPreflight(report));
  process.exit(preflightStatus(report) === "failed" ? 1 : 0);
}
const doctorTarget = doctorRepo ?? gatesInit?.repo;
if (doctorTarget !== undefined) {
  const abort = new AbortController();
  const runId = doctorRunId();
  const interrupt = (signal: NodeJS.Signals) => {
    if (abort.signal.aborted) {
      if (removeDoctorRun(config.state_dir, runId, `a second signal (${signal})`)) console.error(`[info] removed the run directory ${runId}`);
      process.exit(1);
    }
    abort.abort(`stopped by ${signal}`);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, interrupt);
  const doctorOptions = {
    run_id: runId,
    repo: doctorTarget,
    repos,
    workspace_root: kitRoot,
    kit_root: kitRoot,
    state_dir: config.state_dir,
    sandbox,
    setup_env: setupEnvNames,
    fetch_timeout_ms: config.fetch_timeout_ms,
    signal: abort.signal,
    progress: (message: string) => console.error(`[info] ${terminalText(message)}`),
  };
  const report = proposed === undefined ? await runDoctorCommand(doctorOptions) : await runDoctor({ ...doctorOptions, entry: RepoGatesEntry.parse(proposed) });
  process.stdout.write(formatDoctorReport(report));
  if (proposed !== undefined && kitRoot) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(signal, interrupt);
    const chosen = abort.signal.aborted ? null : await chooseGates(proposed, report, gatesYes ? null : ask);
    if (chosen === null) {
      process.stdout.write(`nothing was written. To write the commands yourself: ${OWN_GATES_GUIDE}\n`);
      process.exit(report.ok && !gatesYes ? 0 : 1);
    }
    const path = writeGates(kitRoot, doctorTarget, chosen);
    if (chosen === proposed) recordDoctor(doctorOptions, report);
    process.stdout.write(`added the gates of ${doctorTarget} to ${path}. A worker that is running uses them from its next run\n`);
    process.exit(0);
  }
  process.exit(report.ok ? 0 : 1);
}

console.error(
  `[info] BRT runner ${config.machine_id}: repos ${[...repos.keys()].join(", ") || "(none)"}, capacity ${config.capacity}, ` +
    `env file ${envFile ?? "(none)"}, kit ${kitRoot ?? "(none)"}, state ${config.state_dir}`,
);

// Known before the first hello, which tells the server what this worker can run.
let agents = await checkAgents();
for (const agent of agents) console.error(`[info] ${agent.name}${agent.version !== undefined ? ` ${agent.version}` : ""}: ${agent.ready ? "ready" : (agent.problem ?? "not ready")}`);
const runner = createRunner({
  config,
  repos,
  kit_root: kitRoot,
  sandbox,
  setup_env: setupEnvNames,
  agents: {
    launch: createAgentLauncher({ ...agentPlace, log: (message) => console.error(`[warn] ${message}`) }),
    list: () => agents,
    check: async () => (agents = await checkAgents()),
  },
});
runner.start();

let stopping = false;
const shutdown = () => {
  if (stopping) process.exit(1);
  stopping = true;
  void runner.stop().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
