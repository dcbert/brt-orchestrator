// Runs this repo's tests the way a gate of a ticket run on this repo runs them: through runGate, with its git
// settings and environment, and with --sandbox inside the gate sandbox, with the gate network of a runner with default
// settings. No session, no tokens.
// Usage: node scripts/gate-tests.ts [--sandbox] [vitest filter...]
// It clones the committed HEAD (not uncommitted changes) into BRT_GATE_TESTS_DIR (default ~/.cache/brt-gate-tests).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gateProxySocketPath, startGateProxy } from "../packages/runner/src/sandbox/gate-net.ts";
import { runGate } from "../packages/runner/src/gates/gates.ts";
import { createGateSandbox, parseSandboxSettings } from "../packages/runner/src/sandbox/sandbox.ts";
import { removeTree } from "../packages/runner/src/workspace/workspace.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const inSandbox = args.includes("--sandbox");
const filter = args.filter((arg) => arg !== "--sandbox");
const work = resolve(process.env.BRT_GATE_TESTS_DIR ?? join(homedir(), ".cache", "brt-gate-tests"));
const runDir = join(work, "run");
const clone = join(runDir, "clone");
const outRoot = join(runDir, "out");

// Not rmSync: the overlay of the sandbox leaves folders with mode 000 behind.
removeTree(runDir);
mkdirSync(outRoot, { recursive: true });
mkdirSync(join(work, "state"), { recursive: true });
execFileSync("git", ["clone", "-q", "--no-hardlinks", root, clone]);
execFileSync("git", ["-C", clone, "checkout", "-q", execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()]);
// Hard links: a copy of node_modules whose workspace links point into the clone.
execFileSync("cp", ["-al", join(root, "node_modules"), join(clone, "node_modules")]);

const settings = parseSandboxSettings({});
const proxy = inSandbox && settings.net === "proxy" ? await startGateProxy(gateProxySocketPath(join(work, "state"))) : null;
const sandbox = inSandbox
  ? createGateSandbox(settings, {
      home: homedir(),
      state_dir: join(work, "state"),
      env_file: null,
      hidden_dirs: [process.env.XDG_RUNTIME_DIR ?? "", homedir()],
      workspace_dirs: [root],
      ...(proxy ? { net_socket: proxy.socket, net_socket_for: proxy.socketFor } : {}),
    })
  : null;
const quoted = filter.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
const result = await runGate(
  { id: "test", cmd: `npx vitest run ${quoted} --reporter=json --outputFile="$BRT_OUT/report.json" > "$BRT_OUT/output.txt" 2>&1`, required: true, timeout_ms: 900_000 },
  { clone, out_root: outRoot, round: 1, run_dir: runDir, sandbox, network: settings.gate_network },
);
await proxy?.close();
const out = join(outRoot, "1", "test");
console.log(`gate ${result.status} (exit ${result.exit_code})${result.error ? `: ${result.error}` : ""}, output in ${out}`);
const reportFile = join(out, "report.json");
if (!existsSync(reportFile)) process.exit(1);

interface Report {
  numTotalTests: number;
  numFailedTests: number;
  testResults: { name: string; status: string; message?: string; assertionResults: { fullName: string; status: string }[] }[];
}
const report = JSON.parse(readFileSync(reportFile, "utf8")) as Report;
const failed: string[] = [];
for (const file of report.testResults) {
  const name = file.name.replace(`${clone}/`, "");
  for (const test of file.assertionResults) if (test.status === "failed") failed.push(`${name} > ${test.fullName}`);
  if (file.assertionResults.length === 0 && file.status !== "passed") failed.push(`${name} (the file failed: ${file.message ?? "no message"})`);
}
console.log(`${report.numTotalTests} tests, ${report.numFailedTests} failed`);
for (const name of failed.sort()) console.log(`  ${name}`);
process.exit(failed.length === 0 && result.status === "passed" ? 0 : 1);
