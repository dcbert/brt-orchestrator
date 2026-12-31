import { existsSync } from "node:fs";
import { inspect, parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { EnrolMachineRequest, allowInsecureWs, INSECURE_SOCKET_NOTE, plaintextBindNote, suggestedHubUrl, brtCommand, inCompose } from "@brt/protocol";
import { z } from "zod";
import { BY_COMMAND, accessUser } from "./access/access-log.ts";
import { parseTrustedProxies, rotateUiToken, type AuthOptions } from "./access/auth.ts";
import { DatabasePathError, databaseWarnings } from "./store/db-files.ts";
import { AFTER_RESTORE, accessLogText, leftBehind, restoredState } from "./access/left-behind.ts";
import { enrolLocalWorker, type LocalWorkerState } from "./access/local-worker.ts";
import { MachineExistsError, UnknownMachineError, changeMachine, enrolMachine, newMachineToken } from "./access/machines.ts";
import { StartRefusedError, createServer } from "./http/server.ts";
import { Store } from "./store/store.ts";
import { serverLog } from "./log.ts";
import { UserRefusedError, addUser, newTokenOfUser, printable } from "./access/users.ts";

const dbPath = process.env.BRT_DB ?? "./.brt/orchestrator.sqlite";
const port = Number(process.env.BRT_PORT ?? 7400);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`BRT_PORT is not a valid port: ${process.env.BRT_PORT}`);
  process.exit(1);
}
const bindHost = process.env.BRT_HOST ?? "127.0.0.1";
const allowedHosts = (process.env.BRT_ALLOWED_HOSTS ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "");
const envValue = (name: string): string | undefined => (process.env[name] === "" ? undefined : process.env[name]);
const cli = (args: string): string => brtCommand("server", args, inCompose(process.env));

const USAGE = `usage:
  node packages/server/src/main.ts                                 start the orchestrator
  node packages/server/src/main.ts enrol <machine-id> [--labels a,b]  enrol a machine and print its token
  node packages/server/src/main.ts enrol-local <machine-id> <file> [--labels a,b] [--again]
                                                                    enrol a worker that shares the folder of <file> and write its token there
  node packages/server/src/main.ts machines                        list enrolled machines
  node packages/server/src/main.ts machine-token <id>              make a new token for a machine and end its connection
  node packages/server/src/main.ts machine-disable <id>            refuse a machine and end its connection
  node packages/server/src/main.ts ui-token                        make a new shared login token for the web UI and end every shared login
  node packages/server/src/main.ts user add <id> <name>            add a user and print the login token of that user
  node packages/server/src/main.ts user list                       list the users, and say whether the shared login is on
  node packages/server/src/main.ts user token <id>                 make a new login token for a user and end the logins of that user
  node packages/server/src/main.ts user disable <id>               end the logins and the token of a user, for good
  node packages/server/src/main.ts shared-login on|off             accept or refuse the shared token; both end every shared login
  node packages/server/src/main.ts access-log [--user <id>]        print who changed what
  node packages/server/src/main.ts after-restore                   after a restore from a backup, before the server starts: end every login and stop automatic delivery`;

// One item on one line, whatever its values hold.
const line = (...values: string[]): string => values.map(printable).join("\t");

