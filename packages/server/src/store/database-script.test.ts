// deploy/database.sh and the database.ts it runs in the orchestrator container. docker is a fake that runs the script
// here; no container starts. As with Docker, its "container" is a process of its own session: it goes on when the client
// is interrupted, until `docker rm -f` names it.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoRoot } from "@brt/testkit/sources";
import { enrolLocalWorker } from "../access/local-worker.ts";
import { Store } from "./store.ts";

let root: string;
let data: string;
let database: string;
let backup: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brt-database-script-"));
  data = join(root, "data");
  database = join(data, "orchestrator.sqlite");
  backup = join(root, "brt-backup.tar");
  mkdirSync(data);
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "boxes"));
  writeFileSync(
    join(root, "bin/docker"),
    `#!/usr/bin/env bash
root="${root}"
gone() { [[ ! -e /proc/$1 ]] || grep -q ') Z ' "/proc/$1/stat" 2>/dev/null; }
case "$1" in
  rm)
    name="\${!#}"
    [[ -f "$root/boxes/$name" ]] || exit 1
    pid="$(cat "$root/boxes/$name")"
    kill -KILL -- "-$pid" 2>/dev/null
    until gone "$pid"; do sleep 0.005; done
    rm -f "$root/boxes/$name"
    exit 0 ;;
  start)
    echo start >>"$root/calls"
    exit 0 ;;
  ps)
    for box in "$root/boxes/\${!##name=}"*; do [[ -e "$box" ]] && ! gone "$(cat "$box")" && basename "$box"; done
    exit 0 ;;
esac
[[ "$2" == ps ]] && echo abc && exit 0
if [[ "$2" != run ]]; then echo "$2" >>"$root/calls"; exit 0; fi
while [[ "$1" != --name ]]; do shift; done
name="$2"
if [[ "$4" == sh ]]; then echo probe >>"$root/calls"; exit "\${OLD_IMAGE:-0}"; fi
shift 5
echo "$1" >>"$root/calls"
[[ "$1" == "\${FAILS:-}" ]] && { printf 'half a file'; exit 1; }
exec 3<&0
setsid "${process.execPath}" "${join(repoRoot, "deploy/database.ts")}" "$@" <&3 &
pid=$!
echo "$pid" >"$root/boxes/$name"
echo "$pid" >>"$root/pids"
trap 'exit 130' INT TERM HUP
wait "$pid"
status=$?
rm -f "$root/boxes/$name"
exit "$status"
`,
  );
  writeFileSync(
    join(root, "bin/tar"),
    `#!/usr/bin/env bash
if [[ "\${PAUSE:-}" == unpack && " $* " == *" -xf "* ]] || [[ "\${PAUSE:-}" == pack && " $* " == *" -cf "* ]]; then
  touch "${root}/paused"
  until [[ -e "${root}/release" ]]; do sleep 0.01; done
fi
exec /usr/bin/tar "$@"
`,
  );
  // Stops the script in the container at a named point, until the test releases it.
  writeFileSync(
    join(root, "pause.mjs"),
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const at = process.env.PAUSE;
const pause = () => {
  fs.writeFileSync("${root}/paused", "");
  while (!fs.existsSync("${root}/release")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
};
if (at === "after-restore" && process.argv.includes("after-restore")) process.on("exit", pause);
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (at === "before-swap" && to === process.env.BRT_DB) pause();
  rename(from, to);
  if (at === "after-swap" && to === process.env.BRT_DB) pause();
};
syncBuiltinESMExports();
`,
  );
  chmodSync(join(root, "bin/docker"), 0o755);
  chmodSync(join(root, "bin/tar"), 0o755);
});
afterEach(() => {
  for (const pid of containers()) if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

const environment = (more: Record<string, string>) => ({
  PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
  BRT_DB: database,
  NODE_OPTIONS: `--import=${join(root, "pause.mjs")}`,
  ...more,
});

const script = (action: string, env: Record<string, string> = {}) =>
  spawnSync("bash", [join(repoRoot, "deploy/database.sh"), action, backup], { env: environment(env), encoding: "utf8" });

const containers = (): number[] => (existsSync(join(root, "pids")) ? readFileSync(join(root, "pids"), "utf8").trim().split("\n").map(Number) : []);

function alive(pid: number): boolean {
  try {
    return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
  } catch {
    return false;
  }
}

const waitFor = async (done: () => boolean): Promise<void> => {
  while (!done()) await new Promise((next) => setTimeout(next, 5));
};

// Runs the script in a process group of its own, as a terminal does, up to the point where its container pauses.
async function paused(action: string, at: string) {
  const child = spawn("bash", [join(repoRoot, "deploy/database.sh"), action, backup], { env: environment({ PAUSE: at }), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => (out.stdout += chunk));
  child.stderr.on("data", (chunk) => (out.stderr += chunk));
  const ended = new Promise<number | null>((done) => child.on("close", (status) => done(status)));
  // "close" waits for every holder of the pipes, also a container that goes on.
  const exited = new Promise<void>((done) => child.on("exit", () => done()));
  await waitFor(() => existsSync(join(root, "paused")));
  return { out, ended, exited, pid: child.pid as number };
}

const staging = () => readdirSync(data).filter((name) => /^(restore|check)-/.test(name));
const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n");

function addMachine(id: string): void {
  const store = new Store(database);
  enrolLocalWorker(store, id, [], join(root, `${id}.env`));
  store.close();
}
function machines(): string[] {
  const store = new Store(database);
  const ids = store.listMachines().map((machine) => machine.id);
  store.close();
  return ids;
}

describe("database.sh", () => {
  beforeEach(() => addMachine("then"));

  it("restores a good backup, keeps the database from before and does not start the server", () => {
    expect(script("backup").status).toBe(0);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(calls()).toEqual(["probe", "stop", "backup", "check", "start"]);
    addMachine("later");
    rmSync(join(root, "calls"));

    const out = script("restore");
    expect(out.stderr).not.toContain("refused");
    expect(out.stdout).toContain("every login ended");
    expect(out.status).toBe(0);
    expect(calls()).toEqual(["probe", "stop", "stage", "swap", "clean"]);
    expect(machines()).toEqual(["then"]);
    const [aside, ...rest] = readdirSync(data).filter((name) => name.startsWith("before-restore-"));
    expect(rest).toEqual([]);
    expect(existsSync(join(data, aside as string, "orchestrator.sqlite"))).toBe(true);
    expect(staging()).toEqual([]);
  });

  it.each([
    ["a backup cut inside a file", (whole: Buffer) => whole.subarray(0, 3000), "refused:"],
    ["a backup cut at a block", (whole: Buffer) => whole.subarray(0, 512 * 9), "cut off"],
    ["an empty backup", () => Buffer.alloc(0), "missing or empty"],
    ["an empty archive", () => Buffer.alloc(10240), "has no orchestrator.sqlite"],
    ["a damaged database", (whole: Buffer) => Buffer.from(whole).fill(7, 512 + 4096, 512 + 3 * 4096), "backup"],
  ])("leaves the database as it was with %s", (_what, change, message) => {
    expect(script("backup").status).toBe(0);
    writeFileSync(backup, change(readFileSync(backup)));
    addMachine("later");
    const before = readFileSync(database);
    writeFileSync(join(root, "calls"), "none\n");

    const out = script("restore");
    expect(out.status).toBe(1);
    expect(out.stderr).toContain(message);
    expect(readFileSync(database).equals(before)).toBe(true);
    expect(readdirSync(data).filter((name) => name.includes("restore"))).toEqual([]);
    expect(calls().at(-1)).not.toBe("start");
  });

  it.each(["backup", "check"])("keeps the backup from before when the %s of a second one fails", (step) => {
    expect(script("backup").status).toBe(0);
    const first = readFileSync(backup);
    const out = script("backup", { FAILS: step });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("no backup was made");
    expect(readFileSync(backup).equals(first)).toBe(true);
    expect(existsSync(`${backup}.part`)).toBe(false);
    expect(calls().at(-1)).toBe("start");
  });

  it.each([
    ["while it unpacks", "unpack", "SIGINT", "later,then", "nothing was restored, and the database is as it was"],
    ["during after-restore", "after-restore", "SIGTERM", "later,then", "nothing was restored, and the database is as it was"],
    ["right before the swap", "before-swap", "SIGHUP", "later,then", "nothing was restored, and the database is as it was"],
    ["right after the swap", "after-swap", "SIGINT", "then", "the database was restored"],
  ] as const)("leaves no container and says what is true when it is interrupted %s", async (_what, at, signal, result, message) => {
    expect(script("backup").status).toBe(0);
    addMachine("later");

    const run = await paused("restore", at);
    process.kill(-run.pid, signal);
    expect(await run.ended).not.toBe(0);

    expect(run.out.stderr).toContain(message);
    expect(containers().filter(alive)).toEqual([]);
    expect(machines().sort().join()).toBe(result);
    expect(staging()).toEqual([]);
  });

  it("does not swap when only the script is told to end", async () => {
    expect(script("backup").status).toBe(0);
    addMachine("later");
    const run = await paused("restore", "unpack");
    process.kill(run.pid, "SIGTERM");
    writeFileSync(join(root, "release"), "");
    expect(await run.ended).toBe(143);
    expect(calls()).not.toContain("swap");
    expect(machines().sort()).toEqual(["later", "then"]);
  });

  it("leaves the database alone when the script is killed and its container goes on", async () => {
    expect(script("backup").status).toBe(0);
    addMachine("later");
    const run = await paused("restore", "unpack");
    process.kill(-run.pid, "SIGKILL");
    await run.exited;
    const orphan = containers().at(-1) as number;
    expect(alive(orphan)).toBe(true);
    writeFileSync(join(root, "release"), "");
    await waitFor(() => !alive(orphan));
    expect(machines().sort()).toEqual(["later", "then"]);
    // The next restore takes away what that one left.
    expect(script("restore").status).toBe(0);
    expect(staging()).toEqual([]);
  });

  it("makes no backup and leaves no container when a backup is interrupted", async () => {
    expect(script("backup").status).toBe(0);
    const first = readFileSync(backup);
    rmSync(join(root, "calls"));
    const run = await paused("backup", "pack");
    process.kill(-run.pid, "SIGINT");
    expect(await run.ended).toBe(130);
    expect(run.out.stderr).toContain("no backup was made");
    expect(containers().filter(alive)).toEqual([]);
    expect(readFileSync(backup).equals(first)).toBe(true);
    expect(existsSync(`${backup}.part`)).toBe(false);
    expect(calls().at(-1)).toBe("start");
  });

  it("does not swap while a server uses the database", () => {
    expect(script("backup").status).toBe(0);
    addMachine("later");
    const server = new Store(database);
    const out = script("restore");
    expect(out.stderr).toContain("a server is using the database");
    expect(out.stderr).toContain("the database is as it was");
    expect(out.status).toBe(1);
    expect(server.listMachines().length).toBe(2);
    server.close();
    expect(machines().sort()).toEqual(["later", "then"]);
    expect(readdirSync(data).filter((name) => name.includes("restore"))).toEqual([]);
  });

  it("keeps what was only in the -wal file in the database that it puts aside", () => {
    expect(script("backup").status).toBe(0);
    // The files of a server that was killed.
    const server = new Store(database);
    enrolLocalWorker(server, "in-wal", [], join(root, "in-wal.env"));
    for (const end of ["", "-wal"]) copyFileSync(database + end, join(root, `kept${end}`));
    server.close();
    for (const end of ["", "-wal"]) copyFileSync(join(root, `kept${end}`), database + end);

    expect(script("restore").status).toBe(0);
    const aside = readdirSync(data).find((name) => name.startsWith("before-restore-")) as string;
    expect(readdirSync(join(data, aside))).toEqual(["orchestrator.sqlite"]);
    const old = new Store(join(data, aside, "orchestrator.sqlite"));
    expect(old.listMachines().map((machine) => machine.id).sort()).toEqual(["in-wal", "then"]);
    old.close();
  });

  it("restores over a database that cannot be read, and keeps all its files", () => {
    expect(script("backup").status).toBe(0);
    writeFileSync(database, "not a database, ".repeat(600));
    writeFileSync(`${database}-wal`, "nor a log");
    const out = script("restore");
    expect(out.stderr).not.toContain("refused");
    expect(out.status).toBe(0);
    expect(machines()).toEqual(["then"]);
    const aside = readdirSync(data).find((name) => name.startsWith("before-restore-")) as string;
    expect(readFileSync(join(data, aside, "orchestrator.sqlite-wal"), "utf8")).toBe("nor a log");
  });

  it("refuses a backup whose database is a link", () => {
    mkdirSync(join(root, "crafted"));
    symlinkSync(database, join(root, "crafted/orchestrator.sqlite"));
    spawnSync("tar", ["-C", join(root, "crafted"), "-cf", backup, "orchestrator.sqlite"]);
    const out = script("restore");
    expect(out.stderr).toContain("not a regular file");
    expect(out.status).toBe(1);
    expect(machines()).toEqual(["then"]);
  });

  it.each(["backup", "restore"])("says to build the image first for a %s with an image from before the script", (action) => {
    writeFileSync(backup, "x");
    const out = script(action, { OLD_IMAGE: "3" });
    expect(out.stderr).toContain("docker compose build orchestrator");
    expect(out.status).toBe(1);
    expect(calls()).toEqual(["probe"]);
    expect(readFileSync(backup, "utf8")).toBe("x");
  });

  it.each(["backup", "restore"])("stops nothing for a %s when the server cannot read the database", (action) => {
    writeFileSync(backup, "x");
    const out = script(action, { OLD_IMAGE: "4" });
    expect(out.stderr).toContain("docker compose up -d");
    expect(out.status).toBe(1);
    expect(calls()).toEqual(["probe"]);
  });
});
