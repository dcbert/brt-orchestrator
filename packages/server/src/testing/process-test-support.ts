import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const MAIN = fileURLToPath(new URL("../main.ts", import.meta.url));
const CACHE = join(tmpdir(), "brt-tests", "process");
export const RUNNER_TOKEN = "runner-token";

export type ServerProcess = { url: string; port: number; db: string; child: ChildProcess; env: NodeJS.ProcessEnv; output(): string };

// What a test started; the file calls undoAll after each test.
export const undo: (() => unknown)[] = [];
export async function undoAll(): Promise<void> {
  for (const act of undo.splice(0).reverse()) await act();
}

export function processFolder(): string {
  mkdirSync(CACHE, { recursive: true });
  const dir = mkdtempSync(join(CACHE, "server-"));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// An environment of its own: nothing of the machine that runs the test reaches the server.
export const processEnv = (dir: string, over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: dir,
  BRT_DB: join(dir, "orchestrator.sqlite"),
  BRT_PORT: "0",
  BRT_RUNNER_TOKEN: RUNNER_TOKEN,
  // Node 22 warns about node:sqlite, and the tests compare what a command prints.
  NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
  // The tests start main.ts some hundred times; with the cache Node compiles each module only once.
  NODE_COMPILE_CACHE: join(CACHE, "compiled"),
  ...over,
});

export async function startProcess(over: NodeJS.ProcessEnv = {}, dir = processFolder()): Promise<ServerProcess> {
  const env = processEnv(dir, over);
  // The usual umask of a machine, whatever the test runs with.
  const child = spawn("sh", ["-c", 'umask 022; exec "$0" "$1"', process.execPath, MAIN], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  undo.push(async () => {
    child.kill("SIGKILL");
    await ended;
  });
  let output = "";
  const url = await new Promise<string>((resolve, reject) => {
    const read = (data: Buffer): void => {
      output += data.toString();
      const found = /listening on (http:\S+)/.exec(output)?.[1];
      if (found !== undefined) resolve(found);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", () => reject(new Error(`the server ended: ${output}`)));
  });
  return { url, port: Number(new URL(url).port), db: env.BRT_DB ?? "", child, env, output: () => output };
}

export type Printed = { code: number; text: string };

// A command of main.ts in a process of its own; text: what it printed on both outputs.
export function command(env: NodeJS.ProcessEnv, ...args: string[]): Printed {
  const { status, stdout, stderr } = spawnSync("sh", ["-c", 'umask 022; exec "$0" "$@"', process.execPath, MAIN, ...args], { env, encoding: "utf8" });
  return { code: status ?? -1, text: stdout + stderr };
}

export const tokenOf = (text: string): string => /brt_ui_[\w-]+/.exec(text)?.[0] ?? "";
export const uiToken = async (server: ServerProcess): Promise<string> => tokenOf((await promisify(execFile)(process.execPath, [MAIN, "ui-token"], { env: server.env })).stdout);

export function openDb(server: Pick<ServerProcess, "db">): DatabaseSync {
  const db = new DatabaseSync(server.db);
  undo.push(() => db.isOpen && db.close());
  return db;
}
