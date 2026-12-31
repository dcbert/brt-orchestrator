// A worker without Docker on Ubuntu 24.04 or later. Its AppArmor lets no program without a profile use a user namespace
// with rights, and its own profile for /usr/bin/bwrap takes the rights away inside the sandbox. The gate sandbox can
// then start, while every command of a session fails in the second namespace that Claude Code makes.
// deploy/install-runner.sh runs this file too, before npm ci: it imports nothing but Node.
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";

const SWITCH = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const OWN_GROUP = "brt-bwrap";

export interface Host {
  path: string;
  // The place that deploy/brt-bwrap.apparmor names.
  wrapper: string;
  // The bubblewrap that deploy/brt-bwrap starts.
  system: string;
  // The checkout with deploy/.
  root: string;
  user: string;
  // The primary group of the user. own: nobody else is in it, as far as this machine knows.
  group: { name: string; own: boolean };
  // Who counts as root, for tests.
  uid: number;
}

export function apparmorRestricts(file = SWITCH): boolean {
  // The worker image has its own profile (deploy/brt-runner.apparmor), and its preflight names it.
  if (existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return false;
  try {
    return readFileSync(file, "utf8").trim() === "1";
  } catch {
    return false;
  }
}

function said(command: string, ...args: string[]): string | null {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, killSignal: "SIGKILL" }).trim();
  } catch {
    return null;
  }
}

// A group with the name of its user and with nobody else in it. Any other one can be the group of all colleagues, and a
// directory service does not always list its members, so the name counts as well.
export function isOwnGroup(user: string, name: string, group: string | null, passwd: string | null): boolean {
  if (name !== user || group === null || passwd === null) return false;
  const [, , gid, members = ""] = group.split(":");
  const others = passwd.split("\n").filter((line) => line.split(":")[3] === gid && line.split(":")[0] !== user);
  return others.length === 0 && members.split(",").every((member) => member === "" || member === user);
}

function thisHost(): Host {
  const user = said("id", "-un") ?? String(process.getuid?.());
  const name = said("id", "-gn");
  return {
    path: process.env.PATH ?? "",
    wrapper: "/usr/local/bin/bwrap",
    system: "/usr/bin/bwrap",
    root: resolve(import.meta.dirname, "../../../.."),
    user,
    group: { name: name ?? String(process.getgid?.()), own: name !== null && isOwnGroup(user, name, said("getent", "group", name), said("getent", "passwd")) },
    uid: 0,
  };
}

const rootOnly = (path: string, uid: number): boolean => {
  const stat = statSync(path);
  return stat.uid === uid && (stat.mode & 0o022) === 0;
};

// The bwrap that Claude Code starts (measured with 2.1.346): the first one in the PATH that only root can change, and
// whose folder only root can change. It passes over any other one without a word.
export function sessionBwrap(path = process.env.PATH ?? "", uid = 0): { file: string | null; passed_over: string[] } {
  const passedOver: string[] = [];
  for (const dir of path.split(delimiter).filter((entry) => entry !== "")) {
    const file = join(dir, "bwrap");
    try {
      accessSync(file, constants.R_OK | constants.X_OK);
      if (rootOnly(dir, uid) && rootOnly(file, uid)) return { file, passed_over: passedOver };
      passedOver.push(file);
    } catch {
      // Not there, or for another user.
    }
  }
  return { file: null, passed_over: passedOver };
}

// Why Claude Code's sandbox cannot start a command here, or null. It makes a user namespace inside that of bwrap.
export function sessionSandboxError(bwrap = sessionBwrap().file, timeout = 20_000): string | null {
  if (bwrap === null) return "there is no bwrap in the PATH that only root can change";
  const inner = ["unshare", "--user", "--map-root-user", "true"];
  const args = ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-user", "--unshare-pid", ...inner];
  const result = spawnSync(bwrap, args, { encoding: "utf8", timeout, killSignal: "SIGKILL" });
  if (result.error === undefined && result.status === 0) return null;
  return `${bwrap}: ${(result.error?.message || result.stderr || "no output").trim().split("\n").at(-1)}`;
}

type Wrapper = { state: "missing" | "ours" | "closed" } | { state: "unreadable"; group: string } | { state: "open"; to: string };

// closed: only root and a group of the runner's user alone can start it, so the profile opens nothing for other users.
function wrapperState(host: Host): Wrapper {
  const { wrapper } = host;
  if (!existsSync(wrapper)) return { state: "missing" };
  const group = said("stat", "-L", "-c", "%G", wrapper) ?? "?";
  try {
    accessSync(wrapper, constants.R_OK | constants.X_OK);
  } catch {
    return { state: "unreadable", group };
  }
  if ((statSync(wrapper).mode & 0o007) === 0) {
    const alone = group === OWN_GROUP || (host.group.own && group === host.group.name);
    return rootOnly(wrapper, host.uid) && alone ? { state: "closed" } : { state: "open", to: `the group ${group}` };
  }
  return readFileSync(wrapper).equals(readFileSync(join(host.root, "deploy/brt-bwrap"))) ? { state: "ours" } : { state: "open", to: "every user of this machine" };
}

