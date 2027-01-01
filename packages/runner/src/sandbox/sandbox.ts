import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { GateCache, GateNet, RepoSandbox, SandboxOpened } from "@brt/protocol";
import { HIDDEN_CREDENTIALS } from "../forge/adapters.ts";
import { SANDBOX_CLOSE_MS } from "./command-limit.ts";
import { BRIDGE_SCRIPT, SANDBOX_PROXY_SOCKET, gateAllowTexts, localAddressError, parseGateAllow, type GateAllow, type GateRelay } from "./gate-net.ts";
import { removeTree } from "../workspace/workspace.ts";
import { apparmorFix, apparmorRestricts, sessionSandboxError } from "./ubuntu-apparmor.ts";
import { SESSION_HOME_DIR, type RunCache } from "./session-home.ts";

export type SandboxMode = "auto" | "require" | "off";
// run: each run writes to its own copy of the worker's writable home folders; shared: they are bound as they are.
export type SandboxCache = "run" | "shared";
// proxy: setup and gates with the network get it through the gate proxy, without the worker's loopback; host: the
// worker's own network namespace.
export type SandboxNet = "proxy" | "host";

export interface SandboxSettings {
  mode: SandboxMode;
  // Relative to the home folder. Bound read-write / read-only into the sandbox when they exist.
  home_rw: string[];
  home_ro: string[];
  // Gates get the network only when this is true. Setup always has it.
  gate_network: boolean;
  // Default: run.
  cache?: SandboxCache;
  // Default: proxy, when the context names the socket of the gate proxy.
  net?: SandboxNet;
  // Exceptions the gate proxy may reach (BRT_SANDBOX_GATE_ALLOW). Absent: none.
  gate_allow?: GateAllow;
}

export const DEFAULT_HOME_RW = [".npm", ".cache"];
export const DEFAULT_HOME_RO = [
  ".nvm",
  ".volta",
  ".bun",
  ".deno",
  ".local/share/pnpm",
  ".local/share/fnm",
  ".local/bin",
  ".local/lib",
  ".cargo",
  ".rustup",
  ".pyenv",
  ".sdkman",
  "go",
];

// Credentials under the home folder, with the login folders of every forge and tracker CLI. They stay hidden
// even when a bound folder holds them.
const OWN_HOME_SECRETS = [
  ".claude",
  ".grok",
  ".config/opencode",
  ".local/share/opencode",
  ".local/state/opencode",
  ".config/gh",
  ".ssh",
  ".git-credentials",
  ".netrc",
  ".config/git",
  ".gitconfig",
  ".npmrc",
  ".pypirc",
  ".docker",
  ".aws",
  ".gnupg",
  ".config/gcloud",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".config/brt",
  ".local/share/brt",
  // Logins kept inside the default writable caches.
  ".cache/huggingface/token",
  ".cache/huggingface/stored_tokens",
];
export const HOME_SECRETS = [...new Set([...OWN_HOME_SECRETS, ...HIDDEN_CREDENTIALS.home_dirs])];

// Any home entry whose name starts with .claude (.claude, .claude.json, .claude.json.backup, ...).
const isClaudeName = (rel: string): boolean => rel.split("/")[0]?.startsWith(".claude") === true;

export const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