function openStore(): Store {
  try {
    return new Store(dbPath);
  } catch (error) {
    if (!(error instanceof DatabasePathError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

function uiToken(): void {
  const store = openStore();
  try {
    const token = rotateUiToken(store, BY_COMMAND);
    console.log(`new login token for the web UI in ${dbPath} (shown once, the server keeps only a hash): ${token}`);
    console.log("the old token and every open shared login no longer work; a running server uses the new token at once. The logins of users stay");
    if (!store.sharedLoginOn()) console.warn(`warning: the shared login is off, so this token is refused. Switch it on with: ${cli("shared-login on")}`);
    if (envValue("BRT_UI_TOKEN") !== undefined) {
      console.warn("warning: BRT_UI_TOKEN is set here. A server started with it accepts only that token, not this one.");
    }
  } finally {
    store.close();
  }
}

const sharedLoginText = (on: boolean): string => `the shared login is ${on ? "on: everybody who has the shared token can log in, without a name" : "off: only users can log in"}`;

// What the person can still use or what goes on after `user token` and `user disable`.
function printLeftBehind(store: Store, id: string): void {
  if (store.sharedLoginOn()) {
    console.warn(
      `warning: the shared login is on, so this person can still get in with the shared token. Next: ${cli("shared-login off")}, or make a new shared token (ui-token, or another BRT_UI_TOKEN and a restart)`,
    );
  }
  const items = leftBehind(store, id);
  console.log(items.length === 0 ? "nothing for this list is recorded of this user" : "this goes on until a person ends it:");
  for (const { what, next } of items) console.log(`- ${printable(what)}. Next: ${printable(next)}`);
  console.log("not on this list: memory notes, templates and presets (also default presets) that this user saved. They go on being used: look at the Memory page and the Settings page");
}

function user([action, ...args]: string[]): void {
  const [id, name] = args;
  const wanted = action === "add" ? 2 : action === "list" ? 0 : action === "token" || action === "disable" ? 1 : -1;
  if (args.length !== wanted) {
    console.error(USAGE);
    process.exit(2);
  }
  const store = openStore();
  try {
    if (action === "add") {
      const added = addUser(store, id ?? "", name ?? "");
      console.log(`added the user ${printable(added.user.id)} (${printable(added.user.name)}) in ${printable(dbPath)}`);
      console.log(`login token of this user (shown once, the server keeps only a hash): ${added.token}`);
      console.log("a server that runs with BRT_AUTH=off stays open to everybody until its restart, and then does not start with that variable while there are users");
    } else if (action === "list") {
      console.log(sharedLoginText(store.sharedLoginOn()));
      const users = store.listUsers();
      if (users.length === 0) console.log(`no user is in ${printable(dbPath)}`);
      for (const u of users) {
        const state = u.disabled_at === null ? "enabled" : `disabled ${u.disabled_at}`;
        console.log(line(u.id, u.name, state, `token of ${u.token_at}`, `added ${u.created_at}`));
      }
    } else if (action === "token") {
      const made = newTokenOfUser(store, id ?? "");
      console.log(`new login token of the user ${printable(made.user.id)} (${printable(made.user.name)}) (shown once, the server keeps only a hash): ${made.token}`);
      console.log("the old token and every open login of this user no longer work, also on a running server");
      printLeftBehind(store, made.user.id);
    } else {
      const gone = store.disableUser(id ?? "");
      console.log(`the user ${printable(gone.id)} (${printable(gone.name)}) is disabled: the token and every open login no longer work, also on a running server`);
      console.log("nothing else was stopped: runs and settings of this person go on");
      printLeftBehind(store, gone.id);
    }
  } catch (error) {
    if (!(error instanceof UserRefusedError)) throw error;
    console.error(`refused: ${error.message}`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

function sharedLogin(on: boolean): void {
  const store = openStore();
  try {
    store.setSharedLogin(on);
    console.log(`${sharedLoginText(on)}. Every open shared login ended, also on a running server`);
    if (!on && !store.listUsers().some((u) => u.disabled_at === null)) {
      console.warn(`warning: there is no user who can log in, so nobody can. The way back is: ${cli("shared-login on")}`);
    }
    if (on && store.getUiTokenHash() === undefined && envValue("BRT_UI_TOKEN") === undefined) {
      console.log(`there is no shared token yet; make one with: ${cli("ui-token")}`);
    }
  } finally {
    store.close();
  }
}

function authOptions(): AuthOptions {
  const mode = process.env.BRT_AUTH ?? "on";
  if (mode === "off") {
    console.warn("warning: BRT_AUTH=off. Login is off: anyone who can reach this server can use the UI and the API. Use it on a single dev machine only.");
    return { mode: "off" };
  }
  if (mode !== "on" && mode !== "") {
    console.error(`BRT_AUTH must be "on" or "off", not ${mode}`);
    process.exit(1);
  }
  const options: AuthOptions = { mode: "on", trustProxy: process.env.BRT_TRUST_PROXY === "1" };
  const proxies = envValue("BRT_TRUST_PROXY_FROM");
  if (proxies !== undefined) {
    try {
      options.trustedProxies = parseTrustedProxies(proxies);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    if (!options.trustProxy) {
      console.warn("warning: BRT_TRUST_PROXY_FROM is set but BRT_TRUST_PROXY is not 1, so the proxy headers are ignored.");
    } else {
      console.log(`trusting X-Forwarded-For and X-Forwarded-Proto from: ${options.trustedProxies.join(", ")}`);
    }
  }
  const ui = envValue("BRT_UI_TOKEN");
  const metrics = envValue("BRT_METRICS_TOKEN");
  if (ui !== undefined && ui.length < 16) {
    console.error("BRT_UI_TOKEN is too short: use at least 16 characters");
    process.exit(1);
  }
  if (ui !== undefined) options.uiToken = ui;
  if (metrics !== undefined) options.metricsToken = metrics;
  return options;
}

function enrol(args: string[]): void {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { labels: { type: "string" } } });
  const labels = (values.labels ?? "").split(",").map((label) => label.trim()).filter((label) => label !== "");
  const parsed = EnrolMachineRequest.safeParse({ id: positionals[0], labels });
  if (positionals.length !== 1 || !parsed.success) {
    console.error(parsed.success ? USAGE : z.prettifyError(parsed.error));
    process.exit(2);
  }
  const store = openStore();
  try {
    const { record, token } = store.transaction(() => enrolMachine(store, parsed.data, BY_COMMAND));
    // A runner cannot use a wildcard bind address, so suggest a name it can reach.
    const address = allowedHosts[0] ?? (bindHost === "0.0.0.0" || bindHost === "::" ? "<orchestrator-address>" : bindHost);
    console.log(`enrolled machine ${record.id} in ${dbPath}${record.labels.length > 0 ? ` with labels ${record.labels.join(", ")}` : ""}`);
    console.log(`token (shown once, the server keeps only a hash): ${token}`);
    const url = suggestedHubUrl(address, port, store.getSettings().public_url);
    console.log("for the env file of the runner on that machine (runner.env, mode 600), with the token above as BRT_RUNNER_TOKEN:");
    console.log(`  BRT_SERVER_URL=${url}`);
    console.log(`  BRT_MACHINE_ID=${record.id}`);
    console.log("or, without a container, let the installer write it. It waits for the token: paste it and press Enter:");
    console.log(`  deploy/install-runner.sh --server ${url} --token - --machine-id ${record.id} --apply`);
    if (url.startsWith("wss:")) {
      console.log("this must be the address of your TLS proxy, as the worker reaches it. Add its port when it is not 443; the port of BRT itself has no TLS");
    }
  } catch (error) {
    if (!(error instanceof MachineExistsError)) throw error;
    console.error(`${error.message}; make a new token for it with: ${cli(`machine-token ${parsed.data.id}`)}`);
    process.exit(1);
  } finally {
    store.close();
  }
}

const LOCAL_WORKER_SAYS: Record<LocalWorkerState, (id: string) => string> = {
  enrolled: (id) => `enrolled the local worker ${id} and wrote its token file`,
  reissued: (id) => `made a new token for the local worker ${id} and wrote its token file; restart the worker so it reads it`,
  kept: (id) => `the local worker ${id} is enrolled already`,
  removed: (id) => `warning: the machine ${id} was removed, or its enrolment did not finish, so it is not enrolled again. To enrol it again run enrol-local with --again`,
  "token-changed": (id) => `warning: the token file does not fit the machine ${id} (its token was changed on this server). To write a new one run enrol-local with --again`,
  "file-missing": (id) => `warning: the machine ${id} is enrolled and its token file is gone. To write a new one run enrol-local with --again`,
};

function enrolLocal(args: string[]): void {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { labels: { type: "string" }, again: { type: "boolean" } } });
  const labels = (values.labels ?? "").split(",").map((label) => label.trim()).filter((label) => label !== "");
  const [id, file] = positionals;
  const parsed = EnrolMachineRequest.safeParse({ id, labels });
  if (positionals.length !== 2 || file === undefined || !parsed.success) {
    console.error(parsed.success ? USAGE : z.prettifyError(parsed.error));
    process.exit(2);
  }
  const store = openStore();
  try {
    const state = enrolLocalWorker(store, parsed.data.id, parsed.data.labels, file, values.again === true);
    console.log(LOCAL_WORKER_SAYS[state](printable(parsed.data.id)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    console.error(`${(error as Error).message}
The server may not write the token file ${file}. With Docker Compose, a folder or volume of your own at /enrol must be mounted for the services orchestrator and volume-owner, and at /run/secrets for worker.`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

function machineCommand(id: string, act: (store: Store) => void): void {
  const store = openStore();
  try {
    act(store);
  } catch (error) {
    if (!(error instanceof UnknownMachineError)) throw error;
    console.error(`refused: no machine has the id ${printable(id)}`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

const machineToken = (id: string): void =>
  machineCommand(id, (store) => {
    const { token } = store.transaction(() => newMachineToken(store, id, BY_COMMAND));
    console.log(`new token of the machine ${printable(id)} (shown once, the server keeps only a hash): ${token}`);
    console.log("the old token no longer works; a running server closes the connection of the machine within 5 seconds. On the worker, run install-runner.sh --replace-token and restart the runner");
  });

const machineDisable = (id: string): void =>
  machineCommand(id, (store) => {
    store.transaction(() => changeMachine(store, id, { enabled: false }, BY_COMMAND));
    console.log(`the machine ${printable(id)} is disabled; a running server closes its connection within 5 seconds. Enable it again on the Fleet page`);
  });

function accessLog(args: string[]): void {
  const id = args[1];
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--user")) {
    console.error(USAGE);
    process.exit(2);
  }
  const store = openStore();
  try {
    if (id !== undefined && !store.listUsers().some((u) => u.id === id)) {
      console.error("refused: no user has this id");
      process.exitCode = 1;
      return;
    }
    const entries = store.accessLog().filter((entry) => id === undefined || accessUser(entry.actor) === id);
    if (entries.length === 0) console.log("the access log has no line for this");
    for (const entry of entries) console.log(line(...accessLogText(store, entry)));
  } finally {
    store.close();
  }
}

function afterRestore(): void {
  if (!existsSync(dbPath)) {
    console.error(`refused: there is no database at ${printable(dbPath)}; set BRT_DB to the restored file`);
    process.exit(1);
  }
  const store = openStore();
  try {
    store.afterRestore();
    console.log("every login ended, and all automatic delivery is stopped. A person starts it again on the Settings page");
    console.log("every schedule is off. A person switches it on again, after a look at which tickets ran since the copy");
    console.log(`the restored database ${printable(dbPath)} holds:`);
    for (const values of restoredState(store, envValue("BRT_UI_TOKEN") !== undefined)) console.log(line(...values));
    console.log("whatever was replaced or disabled since the copy counts again. Do it again before you start the server:");
    for (const [again, when] of AFTER_RESTORE) console.log(`- ${again}: if ${when}`);
    console.log("a user who was added since the copy is gone: do not give that id to another person");
  } finally {
    store.close();
  }
}

function listMachines(): void {
  const store = openStore();
  const records = store.listMachines();
  store.close();
  if (records.length === 0) return console.log(`no machine is enrolled in ${dbPath}`);
  for (const r of records) {
    const flags = [r.enabled ? "enabled" : "disabled", ...(r.draining ? ["draining"] : []), r.token_hash === null ? "shared dev token" : "own token"];
    console.log(line(r.id, flags.join(", "), `labels: ${r.labels.join(",") || "-"}`, `enrolled ${r.created_at}`));
  }
}

async function serve(): Promise<void> {
  const runnerToken = process.env.BRT_RUNNER_TOKEN === "" ? undefined : process.env.BRT_RUNNER_TOKEN;
  if (runnerToken !== undefined) {
    console.warn(
      "warning: BRT_RUNNER_TOKEN is set. Any runner with it can connect and enrol itself. Use it on a single dev machine only; enrol machines with their own token instead.",
    );
  }
  const auth = authOptions();
  const autoDelivery = process.env.BRT_AUTO_DELIVERY || "shadow";
  if (autoDelivery !== "shadow" && autoDelivery !== "on" && autoDelivery !== "off") {
    console.error(`BRT_AUTO_DELIVERY must be "shadow", "on" or "off", not ${autoDelivery}`);
    process.exit(1);
  }
  if (autoDelivery === "on") {
    console.log("BRT_AUTO_DELIVERY=on: runs of repos where a person switched automatic delivery on are delivered AND MERGED without a person. Remove the variable to only record decisions (shadow mode).");
  }
  if (autoDelivery === "off") console.log("BRT_AUTO_DELIVERY=off: automatic delivery is stopped and cannot be started again from the UI.");
  let insecureWs = false;
  try {
    insecureWs = allowInsecureWs(process.env.BRT_ALLOW_INSECURE_WS);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (insecureWs) console.warn(`warning: ${INSECURE_SOCKET_NOTE}`);
  const bindNote = plaintextBindNote(bindHost, insecureWs);
  if (bindNote !== null) console.log(bindNote);
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const server = await createServer({
    auth,
    ...(runnerToken === undefined ? {} : { runnerToken }),
    dbPath,
    host: bindHost,
    allowedHosts,
    ...(insecureWs ? { allowInsecureWs: true } : {}),
    ...(autoDelivery === "off" ? { autoDeliveryOff: true } : {}),
    ...(autoDelivery === "on" ? { autoDeliveryOn: true } : {}),
    port,
    ...(existsSync(webDist) ? { webDist } : {}),
  }).catch((error: unknown) => {
    if (!(error instanceof StartRefusedError) && !(error instanceof DatabasePathError)) throw error;
    console.error(error.message);
    process.exit(1);
  });

  for (const warning of databaseWarnings(dbPath)) console.warn(`warning: ${warning}`);
  console.log(`orchestrator listening on ${server.url} (db ${dbPath}${existsSync(webDist) ? `, web ${webDist}` : ""})`);
  if (auth.mode === "on") {
    console.log(
      auth.uiToken === undefined
        ? `login is on. Lost the token? Make a new one with: ${cli("ui-token")}`
        : "login is on with the token from BRT_UI_TOKEN",
    );
    console.log(sharedLoginText(server.orchestrator.store.sharedLoginOn()));
  }

  const shutdown = (): void => {
    server.close().then(
      () => process.exit(0),
      (error: unknown) => {
        serverLog("error", error instanceof Error ? (error.stack ?? error.message) : inspect(error));
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const [command, ...rest] = process.argv.slice(2);
if (command === undefined) await serve();
else if (command === "enrol") enrol(rest);
else if (command === "enrol-local") enrolLocal(rest);
else if (command === "machines") listMachines();
else if (command === "machine-token" && rest.length === 1) machineToken(rest[0] ?? "");
else if (command === "machine-disable" && rest.length === 1) machineDisable(rest[0] ?? "");
else if (command === "access-log") accessLog(rest);
else if (command === "after-restore" && rest.length === 0) afterRestore();
else if (command === "ui-token" && rest.length === 0) uiToken();
else if (command === "user") user(rest);
else if (command === "shared-login" && rest.length === 1 && (rest[0] === "on" || rest[0] === "off")) sharedLogin(rest[0] === "on");
else {
  console.error(USAGE);
  process.exit(2);
}