// What an administrator has to do, for a host where sessionSandboxError() gave an error.
export function apparmorFix(host: Host = thisHost()): string {
  const { wrapper, group, user } = host;
  const quoted = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
  const list = (commands: string[]) => commands.map((command) => `  ${command}`);
  const file = (name: string) => quoted(join(host.root, "deploy", name));
  const ownUser = `Or give the runner a user of its own: ${file("install-runner.sh")} --system prints the steps. Or use the worker in Docker: docs/guides/docker.md`;
  const newLogin = `log out everywhere and in again. With linger on, that is not enough for the service: restart the machine (or run: loginctl terminate-user ${quoted(user)}).`;
  if (!existsSync(host.system)) {
    return ["Bubblewrap is not installed: there is no " + host.system + ". Run this command as an administrator, then try again:", "  sudo apt-get install bubblewrap socat"].join("\n");
  }
  const found = wrapperState(host);
  if (found.state === "unreadable") {
    const login = `If ${user} was added to the group just now, ${newLogin}`;
    const lines = [
      `${wrapper} belongs to the group ${found.group}, and the user ${user} cannot read it. It is probably for another runner: a machine has one user for its runner without Docker. Run the runner as that user, or use the worker in Docker: docs/guides/docker.md`,
    ];
    return (found.group === OWN_GROUP ? [login, ...lines] : [...lines, login]).join("\n");
  }
  if (found.state === "open") {
    return [
      `${wrapper} is there already, and it is open to ${found.to}. A profile for it would switch the AppArmor rule of Ubuntu off for all of them, so there is no command for that here. Move the file away, then try again:`,
      `  sudo mv ${wrapper} ${wrapper}.old`,
    ].join("\n");
  }
  const { file: chosen, passed_over } = sessionBwrap(host.path, host.uid);
  if (found.state === "closed" && chosen !== null && chosen !== wrapper && rootOnly(dirname(wrapper), host.uid)) {
    return `The PATH of the runner finds ${chosen} before ${wrapper}, or does not have ${dirname(wrapper)}. Put ${dirname(wrapper)} first in the PATH, then run deploy/install-runner.sh again: the service takes the PATH from there.`;
  }
  const lines = ["AppArmor of this Ubuntu stops the sandbox."];
  const others = passed_over.filter((path) => path !== wrapper);
  if (others.length > 0) lines.push(`In the way: Claude Code passes over ${others.join(", ")}, because others than root can change the file or its folder. Take it out of the PATH of the runner.`);
  // The folder and the script come first: with the profile, nobody else may be able to start or replace the file.
  const commands: string[] = [];
  try {
    if (!rootOnly(dirname(wrapper), host.uid)) commands.push(`sudo chown root:root ${dirname(wrapper)} && sudo chmod 755 ${dirname(wrapper)}   # Claude Code uses no program from a folder that others can change`);
  } catch {
    commands.push(`sudo install -d -m 755 ${dirname(wrapper)}`);
  }
  const profile = [`sudo install -m 644 ${file("brt-bwrap.apparmor")} /etc/apparmor.d/brt-bwrap`, "sudo apparmor_parser -r -W /etc/apparmor.d/brt-bwrap"];
  const script = (name: string) => `sudo install -o root -g ${quoted(name)} -m 750 ${file("brt-bwrap")} ${wrapper}`;
  if (found.state === "closed") commands.push(...profile);
  else if (group.own) {
    lines.push(`These commands let the group ${group.name}, which has only ${user} in it, start a bubblewrap with a profile of its own.`);
    commands.push(script(group.name), ...profile);
  } else {
    lines.push(`The group ${group.name} of ${user} can have other people in it, so these commands make the group ${OWN_GROUP} for ${user}, which can start a bubblewrap with a profile of its own.`);
    commands.push(`getent group ${OWN_GROUP} || sudo groupadd --system ${OWN_GROUP}`, `sudo usermod -aG ${OWN_GROUP} ${quoted(user)}`, script(OWN_GROUP), ...profile);
  }
  lines.push(
    `Every program of ${user} can then use it, also one that starts bwrap for another purpose. On a computer that you also work on, give the runner a user of its own instead.`,
    "Run the commands as an administrator, then try again:",
    ...list(commands),
  );
  if (found.state !== "closed" && !group.own) lines.push(`So that the new group counts, ${newLogin}`);
  lines.push(ownUser, 'What this opens, and how to undo it: docs/guides/add-a-worker.md, "Ubuntu"');
  return lines.join("\n");
}