// A relative path under the home folder, normalised. Refuses absolute paths, "..", the home folder itself and secrets.
export function checkHomeEntry(name: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${name}: an entry is empty`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw new Error(`${name}: ${JSON.stringify(trimmed)} has a control character`);
  if (isAbsolute(trimmed)) throw new Error(`${name}: "${trimmed}" must be relative to the home folder`);
  if (trimmed.split(/[\\/]/).includes("..")) throw new Error(`${name}: "${trimmed}" must not contain ".."`);
  const rel = normalize(trimmed).replace(/\/+$/, "");
  if (rel === "." || rel === "") throw new Error(`${name}: "${trimmed}" names the home folder itself`);
  if (isClaudeName(rel) || HOME_SECRETS.some((secret) => within(secret, rel))) {
    throw new Error(`${name}: "${trimmed}" holds credentials and cannot be bound into the sandbox`);
  }
  return rel;
}

// More logins and key stores that a repo's settings may not open. The worker's own lists are not checked against these.
export const REPO_SECRETS = [
  ".kube",
  ".m2/settings.xml",
  ".m2/settings-security.xml",
  ".gradle/gradle.properties",
  ".mozilla",
  ".local/share/keyrings",
  ".config/glab-cli",
  ".config/twg",
  ".config/rclone",
];

// Folders whose files the user, a session of the desktop or a build tool runs later, outside the sandbox.
const RUN_FOLDERS = [".config", "bin", ".npm-global", ".gradle/init.d", ".local/share/systemd", ".local/share/applications", ".local/share/dbus-1"];

type RepoList = "home_ro" | "home_rw";
const overlap = (a: string, b: string): boolean => within(a, b) || within(b, a);

// A git checkout runs its hooks and config for whoever uses it next: the folder, one above it, or one right below it.
// Returns the .git path found, relative to the home folder.
function checkoutIn(home: string, rel: string): string | null {
  const parts = rel.split("/");
  const candidates = [...parts.map((_, index) => join(...parts.slice(0, index + 1), ".git")), ...readdirSafe(join(home, rel)).map((name) => join(rel, name, ".git"))];
  return candidates.find((path) => existsSync(join(home, path))) ?? null;
}

export interface RepoBinds {
  // Relative to the home folder; only the entries that passed.
  home_ro: string[];
  home_rw: string[];
  errors: string[];
}

/**
 * The folders a repo's sandbox settings may open, and why the others are refused. A repo setting is checked
 * harder than the worker's own lists: it may not name, contain or lie inside a known login or key store, a
 * link, and, to write, a folder of programs, start files or a git checkout. The lists are known names only:
 * a secret in a folder that is not listed is not found.
 */
export function repoBinds(repo: RepoSandbox | undefined, home: string, settings: Pick<SandboxSettings, "home_ro" | "home_rw">): RepoBinds {
  const out: RepoBinds = { home_ro: [], home_rw: [], errors: [] };
  const secrets = [...HOME_SECRETS, ...REPO_SECRETS];
  const programs = [...new Set([...DEFAULT_HOME_RO, ...settings.home_ro, ...RUN_FOLDERS])];
  const entry = (list: RepoList, value: string): string | null => {
    const name = `sandbox.${list}`;
    const refuse = (why: string): null => {
      out.errors.push(`${name}: "${value}" ${why}`);
      return null;
    };
    let rel: string;
    try {
      rel = checkHomeEntry(name, value);
    } catch (err) {
      out.errors.push(err instanceof Error ? err.message : String(err));
      return null;
    }
    const secret = secrets.find((path) => overlap(path, rel));
    if (secret !== undefined) return refuse(`holds credentials (~/${secret}) and cannot be opened by a repo`);
    const path = join(home, rel);
    if (existsSync(path) && real(path) !== path) return refuse("is a link or lies behind one");
    if (list === "home_rw") {
      const folder = programs.find((dir) => overlap(dir, rel));
      if (folder !== undefined) return refuse(`holds programs or start files (~/${folder}) that run outside the sandbox, so it cannot be writable`);
      const checkout = checkoutIn(home, rel);
      if (checkout !== null) return refuse(`is or holds a git checkout (~/${checkout}), so it cannot be writable`);
    }
    return rel;
  };
  const ro = (repo?.home_ro ?? []).map((value) => ({ value, rel: entry("home_ro", value) }));
  const rw = (repo?.home_rw ?? []).map((value) => ({ value, rel: entry("home_rw", value) }));
  const writable = [...settings.home_rw, ...rw.flatMap((item) => (item.rel === null ? [] : [item.rel]))];
  for (const item of ro) {
    if (item.rel === null) continue;
    const rel = item.rel;
    // The writable folders are bound after the read-only ones, so a read-only folder inside one would be writable.
    const clash = writable.find((dir) => overlap(dir, rel));
    if (clash !== undefined) out.errors.push(`sandbox.home_ro: "${item.value}" overlaps the writable folder ~/${clash}`);
    else out.home_ro.push(rel);
  }
  for (const item of rw) if (item.rel !== null) out.home_rw.push(item.rel);
  return out;
}

function homeList(name: string, value: string | undefined, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  return value
    .split(",")
    .filter((item) => item.trim() !== "")
    .map((item) => checkHomeEntry(name, item));
}

export function parseSandboxSettings(env: NodeJS.ProcessEnv): SandboxSettings {
  // require fails closed. auto is the explicit opt-in that starts anyway and degrades, with a warning.
  const mode = env.BRT_SANDBOX ?? "require";
  if (mode !== "auto" && mode !== "require" && mode !== "off") throw new Error(`BRT_SANDBOX must be auto, require or off (got "${mode}")`);
  const net = env.BRT_SANDBOX_GATE_NET ?? "1";
  if (net !== "0" && net !== "1") throw new Error(`BRT_SANDBOX_GATE_NET must be 0 or 1 (got "${net}")`);
  const cache = env.BRT_SANDBOX_CACHE ?? "run";
  if (cache !== "run" && cache !== "shared") throw new Error(`BRT_SANDBOX_CACHE must be run or shared (got "${cache}")`);
  const netMode = env.BRT_SANDBOX_NET ?? "proxy";
  if (netMode !== "proxy" && netMode !== "host") throw new Error(`BRT_SANDBOX_NET must be proxy or host (got "${netMode}")`);
  return {
    mode,
    home_rw: homeList("BRT_SANDBOX_HOME_RW", env.BRT_SANDBOX_HOME_RW, DEFAULT_HOME_RW),
    home_ro: homeList("BRT_SANDBOX_HOME_RO", env.BRT_SANDBOX_HOME_RO, DEFAULT_HOME_RO),
    gate_network: net === "1",
    cache,
    net: netMode,
    gate_allow: parseGateAllow(env.BRT_SANDBOX_GATE_ALLOW),
  };
}

export interface BwrapLayout {
  home: string;
  // The runner's state folder and the workspace root with the user's checkouts. Hidden; run_dir is bound back.
  state_dir: string;
  hide_late: string[];
  // Bound back read-only: the runner's own files of the run (brt-run.json, kit documents, no-forge) stay read-only.
  run_dir: string;
  // The home folders of the sessions, in run_dir: a gate must not read what an agent put there.
  hide_in_run?: readonly string[];
  // Writable: the clones of the run.
  clones: string[];
  // Read-only again inside the clones: .git, .claude, .mcp.json. Existing paths only.
  protect: string[];
  // Writable folders for output (BRT_OUT).
  extra_rw: string[];
  // Absolute, existing.
  home_ro: string[];
  home_rw: string[];
  // Home folders that the command sees as writable while its writes stay in the run: an overlay on the worker's
  // folder (lower) with the run's upper and work folders, or, without lower, the run's folder bound as it is.
  home_private?: PrivateHome[];
  // Credentials that a bound folder would show: folders get an empty tmpfs, files /dev/null.
  masks: { path: string; dir: boolean }[];
  // Files outside the home folder to hide (the runner's env file).
  hidden_files: string[];
  // Folders outside the home folder to hide (the user's runtime folder with its sockets).
  hidden_dirs: string[];
  // Kept from /run, which is otherwise an empty tmpfs (its Unix sockets reach the services of the worker): folders
  // and files bound read-only, and links made again. Absent: /run is shown as it is.
  run_keep?: { path: string; link?: string }[];
  // Printed to the command's output before it starts (what the sandbox could not set up).
  warnings?: string[];
  network: boolean;
  // With network: the gate proxy's socket and the node program for the bridge. The command gets its own network
  // namespace and reaches the network only through the proxy.
  net_proxy?: { socket: string; node: string; relays?: readonly GateRelay[] };
  // More files shown read-only at another place, bound after everything else.
  extra_ro?: readonly { from: string; to: string }[];
  cwd: string;
}

// The mounts of bwrap options, in order: where each one is, and whether it shows the host's files there.
function mountsOf(args: readonly string[]): { at: string; shown: boolean }[] {
  const mounts: { at: string; shown: boolean }[] = [];
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === "--bind" || option === "--ro-bind") {
      mounts.push({ at: args[i + 2] as string, shown: args[i + 1] !== "/dev/null" });
      i += 2;
    } else if (option === "--overlay") {
      mounts.push({ at: args[i + 3] as string, shown: true });
      i += 3;
    } else if (option === "--overlay-src" || option === "--symlink") {
      i += option === "--symlink" ? 2 : 1;
    } else if (option === "--tmpfs" || option === "--dev" || option === "--proc") {
      mounts.push({ at: args[i + 1] as string, shown: false });
      i += 1;
    }
  }
  return mounts;
}

export interface PrivateHome {
  dir: string;
  upper: string;
  work?: string;
  lower?: string;
}

// What /run keeps in the gate sandbox: programs and libraries of NixOS, and, for a command that uses the worker's own
// network, the resolver files that /etc/resolv.conf may point to. No Unix socket is kept.
export const RUN_KEEP = ["/run/current-system", "/run/booted-system", "/run/opengl-driver", "/run/opengl-driver-32", "/run/wrappers"];
export const RUN_RESOLVER = ["/run/systemd/resolve/stub-resolv.conf", "/run/systemd/resolve/resolv.conf", "/run/NetworkManager/resolv.conf", "/run/NetworkManager/no-stub-resolv.conf", "/run/resolvconf/resolv.conf"];

export function runKeep(hostNetwork: boolean): { path: string; link?: string }[] {
  return [...RUN_KEEP, ...(hostNetwork ? RUN_RESOLVER : [])].flatMap((path) => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return [];
    if (info.isSymbolicLink()) return [{ path, link: readlinkSync(path) }];
    return info.isDirectory() || info.isFile() ? [{ path }] : [];
  });
}

// PID 1 of a sandbox with an overlay: runs the command as its child, passes TERM, INT and HUP on, reaps orphans
// (bash waits for any child) and exits with the command's status.
export const SANDBOX_INIT = [
  // Job control, so the command does not start with INT and QUIT ignored, as a background job would.
  "set -m",
  '"$@" &',
  "child=$!",
  'for signal in TERM INT HUP; do trap "kill -$signal $child 2>/dev/null" "$signal"; done',
  // Without 2>/dev/null, bash prints a job line ("Killed") into the output when the command dies of a signal.
  'while :; do wait "$child" 2>/dev/null; status=$?; kill -0 "$child" 2>/dev/null || break; done',
  'exit "$status"',
].join("\n");

// Prints the warnings of the sandbox into the output of the command, then runs it.
export const SANDBOX_WARN = 'printf "brt gate sandbox: %s\\n" "$1" >&2; shift; exec "$@"';

// bwrap options for one command, without the command. Pure: the caller decides what exists.
export function bwrapArgs(layout: BwrapLayout): string[] {
  const privates = layout.home_private ?? [];
  const bound = [...layout.home_ro, ...privates.map((item) => item.dir), ...layout.home_rw];
  // A path is visible when it is outside the hidden home folder or inside a folder bound back into it.
  const visible = (path: string) => !within(layout.home, path) || bound.some((dir) => within(dir, path));
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
  if (layout.run_keep) {
    args.push("--tmpfs", "/run");
    for (const keep of layout.run_keep) args.push(...(keep.link !== undefined ? ["--symlink", keep.link, keep.path] : ["--ro-bind", keep.path, keep.path]));
  }
  args.push("--tmpfs", layout.home);
  for (const dir of layout.hidden_dirs) if (visible(dir)) args.push("--tmpfs", dir);
  for (const dir of layout.home_ro) args.push("--ro-bind", dir, dir);
  for (const item of privates) {
    if (item.lower !== undefined && item.work !== undefined) args.push("--overlay-src", item.lower, "--overlay", item.upper, item.work, item.dir);
    else args.push("--bind", item.upper, item.dir);
  }
  for (const dir of layout.home_rw) args.push("--bind", dir, dir);
  for (const mask of layout.masks) if (visible(mask.path)) args.push(...(mask.dir ? ["--tmpfs", mask.path] : ["--ro-bind", "/dev/null", mask.path]));
  for (const file of layout.hidden_files) if (visible(file)) args.push("--ro-bind", "/dev/null", file);
  // Outer folders first; one inside a folder hidden just before is hidden already.
  const late = [...new Set([layout.state_dir, ...layout.hide_late])].sort((a, b) => a.length - b.length);
  const hidden: string[] = [];
  for (const dir of late) {
    if (!visible(dir) || hidden.some((outer) => within(outer, dir))) continue;
    args.push("--tmpfs", dir);
    hidden.push(dir);
  }
  args.push("--ro-bind", layout.run_dir, layout.run_dir);
  for (const dir of layout.hide_in_run ?? []) args.push("--tmpfs", dir);
  for (const dir of layout.clones) args.push("--bind", dir, dir);
  // A protected path outside the clones (where a link in a clone leads) is bound read-only only where the sandbox
  // shows it, and only when no other mount lies inside it: the bind would undo that mount (a link to / would show
  // the hidden home folder again). What is not bound is left to the guard in guard.ts.
  const mounts = mountsOf(args);
  const inner = [...mounts.map((mount) => mount.at), ...layout.extra_rw];
  const protect = layout.protect.filter(
    (path) =>
      layout.clones.some((dir) => within(dir, path)) ||
      (mounts.findLast((mount) => within(mount.at, path))?.shown === true && !inner.some((at) => at !== path && within(path, at))),
  );
  for (const path of protect) args.push("--ro-bind", path, path);
  for (const dir of layout.extra_rw) if (!protect.some((path) => within(path, dir))) args.push("--bind", dir, dir);
  for (const { from, to } of layout.extra_ro ?? []) args.push("--ro-bind", from, to);
  const proxy = layout.network ? layout.net_proxy : undefined;
  if (proxy) args.push("--ro-bind", proxy.socket, SANDBOX_PROXY_SOCKET, "--ro-bind", proxy.node, proxy.node);
  // --disable-userns requires --unshare-user, and the check runs before bwrap turns unshare on for a
  // non-root caller. It sets the sandbox's user.max_user_namespaces to 1 and nests one more user namespace,
  // so the command cannot open another one and pick up a full capability set. Empty caps alone do not stop that.
  args.push("--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-uts");
  // bwrap's own init reports the exit before the namespace is gone, so the next command of the run could find the
  // overlay's upper folder still in use (EBUSY). Without that init, bwrap returns only after the namespace is gone;
  // a small init of ours then forwards signals and reaps orphans, as bwrap's would.
  const ownInit = privates.some((item) => item.lower !== undefined);
  if (ownInit) args.push("--as-pid-1");
  if (!layout.network || proxy) args.push("--unshare-net");
  args.push("--die-with-parent", "--new-session", "--chdir", layout.cwd);
  // The init and the bridge run the command that the caller appends.
  if (ownInit) args.push("bash", "-c", SANDBOX_INIT, "brt-init");
  if (layout.warnings && layout.warnings.length > 0) args.push("bash", "-c", SANDBOX_WARN, "brt-warn", layout.warnings.join("; "));
  if (proxy) args.push(proxy.node, "-e", BRIDGE_SCRIPT, "--", SANDBOX_PROXY_SOCKET, (proxy.relays ?? []).map(({ local, target }) => `${local}=${target}`).join(","));
  return args;
}

// The environment inside the sandbox: these names, LC_* and GIT_* (the safe git config and the credential
// switches the runner sets), and what the runner adds for the command (BRT_OUT, CI).
const ENV_ALLOW = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NVM_DIR",
  "NVM_BIN",
  "PNPM_HOME",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "PYENV_ROOT",
  "GOPATH",
  "GOROOT",
  "JAVA_HOME",
  ...HIDDEN_CREDENTIALS.config_dirs,
  "SSH_ASKPASS",
]);

export function sandboxEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => ENV_ALLOW.has(name) || name.startsWith("LC_") || name.startsWith("GIT_")));
}

export interface SandboxRequest {
  run_dir: string;
  cwd: string;
  network: boolean;
  // The clone the command may write in. Absent: nothing in run_dir is writable.
  clone?: string;
  // More paths inside the clone, relative to it, that stay read-only (nested .claude folders).
  protect?: string[];
  out?: string;
  // The repo's own settings from gates.json: more home folders. The caller decides the network.
  repo?: RepoSandbox;
}

// Told what args() bound of the request's `repo`: the folders, relative to the home folder, that passed the check and exist.
export type SandboxBound = (opened: Pick<SandboxOpened, "home_ro" | "home_rw">) => void;

// Paths that stay read-only in the sandbox: of a clone, and where a link in it leads (a link at the name or a linked
// folder on the way). bwrapArgs binds a path outside the clone only where the sandbox shows it.
export function protectedPaths(clone: string, more: readonly string[] = []): string[] {
  const paths: string[] = [];
  for (const name of [".git", ".claude", ".mcp.json", ...more]) {
    const path = join(clone, name);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    const target = real(path);
    if (target !== clone && existsSync(target)) paths.push(target);
  }
  return paths;
}

export interface GateSandbox {
  readonly bin: string;
  // The home folder as the sandbox sees it, and the folders and files it always hides (state, checkouts, env file).
  readonly home?: string;
  readonly always_hidden?: readonly string[];
  args(request: SandboxRequest, bound?: SandboxBound): string[];
  // Why the sandbox settings of a repo are refused; empty when they are fine.
  check(repo: RepoSandbox): string[];
  // The home folders, relative to the home folder, that the settings of a repo open and that pass the check.
  homeReads?(repo: RepoSandbox): string[];
  // The private copies of the worker's writable home folders that a command of this run used; empty when runs share them.
  runCaches?(runDir: string): RunCache[];
}

export interface SandboxContext {
  home: string;
  state_dir: string;
  env_file: string | null;
  // More files with a secret of the worker, such as the key of an agent.
  secret_files?: string[];
  // Folders to hide as well: XDG_RUNTIME_DIR (sockets of ssh, gpg, D-Bus and podman agents), and the home
  // folder of the account when HOME names another one.
  hidden_dirs?: string[];
  // The database file of a server on the same machine.
  database?: string | null;
  // The workspace root and the user's source checkouts: their remotes can hold tokens.
  workspace_dirs?: string[];
  // Folders under the home folder, relative to it, that the session sandbox shows again (the tool folders of the
  // gate sandbox). The rest of the home folder is hidden from the Bash tool of a session.
  home_read?: string[];
  // Those of home_read that tools write to. Default: DEFAULT_HOME_RW.
  home_cache?: string[];
  bin?: string;
  // The Unix socket of the gate proxy (startGateProxy). Without it, commands with the network use the worker's own.
  net_socket?: string;
  // The socket of the gate proxy for one run (GateProxy.socketFor), so that each run has its own limit. Default: net_socket.
  net_socket_for?: (runDir: string) => string;
  // Closes the socket of a run that ended (GateProxy.release).
  net_release?: (runDir: string) => void;
  // The node program that runs the bridge in the sandbox. Default: the runner's own.
  node?: string;
  // false: the private copies of the writable home folders start empty (no overlay on the worker's folders).
  overlay?: boolean;
}

// The private copies of the worker's writable home folders, inside the run folder. A repo folder name starts with a
// letter or digit, so this name never meets a clone.
export const PRIVATE_HOME_DIR = ".sandbox-home";

// The home folders of the agents that run as a whole in the sandbox (agent-sandbox.ts), inside the run folder.
export const AGENT_HOME_DIR = ".agent-home";

const privateHome = (runDir: string, rel: string) => join(runDir, PRIVATE_HOME_DIR, encodeURIComponent(rel));

export const isDir = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
export const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// Folders that hold programs, their data or other users of the machine, so a sandbox cannot do without them.
const SHARED_FOLDERS = ["/", "/bin", "/dev", "/etc", "/home", "/lib", "/lib64", "/mnt", "/opt", "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/tmp", "/usr", "/var", "/var/lib", "/var/tmp"];

// What to hide of the server's database: its folder, or only its three files when the folder is, or holds, something
// a command needs. The database holds every prompt and who can log in, and a command that writes it controls the server.
export function databaseHiding(ctx: Pick<SandboxContext, "home" | "state_dir" | "database">, tools: readonly string[]): { dir: string | null; files: string[] } {
  if (!ctx.database) return { dir: null, files: [] };
  // The file may not be there yet, and SQLite puts the other two next to the file that a link leads to.
  const path = existsSync(ctx.database) ? real(ctx.database) : join(real(dirname(ctx.database)), basename(ctx.database));
  const dir = dirname(path);
  const needed = [ctx.home, ctx.state_dir, process.execPath, ...tools].map(real);
  if (!SHARED_FOLDERS.includes(dir) && !needed.some((need) => within(dir, need))) return { dir, files: [] };
  return { dir: null, files: [path, `${path}-wal`, `${path}-shm`] };
}

/**
 * What a sandbox hides of the worker, for the home folders it shows (absolute paths). The gate sandbox and the sandbox of
 * an agent both take it from here.
 */
export function workerHiding(ctx: SandboxContext, shown: readonly string[]): Pick<BwrapLayout, "home" | "state_dir" | "hide_late" | "masks" | "hidden_files" | "hidden_dirs"> {
  const home = real(ctx.home);
  const database = databaseHiding(ctx, shown);
  const secretNames = [...HOME_SECRETS, ...readdirSafe(home).filter(isClaudeName)];
  return {
    home,
    state_dir: real(ctx.state_dir),
    hide_late: [...(ctx.workspace_dirs ?? []), database.dir ?? ""].filter((dir) => dir !== "" && isDir(dir)).map(real),
    masks: [...new Set(secretNames)]
      .map((rel) => join(home, rel))
      .filter((path) => existsSync(path))
      .map((path) => ({ path, dir: isDir(path) })),
    hidden_files: [...new Set(["/run/docker.sock", "/var/run/docker.sock", ...(ctx.env_file ? [ctx.env_file] : []), ...(ctx.secret_files ?? []), ...database.files].filter((file) => existsSync(file)).map(real))],
    hidden_dirs: (ctx.hidden_dirs ?? []).filter((dir) => dir !== "" && isDir(dir)).map(real),
  };
}

export function createGateSandbox(settings: SandboxSettings, ctx: SandboxContext): GateSandbox {
  const home = real(ctx.home);
  const bin = ctx.bin ?? "bwrap";
  const perRun = (settings.cache ?? "run") === "run";
  const netSocket = settings.net !== "host" ? ctx.net_socket : undefined;
  const proxyFor = (runDir: string) => (netSocket === undefined ? undefined : { socket: ctx.net_socket_for?.(runDir) ?? netSocket, node: ctx.node ?? process.execPath, relays: settings.gate_allow?.relays ?? [] });
  const database = databaseHiding(ctx, [...settings.home_ro, ...settings.home_rw].map((rel) => join(home, rel)));
  const alwaysHidden = [ctx.state_dir, database.dir ?? "", ...database.files, ...(ctx.workspace_dirs ?? []), ...(ctx.hidden_dirs ?? []), ...(ctx.env_file ? [ctx.env_file] : []), ...(ctx.secret_files ?? [])].filter((dir) => dir !== "").map(real);
  return {
    bin,
    home,
    always_hidden: alwaysHidden,
    check(repo) {
      return repoBinds(repo, home, settings).errors;
    },
    homeReads(repo) {
      const binds = repoBinds(repo, home, settings);
      return [...binds.home_ro, ...binds.home_rw];
    },
    runCaches(runDir) {
      if (!perRun) return [];
      return [...new Set(settings.home_rw)].flatMap((rel) => {
        const upper = join(privateHome(runDir, rel), "upper");
        if (!lstatSync(upper, { throwIfNoEntry: false })?.isDirectory() || real(upper) !== join(real(runDir), PRIVATE_HOME_DIR, encodeURIComponent(rel), "upper")) return [];
        const lower = join(home, rel);
        return [{ rel, upper, lower: ctx.overlay !== false && isDir(lower) ? lower : null }];
      });
    },
    args(request, bound) {
      // Checked again for each command, since a folder can become a link later. A refused entry is not bound.
      const extra = repoBinds(request.repo, home, settings);
      // Existence is checked for each command: a tool cache can appear after the runner started.
      const present = (list: string[]) => [...new Set(list)].filter((rel) => isDir(join(home, rel)));
      const homeRo = present([...settings.home_ro, ...extra.home_ro]).map((rel) => join(home, rel));
      // A repo's writable folders stay shared; so are the worker's own unless each run gets its copy.
      const homeRw = present([...(perRun ? [] : settings.home_rw), ...extra.home_rw]).map((rel) => join(home, rel));
      const warnings: string[] = [];
      const homePrivate = perRun ? privateHomes(request.run_dir, [...new Set(settings.home_rw)], warnings) : [];
      // What the worker opens anyway is no change of the repo: read inside any of its folders, write inside its shared writable ones.
      const fresh = (list: string[], worker: string[]) => present(list).filter((rel) => !worker.some((dir) => within(dir, rel)));
      bound?.({ home_ro: fresh(extra.home_ro, [...settings.home_ro, ...settings.home_rw]), home_rw: fresh(extra.home_rw, perRun ? [] : settings.home_rw) });
      const clone = request.clone ? real(request.clone) : null;
      const netProxy = request.network ? proxyFor(request.run_dir) : undefined;
      return bwrapArgs({
        ...workerHiding(ctx, [...homeRo, ...homeRw, ...homePrivate.map((item) => item.dir)]),
        run_dir: request.run_dir,
        hide_in_run: [SESSION_HOME_DIR, AGENT_HOME_DIR].map((name) => join(request.run_dir, name)).filter(isDir),
        clones: clone ? [clone] : [],
        protect: clone ? protectedPaths(clone, request.protect) : [],
        extra_rw: request.out ? [request.out] : [],
        home_ro: homeRo,
        home_rw: homeRw,
        home_private: homePrivate,
        warnings,
        run_keep: runKeep(request.network && !netProxy),
        network: request.network,
        ...(netProxy ? { net_proxy: netProxy } : {}),
        cwd: request.cwd,
      });
    },
  };

  // Made here, before each command: bwrap needs the folders to exist. A folder the worker does not have starts empty.
  // Two commands of one run at the same time would share the upper and work folders, and the second mount fails
  // with EBUSY; the runner runs the commands of a run one after the other.
  function privateHomes(runDir: string, list: string[], warnings: string[]): PrivateHome[] {
    return list.flatMap((rel) => {
      const base = privateHome(runDir, rel);
      const lower = join(home, rel);
      const item: PrivateHome = { dir: lower, upper: join(base, "upper") };
      if (ctx.overlay !== false && isDir(lower)) {
        item.lower = lower;
        item.work = join(base, "work");
      }
      // A link on the way would make mkdir and bwrap use a folder outside the run; such a folder is not mounted (it stays hidden).
      const steps = [join(runDir, PRIVATE_HOME_DIR), base, item.upper, ...(item.work ? [item.work] : [])];
      const linked = () => steps.some((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true);
      const refuse = () => {
        warnings.push(`~/${rel} is hidden: a folder of its private copy in ${runDir} is a link`);
        return [];
      };
      if (linked()) return refuse();
      for (const dir of [item.upper, ...(item.work ? [item.work] : [])]) {
        try {
          mkdirSync(dir, { recursive: true });
        } catch {
          // bwrap names the missing folder.
        }
      }
      return linked() ? refuse() : [item];
    });
  }
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

const PROBE_TOKEN = "brt-sandbox-ok";
const PROBE_LIMITS = { run_ms: 10_000, close_ms: SANDBOX_CLOSE_MS };

export type ProbeResult = { ok: true } | { ok: false; error: string };

// bwrap returns only when the sandbox is gone, which can take long on a busy disk (see limitSandboxed). So the command
// has run_ms to print its token, and bwrap then has close_ms to return with its exit status.
function runProbe(bin: string, args: string[], limits: typeof PROBE_LIMITS): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env: sandboxEnv(process.env), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let ran = false;
    const done = (result: ProbeResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    const stop = () => {
      child.kill("SIGKILL");
      // Not awaited: a process that waits for the disk does not die at once.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      done({ ok: false, error: ran ? `${bin} ran its command but did not return within ${limits.close_ms / 1000} s after it` : `${bin} did not run its command within ${limits.run_ms / 1000} s` });
    };
    let timer = setTimeout(stop, limits.run_ms);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (ran || !stdout.includes(PROBE_TOKEN)) return;
      ran = true;
      clearTimeout(timer);
      timer = setTimeout(stop, limits.close_ms);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (err) => done({ ok: false, error: `${bin} could not start: ${err.message}` }));
    child.on("close", (status, signal) => {
      if (status === 0 && ran) return done({ ok: true });
      const detail = (stderr || stdout).trim().split("\n").slice(-2).join(" ");
      done({ ok: false, error: `${bin} exited with ${status ?? signal}: ${detail || "no output"}` });
    });
  });
}

// Runs a trivial command under the real argument set. Fails when bwrap is missing or user namespaces are off, when
// an overlay on a writable home folder cannot be made, and, with the network, when the bridge cannot start.
export async function probeSandbox(sandbox: GateSandbox, stateDir: string, network = false, limits = PROBE_LIMITS): Promise<ProbeResult> {
  // A folder of its own: two probes at the same time (a doctor beside the runner) cannot mount one overlay folder twice.
  mkdirSync(stateDir, { recursive: true });
  removeOldProbes(stateDir);
  const dir = mkdtempSync(join(stateDir, PROBE_DIR));
  const result = await runProbe(sandbox.bin, [...sandbox.args({ run_dir: dir, cwd: dir, network }), "bash", "-c", `echo ${PROBE_TOKEN}`], limits);
  try {
    removeTree(dir);
  } catch {
    // Left for a later probe.
  }
  return result;
}

const PROBE_DIR = "sandbox-probe-";
// Far longer than a probe can take.
const OLD_PROBE_MS = 60 * 60_000;

function removeOldProbes(stateDir: string): void {
  for (const name of readdirSafe(stateDir)) {
    if (!name.startsWith(PROBE_DIR)) continue;
    const dir = join(stateDir, name);
    try {
      if (Date.now() - lstatSync(dir).mtimeMs > OLD_PROBE_MS) removeTree(dir);
    } catch {
      // Another process removes it now.
    }
  }
}

export function onPath(name: string, path: string | undefined = process.env.PATH): boolean {
  return (path ?? "").split(delimiter).some((dir) => dir !== "" && existsSync(join(dir, name)));
}

export interface ResolvedSandbox {
  context: SandboxContext;
  gates: GateSandbox | null;
  // Claude Code's own sandbox for the Bash tool of run sessions. Needs bwrap and socat on Linux.
  sessions: boolean;
  gate_network: boolean;
  // How commands with the network reach it: through the gate proxy, or in the worker's own network namespace.
  net?: SandboxNet;
  // true: the worker asked for the proxy and uses its own network because the proxy or the bridge did not work.
  net_fallback?: boolean;
  // The worker's writable home folders: a copy per run on top of the worker's (overlay), an empty folder per run, or shared.
  cache?: "overlay" | "empty" | "shared";
  // What BRT_SANDBOX_GATE_ALLOW opens besides the public internet, one text per entry. Absent: nothing.
  gate_allow?: string[];
  // Why a layer is off, for the start log.
  notes: string[];
}

// fix is made only for a message: a healthy runner does not need what it reads.
interface ApparmorCheck {
  session_error: string | null;
  fix: () => string;
}

export interface ResolveDeps {
  probe?: (sandbox: GateSandbox, stateDir: string, network?: boolean) => ProbeResult | Promise<ProbeResult>;
  has?: (name: string) => boolean;
  // Why the gate proxy cannot read the worker's own addresses; null: it can.
  local?: () => string | null;
  // On Ubuntu with its AppArmor rule: why the sandbox of a session cannot start a command. null: it can, or no such rule.
  apparmor?: () => ApparmorCheck | null;
}

function ubuntuApparmor(): ApparmorCheck | null {
  return apparmorRestricts() ? { session_error: sessionSandboxError(), fix: () => apparmorFix() } : null;
}

function withoutSocket(ctx: SandboxContext): SandboxContext {
  const copy = { ...ctx };
  delete copy.net_socket;
  delete copy.net_socket_for;
  delete copy.net_release;
  return copy;
}

// Throws unless BRT_SANDBOX=auto or off when a layer is missing. auto and off are explicit; both are logged.
export async function resolveSandbox(settings: SandboxSettings, ctx: SandboxContext, deps: ResolveDeps = {}): Promise<ResolvedSandbox> {
  if (settings.mode === "off") {
    return {
      context: ctx,
      gates: null,
      sessions: false,
      gate_network: settings.gate_network,
      notes: ["BRT_SANDBOX=off: sandbox turned off; setup, gates and session Bash run unsandboxed as the runner's user"],
    };
  }
  const probe = deps.probe ?? probeSandbox;
  const early: string[] = [];
  let context = ctx;
  let sandbox = createGateSandbox(settings, context);
  let probed = await probe(sandbox, ctx.state_dir);
  let cache: ResolvedSandbox["cache"] = (settings.cache ?? "run") === "shared" ? "shared" : "overlay";
  if (!probed.ok && cache === "overlay") {
    const plain = createGateSandbox(settings, { ...context, overlay: false });
    const again = await probe(plain, ctx.state_dir);
    if (again.ok) {
      context = { ...context, overlay: false };
      sandbox = plain;
      cache = "empty";
      early.push(`the writable home folders cannot be overlaid here (${probed.error}), so each run starts with empty ones (BRT_SANDBOX_CACHE=shared shares them instead)`);
    }
    // Without an overlay the sandbox needs less, so what fails there is the cause.
    probed = again;
  }
  const apparmor = (deps.apparmor ?? ubuntuApparmor)();
  const blocked = apparmor?.session_error ?? null;
  if (!probed.ok) {
    if (settings.mode !== "auto") {
      throw new Error(
        `BRT_SANDBOX=require, but the gate sandbox does not work on this host: ${probed.error}. The runner refuses to start (this is the default). ${
          apparmor && blocked !== null ? apparmor.fix() : "Install bubblewrap and allow unprivileged user namespaces. Set BRT_SANDBOX=off to run with no sandbox, or BRT_SANDBOX=auto to start anyway and use whatever works on this host (the start log warns, and setup and gates may run unsandboxed)"
        }`,
      );
    }
    return {
      context: ctx,
      gates: null,
      sessions: false,
      gate_network: settings.gate_network,
      notes: [`BRT_SANDBOX=auto, degraded: the gate sandbox is off (${probed.error}), so setup and gates run unsandboxed as the runner's user`],
    };
  }
  const has = deps.has ?? ((name: string) => onPath(name));
  const socat = has("socat");
  if (!socat && settings.mode !== "auto") {
    throw new Error(
      "BRT_SANDBOX=require needs both sandbox layers, but socat is not installed, so Claude Code cannot sandbox the Bash tool of sessions. The runner refuses to start (this is the default). Install the package socat. Set BRT_SANDBOX=off to run with no sandbox, or BRT_SANDBOX=auto to start anyway (sessions then run Bash outside any sandbox; the start log warns)",
    );
  }
  if (socat && blocked !== null && settings.mode !== "auto") {
    throw new Error(`BRT_SANDBOX=require, but the sandbox of sessions does not work on this host, so every command of a run would fail: ${blocked}. The runner refuses to start (this is the default). ${apparmor?.fix()}`);
  }
  const sessions = socat && blocked === null;
  let net: SandboxNet = settings.net ?? "proxy";
  let fallback = false;
  if (net === "proxy") {
    const local = (deps.local ?? localAddressError)();
    const bridged =
      ctx.net_socket === undefined
        ? { ok: false as const, error: "the gate proxy did not start" }
        : local !== null
          ? { ok: false as const, error: `the gate proxy cannot read the worker's own addresses: ${local}` }
          : await probe(sandbox, ctx.state_dir, true);
    if (!bridged.ok) {
      if (settings.mode !== "auto") {
        throw new Error(
          `BRT_SANDBOX=require, but gate commands cannot get the network without the worker's loopback: ${bridged.error}. The runner refuses to start (this is the default). Fix the gate proxy, or set BRT_SANDBOX_NET=host to use this machine's network (loopback and private addresses included; the start log warns), or BRT_SANDBOX=auto to start anyway`,
        );
      }
      net = "host";
      fallback = true;
      early.push(`BRT_SANDBOX=auto, degraded: gate commands with the network reach the worker's loopback services: ${bridged.error}`);
    }
  }
  if (net === "host" && !fallback) {
    early.push("BRT_SANDBOX_NET=host: setup and gates use this machine's network, so they can reach its loopback services and its private network");
  }
  if (net === "host" && context.net_socket !== undefined) {
    context = withoutSocket(context);
    sandbox = createGateSandbox(settings, context);
  }
  const opened = net === "proxy" && settings.gate_allow ? gateAllowTexts(settings.gate_allow) : [];
  const notes = sessions
    ? [...early]
    : [...early, `BRT_SANDBOX=auto, degraded: ${socat ? `the sandbox of sessions does not start (${blocked})` : "socat is not installed"}, so sessions on this worker run the gate commands with their Bash tool outside any sandbox`];
  return { context, gates: sandbox, sessions, gate_network: settings.gate_network, net, ...(fallback ? { net_fallback: true } : {}), ...(opened.length > 0 ? { gate_allow: opened } : {}), cache, notes };
}

