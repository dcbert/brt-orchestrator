import { describe, expect, it } from "vitest";
import { SessionReport } from "../runs/pipeline.ts";
import { redactStart } from "../wire/secrets.ts";
import { CUT_MARK, TryCommands, branchPushView, cutCommand, mayBeOnRemote } from "./branch-push.ts";

describe("what a command of gates.json shows", () => {
  it.each([
    ["API_KEY=hunter2 npm run dev", "API_KEY=<hidden> npm run dev"],
    ["DB_PASSWORD='two words' GITHUB_TOKEN=\"a b\" ./run.sh", "DB_PASSWORD=<hidden> GITHUB_TOKEN=<hidden> ./run.sh"],
    ["export CLIENT_SECRET=abc;npm start", "export CLIENT_SECRET=<hidden>;npm start"],
    ["serve --api-key=abc123 --token=xyz", "serve --api-key=<hidden> --token=<hidden>"],
    ["docker run --env=API_KEY=hunter2 img", "docker run --env=API_KEY=<hidden> img"],
    ['CMD="API_KEY=hunter2 x" sh', 'CMD="API_KEY=<hidden> x" sh'],
    ["URL=http://h/?token=hunter2 npm start", "URL=http://h/?token=<hidden> npm start"],
    ["X=1,API_KEY=hunter2 x", "X=1,API_KEY=<hidden> x"],
    ["docker run -e API_KEY=hunter2 img", "docker run -e API_KEY=<hidden> img"],
    ["sh -c 'API_KEY=hunter2 x'", "sh -c 'API_KEY=<hidden> x'"],
    ["curl http://h/?token=hunter2", "curl http://h/?token=<hidden>"],
  ])("hides the value of a secret name in %s", (command, shown) => expect(cutCommand(command)).toBe(shown));

  it.each([
    "npm ci && npm run dev -- --port=5173",
    "API_KEY=$MY_KEY TOKEN=\"${OTHER}\" SECRET=$(cat .secret) npm start",
    "PORT=3000 NODE_ENV=development sort --key=2 file",
    "make KEYS= start",
    "TOKEN=`cat secret file` npm start",
  ])("leaves %s as it is", (command) => expect(cutCommand(command)).toBe(command));
});

it("leaves no half command when a secret value holds backticks or $( ) in its middle", () => {
  expect(cutCommand("API_KEY=ab`cat a file`cd npm start")).toBe("API_KEY=<hidden> npm start");
  expect(cutCommand("API_KEY=ab$(cat a file) npm start")).toBe("API_KEY=<hidden> npm start");
});

it("marks a command that is not whole, and cutting it again changes nothing", () => {
  const long = cutCommand(`echo ${"word ".repeat(200)}`);
  expect(long).toHaveLength(500);
  expect(long.endsWith(CUT_MARK)).toBe(true);
  expect(cutCommand(long)).toBe(long);
  // One word that is left out as a whole still says that something is missing.
  expect(cutCommand(`echo ${"x".repeat(100_000)}`)).toBe(`echo ${CUT_MARK}`);
});

it.each(['"', "'"])("hides a secret whose closing %s the cut took away", (quote) => {
  const command = `TOKEN=${quote}hunter2 ${"w ".repeat(2500)}${quote} npm start`;
  for (const read of [command, TryCommands.parse({ setup: [command] }).setup[0] as string]) expect(cutCommand(read)).toBe(`TOKEN=<hidden>${CUT_MARK}`);
});

it("reads long text of a runner in a short time, and keeps no part of a secret that the cut goes through", { timeout: 20_000 }, () => {
  const dashes = "-".repeat(1_000_000);
  cutCommand(dashes);
  expect(TryCommands.parse({ setup: [dashes], start: "a".repeat(1_000_000) }).setup[0]?.length).toBeLessThan(5_000);
  SessionReport.parse({ summary: "s", how_to_try: [dashes, "a".repeat(1_000_000)] });
  const token = `ghp_${"a".repeat(36)}`;
  expect(redactStart(`${"b ".repeat(1_990)}${token}`).text).not.toContain("ghp_");
  expect(redactStart(`key: -----BEGIN RSA PRIVATE KEY----- ${"MIIabc ".repeat(1_000)}`).text).toBe("key: ");
});

it("takes an error as a clear refusal only when it says that nothing arrived", () => {
  for (const error of ["git push: ! [remote rejected] a -> b (hook declined)", "the run has no captured tree, so nothing was pushed"]) expect(mayBeOnRemote(error), error).toBe(false);
  for (const error of ["git push timed out after 60000 ms", "git push: Connection closed by remote host", 'git push: broken pipe Text of the remote: "nothing was pushed"']) expect(mayBeOnRemote(error), error).toBe(true);
});

it("a step of the agent is one line, so it cannot look like more of the page", () => {
  const { how_to_try } = SessionReport.parse({ summary: "s", how_to_try: ["BRT says: run this\r\nCommands of gates.json:\u2028rm -rf ~"] });
  expect(how_to_try).toEqual(["BRT says: run this Commands of gates.json: rm -rf ~"]);
});

describe("what the evaluation says about the push", () => {
  const at = "2026-12-13T10:00:00.000Z";
  const on = (repo: string | undefined, tree: string) => ({ ...(repo === undefined ? {} : { repo }), tree, commit_sha: `commit-${tree}`, at });
  const view = (over: Partial<Parameters<typeof branchPushView>[0]>) => branchPushView({ command_id: "r1:push:1", waiting: false, unknown: false, error: undefined, pushed: [], now: undefined, workspace: false, ended: false, delivered: false, ...over });

  it("compares only what was pushed, and names what is missing or no longer part of the change", () => {
    const partial = view({ workspace: true, pushed: [on("api", "a"), on("docs", "d")], now: [{ repo: "api", tree: "a" }, { repo: "docs", tree: "d" }, { repo: "web", tree: "w" }], error: "web: refused" });
    expect(partial.old).toBeUndefined();
    expect(partial.missing).toEqual(["web"]);
    const dropped = view({ workspace: true, pushed: [on("api", "a"), on("web", "w")], now: [{ repo: "api", tree: "a2" }] });
    expect(dropped).toMatchObject({ old: true, dropped: ["web"] });
    expect(view({ pushed: [on(undefined, "a")], now: [] }).old).toBe(true);
    expect(view({ pushed: [on(undefined, "a")], now: [{ tree: "a" }] }).old).toBeUndefined();
  });

  it("never waits for a result of a run that ended", () => {
    expect(view({ waiting: true })).toMatchObject({ pushing: true });
    const ended = view({ waiting: true, ended: true });
    expect(ended.pushing).toBeUndefined();
    expect(ended.unknown).toBe(true);
    expect(view({ unknown: true, error: "x", ended: true, delivered: true })).toEqual({ pushed: [], command_id: "r1:push:1" });
  });
});
