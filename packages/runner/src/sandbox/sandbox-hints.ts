import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, opendirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import type { SandboxHint, SandboxSetting } from "@brt/protocol";
import { limitSandboxed } from "./command-limit.ts";
import { HOME_SECRETS, REPO_SECRETS, sandboxEnv, type GateSandbox, type SandboxRequest } from "./sandbox.ts";

export const MAX_PATH_HINTS = 5;
export const MAX_HOST_HINTS = 3;
const MAX_TARGET = 200;
// The host patterns take time that grows with the square of the line length; a gate can print one long line.
const MAX_LINE = 1_000;
const PROBE_TIMEOUT_MS = 10_000;
// How much of a folder the runner looks through for login files before it offers to open the folder.
const WALK_DEPTH = 4;
const WALK_ENTRIES = 2_000;

const DENIED = /read-only file system|\bEROFS\b|permission denied|\bEACCES\b|\bEPERM\b|operation not permitted/i;
const MISSING = /no such file or directory|\bENOENT\b/i;
const READ_ONLY_TEXT = /read-only file system|\bEROFS\b/i;
const PATH_TOKEN = /(?:^|[\s'"`(=[,])((?:~\/|\/)[^\s'"`()[\]:,;]*)/g;
// Only plain path characters: a path with other characters (spaces, quotes, control or look-alike characters) is
// not used at all.
const SAFE_PATH = /^[\w.@+=~/-]+$/;

const NET_ERROR = /\bENOTFOUND\b|\bEAI_AGAIN\b|\bENETUNREACH\b|could not resolve host|temporary failure in name resolution|name or service not known|network is unreachable|failed to resolve/i;
const HOST_PATTERNS = [
  /getaddrinfo (?:ENOTFOUND|EAI_AGAIN) ([^\s'"`,;)]+)/g,
  /could not resolve host:? ([^\s'"`,;)]+)/gi,
  /failed to resolve ['"]?([^\s'"`,;)]+)/gi,
  /host=['"]([^\s'"`,;)]+)/g,
  /connect ENETUNREACH ([^\s'"`,;)]+)/g,
  /([^\s'"`,;:()]+): (?:temporary failure in name resolution|name or service not known)/gi,
];
const HOST = /^(?=.*[A-Za-z0-9])[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/;

// Folders of the home folder that a hint names as a whole and never offers to open: the logins of the sandbox
// lists, and key stores and browser profiles.
const SEALED = [...HOME_SECRETS, ...REPO_SECRETS, ".password-store", ".gnupg", ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware"];
// File and folder names that often hold a login. A folder that holds one, at any depth the walk reaches, is not offered.
const SECRET_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".password-store",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".docker",
  ".aws",
  ".kube",
  ".gitconfig",
  ".env",
  ".vault-token",
  "credentials",
  "credentials.toml",
  "settings.xml",
  "settings-security.xml",
  "gradle.properties",
  "keyrings",
  "hosts.yml",
  "token",
  "stored_tokens",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "Cookies",
  "Login Data",
  "logins.json",
  "key4.db",
]);
// Name patterns that often hold a login or a key: *.pem, *.key, .env.*, id_*, credentials*, *.tfstate.
const SECRET_PATTERN = /\.pem$|\.key$|^\.env\.|^id_|^credentials|\.tfstate$|^\.claude/;
const secretName = (name: string): boolean => SECRET_NAMES.has(name) || SECRET_PATTERN.test(name);

const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

export interface PathCandidate {
  path: string;
  // The line said write access was refused (EROFS, EACCES, EPERM), not only that the path is missing.
  denied: boolean;
  read_only: boolean;
}

export interface Candidates {
  paths: PathCandidate[];
  // null: no network error in the output. Otherwise the hosts it names, maybe none.
  hosts: string[] | null;
}

/**
 * The paths and hosts that error lines of a gate's output name. The output is untrusted text: this only picks
 * what the runner then checks itself. Paths are absolute and normalised; the last ones win, since the error
 * that stopped a command is usually near its end.
 */
export function findCandidates(output: string, home: string | undefined): Candidates {
  const found = new Map<string, PathCandidate>();
  let netLines: string[] = [];
  for (const full of output.split("\n")) {
    const line = full.slice(0, MAX_LINE);
    if (NET_ERROR.test(line)) netLines.push(line);
    const denied = DENIED.test(line);
    if (!denied && !MISSING.test(line)) continue;
    for (const match of line.matchAll(PATH_TOKEN)) {
      let raw = (match[1] ?? "").replace(/[.]+$/, "");
      if (raw.startsWith("~/")) {
        if (home === undefined) continue;
        raw = join(home, raw.slice(2));
      }
      if (raw.length > MAX_TARGET || !SAFE_PATH.test(raw)) continue;
      const path = normalize(raw).replace(/\/+$/, "");
      if (path === "" || !isAbsolute(path)) continue;
      const before = found.get(path);
      found.delete(path);
      found.set(path, { path, denied: denied || before?.denied === true, read_only: READ_ONLY_TEXT.test(line) || before?.read_only === true });
    }
  }
  netLines = netLines.slice(-50);
  const hosts = new Set<string>();
  for (const line of netLines) {
    for (const pattern of HOST_PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        const host = (match[1] ?? "").replace(/^\[|\]$/g, "").replace(/\.$/, "");
        if (HOST.test(host)) hosts.add(host.toLowerCase());
      }
    }
  }
  return { paths: [...found.values()].slice(-MAX_PATH_HINTS), hosts: netLines.length === 0 ? null : [...hosts].slice(-MAX_HOST_HINTS) };
}

export interface ProbeAnswer {
  exists: boolean;
  writable: boolean;
}

export type SandboxProbe = (paths: string[]) => Promise<ProbeAnswer[] | null>;

const PROBE_SCRIPT = 'for p in "$@"; do r=-; [ -e "$p" ] && r=e; [ -w "$p" ] && r="${r}w"; printf "%s\\n" "$r"; done';

// Runs `test -e` and `test -w` for each path inside the same sandbox as the gate, from the run folder (the gate
// can remove its own folder). The paths are arguments, never shell text. null when the probe could not run.
export function sandboxProbe(sandbox: GateSandbox, request: SandboxRequest): SandboxProbe {
  return (paths) =>
    new Promise((resolve) => {
      if (paths.length === 0) return resolve([]);
      try {
        const args = [...sandbox.args({ ...request, cwd: request.run_dir }), "bash", "-c", PROBE_SCRIPT, "brt-probe", ...paths];
        const child = execFile(sandbox.bin, args, { encoding: "utf8", env: sandboxEnv(process.env), cwd: request.run_dir }, (err, stdout) => {
          cancelLimit();
          const lines = String(stdout ?? "").split("\n").slice(0, -1);
          if (err || lines.length !== paths.length) return resolve(null);
          resolve(lines.map((line) => ({ exists: line.startsWith("e"), writable: line.endsWith("w") })));
        });
        const cancelLimit = limitSandboxed(child.pid, PROBE_TIMEOUT_MS, () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.kill();
        });
      } catch {
        resolve(null);
      }
    });
}

const hostWritable = (path: string): boolean => {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const isDir = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
};

// The path itself when it exists on the worker, else the nearest folder above it that exists.
function existingOnHost(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const up = dirname(current);
    if (up === current) return current;
    current = up;
  }
  return current;
}

// The path with the links of its existing part resolved, as the sandbox would follow them.
function resolved(path: string): string {
  const existing = existingOnHost(path);
  try {
    return join(realpathSync(existing), relative(existing, path));
  } catch {
    return path;
  }
}

export interface HintContext {
  sandbox: Pick<GateSandbox, "check" | "home" | "always_hidden">;
  request: SandboxRequest;
  // false: the gate ran without the network.
  network: boolean;
  // The worker's own switch, BRT_SANDBOX_GATE_NET.
  worker_network: boolean;
  probe: SandboxProbe;
}

const shown = (path: string, home: string | undefined): string => (home !== undefined && within(home, path) && path !== home ? `~/${relative(home, path)}` : path);

// The folder the runner always hides that holds the path, or null. Folders of the run itself are not counted.
function sealedFolder(ctx: HintContext, path: string): string | null {
  const { home } = ctx.sandbox;
  if (within(ctx.request.run_dir, path)) return null;
  if (home !== undefined && within(home, path) && path !== home) {
    const rel = relative(home, path);
    const top = rel.split("/")[0] ?? "";
    if (top.startsWith(".claude")) return join(home, top);
    const entry = SEALED.find((name) => within(name, rel));
    if (entry !== undefined) return join(home, entry);
  }
  return (ctx.sandbox.always_hidden ?? []).find((dir) => within(dir, path)) ?? null;
}

// A known login name inside the folder, "too large" when the walk stops at its limit, or null. The folder is read
// entry by entry, so the walk stops at WALK_ENTRIES also inside one very large folder.
export function secretInside(folder: string, limit = WALK_ENTRIES): string | null {
  let seen = 0;
  let level = [folder];
  for (let depth = 0; depth <= WALK_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const path of level) {
      let dir;
      try {
        dir = opendirSync(path);
      } catch {
        continue;
      }
      try {
        for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
          seen += 1;
          if (seen > limit) return "too large";
          if (secretName(entry.name)) return relative(folder, join(path, entry.name));
          if (entry.isDirectory()) next.push(join(path, entry.name));
        }
      } catch {
        // An entry that cannot be read ends this folder.
      } finally {
        dir.closeSync();
      }
    }
    level = next;
  }
  return null;
}

function folderSetting(ctx: HintContext, kind: "hidden" | "read_only", target: string): Pick<SandboxHint, "settings" | "no_setting"> {
  const { home } = ctx.sandbox;
  const { request } = ctx;
  const none = (why: string) => ({ settings: [], no_setting: why });
  if (kind === "read_only" && request.clone !== undefined && within(request.clone, target)) {
    return none("the runner keeps .git, .claude and .mcp.json of the clone read-only for gate code; no setting opens them");
  }
  if (kind === "read_only" && within(request.run_dir, target)) return none("in the run folder only the clone and $BRT_OUT are writable; no setting opens more");
  if (home === undefined || !within(home, target) || target === home) {
    return none(kind === "hidden" ? "the runner always hides this path from gate code; no setting opens it" : "outside the home folder the sandbox is read-only, except the clone, $BRT_OUT and /tmp; no setting opens it");
  }
  const folder = isDir(target) ? target : dirname(target);
  if (folder === home) return none("the sandbox settings open folders, not single files in the home folder");
  let rel = relative(home, folder);
  if (!rel.includes("/")) return none(`~/${rel} is a whole folder at the top of the home folder, too wide to open; name a smaller folder inside it`);
  if (within(".config", rel)) return none("programs keep their settings and logins in ~/.config, so the runner does not offer to open a folder there");
  let moveFrom: string | undefined;
  if (kind === "read_only") {
    const listed = (request.repo?.home_ro ?? []).find((entry) => within(join(home, entry), folder));
    if (listed !== undefined) {
      rel = normalize(listed).replace(/\/+$/, "");
      moveFrom = "sandbox.home_ro";
    }
  }
  const name = kind === "hidden" ? "home_ro" : "home_rw";
  const errors = ctx.sandbox.check(kind === "hidden" ? { home_ro: [rel] } : { home_rw: [rel] });
  if (errors.length > 0) return none(errors.join("; "));
  const secret = secretInside(join(home, rel));
  if (secret === "too large") return none(`~/${rel} is too large for the runner to look through for logins; name a smaller folder inside it`);
  if (secret !== null) return none(`~/${rel} holds ${secret}, which often holds a login`);
  const setting: SandboxSetting = { where: "gates.json", name: `sandbox.${name}`, value: rel };
  if (moveFrom !== undefined) setting.move_from = moveFrom;
  return { settings: [setting] };
}

const OUTSIDE = "the runner did not check it; outside the home folder the sandbox is read-only, except the clone, $BRT_OUT and /tmp; no setting opens it";
const SEALED_TEXT = "the runner always hides this folder from gate code (a login, or the runner's own files); no setting opens it";
const GUESS_TEXT = "the runner could not check it, so no setting is offered";

/**
 * Hints for a gate that did not pass in the gate sandbox. Only paths in the home folder and the run folder are
 * looked at on the worker, so a hanging mount elsewhere is never touched. A path in a folder that the runner
 * always hides names only that folder, the same whether the file exists or not. Any other path counts only when
 * the runner's own check finds the denial: it exists on the worker and is missing in the sandbox (hidden), or
 * the folder is writable on the worker and not in the sandbox, after a write error (read_only). When the check
 * cannot run, the hints come from the error text alone, say "guess" and offer no setting.
 */
export async function sandboxHints(output: string, ctx: HintContext): Promise<SandboxHint[]> {
  const { home } = ctx.sandbox;
  const candidates = findCandidates(output, home);
  const hints: SandboxHint[] = [];
  const done = new Set<string>();
  const add = (key: string, hint: SandboxHint) => {
    if (done.has(key)) return;
    done.add(key);
    hints.push(hint);
  };
  const inReach = (path: string) => (home !== undefined && within(home, path) && path !== home) || within(ctx.request.run_dir, path);
  const open: { candidate: PathCandidate; target: string }[] = [];
  for (const candidate of candidates.paths) {
    if (!inReach(candidate.path)) {
      if (candidate.read_only && !within("/proc", candidate.path)) add(candidate.path, { kind: "read_only", certainty: "guess", target: candidate.path, settings: [], no_setting: OUTSIDE });
      continue;
    }
    const real = resolved(candidate.path);
    const sealed = sealedFolder(ctx, candidate.path) ?? sealedFolder(ctx, real);
    if (sealed !== null) {
      add(sealed, { kind: "hidden", certainty: "rule", target: shown(sealed, home), settings: [], no_setting: SEALED_TEXT });
      continue;
    }
    if (!inReach(real)) continue;
    const target = existingOnHost(real);
    if (target === home || !inReach(target)) continue;
    open.push({ candidate: { ...candidate, path: real }, target });
  }
  const targets = [...new Set(open.map((item) => item.target))];
  const answers = targets.length > 0 ? await ctx.probe(targets) : [];
  for (const { candidate, target } of open) {
    if (answers === null) {
      if (candidate.read_only) add(candidate.path, { kind: "read_only", certainty: "guess", target: shown(candidate.path, home), settings: [], no_setting: GUESS_TEXT });
      else if (!within(ctx.request.run_dir, candidate.path)) add(candidate.path, { kind: "hidden", certainty: "guess", target: shown(candidate.path, home), settings: [], no_setting: GUESS_TEXT });
      continue;
    }
    const answer = answers[targets.indexOf(target)];
    if (answer === undefined) continue;
    let kind: "hidden" | "read_only" | null = null;
    if (!answer.exists) kind = "hidden";
    else if (candidate.denied && !answer.writable && hostWritable(target)) kind = "read_only";
    if (kind === null) continue;
    add(target, { kind, certainty: "checked", target: shown(target, home), ...folderSetting(ctx, kind, target) });
  }
  if (!ctx.network && candidates.hosts !== null) {
    const settings: SandboxSetting[] = [];
    if (!ctx.worker_network) settings.push({ where: "worker", name: "BRT_SANDBOX_GATE_NET", value: "1" });
    if (ctx.request.repo?.network === false) settings.push({ where: "gates.json", name: "sandbox.network", value: "true" });
    const base = { kind: "no_network" as const, certainty: "checked" as const, settings };
    if (candidates.hosts.length === 0) hints.push(base);
    for (const host of candidates.hosts) hints.push({ ...base, target: host });
  }
  return hints;
}

export const NOT_ON_BASE = "the base commit did not name it, so the runner offers no setting: the name comes from output that the code of this run can print";

export const hintKeys = (hints: readonly SandboxHint[]): string[] => hints.map((hint) => `${hint.kind}\t${hint.target ?? ""}`);

// A hint of a round after the baseline keeps its settings only when round 0 of the same gate had the same kind and target.
export function withoutUnbackedSettings(hints: readonly SandboxHint[], baseline: readonly string[]): SandboxHint[] {
  const base = new Set(baseline);
  return hints.map((hint) => (hint.settings.length === 0 || base.has(hintKeys([hint])[0] ?? "") ? hint : { ...hint, settings: [], no_setting: NOT_ON_BASE }));
}