// What a repo's settings change in the gate sandbox, for the evidence pack. undefined: nothing.
export function repoSandboxOpened(repo: RepoSandbox | undefined, workerNetwork: boolean): SandboxOpened | undefined {
  const opened: SandboxOpened = { home_ro: repo?.home_ro ?? [], home_rw: repo?.home_rw ?? [], network_off: repo?.network === false && workerNetwork };
  return opened.home_ro.length > 0 || opened.home_rw.length > 0 || opened.network_off ? opened : undefined;
}

// How the gate sandbox reaches the network and the caches, for the hello and the gate round report.
export function gateSandboxMode(sandbox: ResolvedSandbox | null | undefined): { gate_net?: GateNet; gate_net_fallback?: boolean; gate_cache?: GateCache; gate_allow?: string[] } {
  if (!sandbox?.gates) return {};
  return {
    ...(sandbox.net ? { gate_net: sandbox.net } : {}),
    ...(sandbox.net_fallback ? { gate_net_fallback: true } : {}),
    ...(sandbox.cache ? { gate_cache: sandbox.cache } : {}),
    ...(sandbox.gate_allow ? { gate_allow: sandbox.gate_allow } : {}),
  };
}

export function describeSandboxOpened(opened: SandboxOpened): string {
  const parts: string[] = [];
  const paths = (list: string[]) => list.map((rel) => `~/${rel}`).join(", ");
  if (opened.home_ro.length > 0) parts.push(`read-only ${paths(opened.home_ro)}`);
  if (opened.home_rw.length > 0) parts.push(`writable ${paths(opened.home_rw)}`);
  if (opened.network_off) parts.push("no network for gates");
  return parts.join("; ");
}
