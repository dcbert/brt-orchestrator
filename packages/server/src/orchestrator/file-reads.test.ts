import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FILE_READ, FILE_READ_REASONS, MAX_READ_FILE_BYTES, type DiffFile, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { createServer } from "../http/server.ts";
import { api, connectFeed, connectRunner, login } from "../testing/test-support.ts";
import { Harness, dirs, toEvaluate } from "../testing/test-support-delivery.ts";
import { shop, treeOf, wsDecision } from "../testing/test-support-workspace.ts";
import { MAX_FILE_READS as RUNNER_FILE_READS } from "../../../runner/src/runs/file-reads.ts";
import { MAX_FILE_READS_PER_LOGIN_AND_MACHINE } from "./file-reads.ts";

type Ask = Extract<ServerFrame, { type: "file.read" }>;
type Content = Extract<RunnerFrame, { type: "file.content" }>;

const CAPABILITIES = ["ticket", "merge", "change_request_check", FILE_READ];
const file = (path: string, status: DiffFile["status"] = "modified", over: Partial<DiffFile> = {}): DiffFile => ({ path, status, added: 1, removed: 1, binary: false, ...over });
const FILES = [file("src/cli.ts"), file("new.ts", "added"), file("old.ts", "deleted"), file("b.ts", "renamed", { old_path: "a.ts" }), file("logo.png", "modified", { binary: true }), file("a:b.ts")];

function setup(capabilities = CAPABILITIES, path = ":memory:", options = {}): { h: Harness; id: string } {
  const h = new Harness(path, { loginRequired: true, ...options }, capabilities);
  h.files = FILES;
  return { h, id: toEvaluate(h) };
}

const asks = (h: Harness): Ask[] => h.sent.filter((f): f is Ask => f.type === "file.read");
const ask = (h: Harness, id: string, path = "src/cli.ts", who = "login-a", tree = "tree1") => h.orchestrator.readFile(id, { path, tree, repo: undefined }, who);
const answer = (h: Harness, over: Partial<Content> = {}, at = asks(h).length - 1) =>
  h.orchestrator.runnerFileContent(h.conn, "m1", { type: "file.content", request_id: asks(h)[at]?.request_id ?? "", old: "one\n", new: "two\n", ...over });
const failed = (reason: keyof typeof FILE_READ_REASONS) => ({ status: "unavailable", reason, message: FILE_READ_REASONS[reason] });

describe("a file of the change", () => {
  it("is asked of the runner of the run with the base commit and tree of the shown capture, and stored nowhere", async () => {
    const { h, id } = setup();
    const before = h.events(id).length;
    const pending = ask(h, id);
    expect(asks(h)).toEqual([{ type: "file.read", request_id: expect.any(String), run_id: id, base_sha: "base123", tree: "tree1", path: "src/cli.ts" }]);
    answer(h, { redacted: 2 });
    expect(await pending).toEqual({ status: "ok", tree: "tree1", old: "one\n", new: "two\n", redacted: 2 });
    expect(h.events(id)).toHaveLength(before);
    const renamed = ask(h, id, "b.ts");
    expect(asks(h).at(-1)).toMatchObject({ path: "b.ts", old_path: "a.ts" });
    answer(h);
    expect((await renamed).status).toBe("ok");
  });

  it("is refused for a path outside the file list, a stale tree and a run without evidence", () => {
    const { h, id } = setup();
    expect(() => ask(h, id, "src/other.ts")).toThrow("not in the file list");
    expect(() => ask(h, id, "a.ts")).toThrow("not in the file list");
    expect(() => ask(h, id, "src/cli.ts", "login-a", "tree0")).toThrow("captured again");
    expect(() => h.orchestrator.readFile(id, { path: "src/cli.ts", tree: "tree1", repo: "solar" }, "a")).toThrow("captured again");
    expect(() => ask(h, "nope")).toThrow("unknown run");
    expect(asks(h)).toEqual([]);
  });

  it("does not ask for a binary file or a name it cannot read safely", async () => {
    const { h, id } = setup();
    expect(await ask(h, id, "logo.png")).toEqual(failed("binary"));
    expect(await ask(h, id, "a:b.ts")).toEqual(failed("path"));
    expect(asks(h)).toEqual([]);
  });

  it("says why there is none: an older runner, a machine offline or gone quiet, a lost connection", async () => {
    const older = setup(["ticket", "merge", "change_request_check"]);
    expect(await ask(older.h, older.id)).toEqual(failed("too_old"));
    const { h, id } = setup(CAPABILITIES, ":memory:", { fileReadTimeoutMs: 30 });
    expect(await ask(h, id)).toEqual(failed("timeout"));
    answer(h); // late: nobody waits for it
    const lost = ask(h, id);
    h.orchestrator.runnerClosed(h.conn, "m1");
    expect(await lost).toEqual(failed("offline"));
    expect(await ask(h, id)).toEqual(failed("offline"));
  });

  it("takes one answer, of the machine and connection it asked, and only as much as the file list allows", async () => {
    const { h, id } = setup();
    const pending = ask(h, id);
    const request_id = asks(h)[0]?.request_id ?? "";
    const frame: Content = { type: "file.content", request_id, old: "forged\n", new: "forged\n" };
    h.orchestrator.runnerFileContent(h.conn, "m2", frame);
    h.orchestrator.runnerFileContent({ send: () => true, close: () => {} }, "m1", frame);
    h.orchestrator.runnerFileContent(h.conn, "m1", { ...frame, request_id: "another" });
    answer(h);
    answer(h, { new: "a second answer\n" });
    expect(await pending).toMatchObject({ new: "two\n" });

    const reply = async (path: string, over: Partial<Content>) => {
      const next = ask(h, id, path);
      answer(h, over);
      return next;
    };
    expect(await reply("src/cli.ts", { new: undefined })).toEqual(failed("failed"));
    expect(await reply("new.ts", {})).toEqual(failed("failed"));
    expect(await reply("new.ts", { old: undefined })).toMatchObject({ status: "ok", new: "two\n" });
    expect(await reply("old.ts", { new: undefined })).toMatchObject({ status: "ok", old: "one\n" });
    expect(await reply("src/cli.ts", { new: "é".repeat(MAX_READ_FILE_BYTES / 2 + 1) })).toEqual(failed("failed"));
    expect(await reply("src/cli.ts", { new: "x\n".repeat(20_001) })).toEqual(failed("failed"));
    expect(await reply("src/cli.ts", { error_code: "gone" })).toEqual(failed("gone"));
    expect(await reply("src/cli.ts", { error_code: "<b>a text of the runner</b>" })).toEqual(failed("failed"));
    expect(await reply("src/cli.ts", { error_code: "toString" })).toEqual(failed("failed"));
  });

  it("keeps one login below what a runner reads at once", () => {
    expect(MAX_FILE_READS_PER_LOGIN_AND_MACHINE).toBeLessThan(RUNNER_FILE_READS);
  });

  it("limits the reads of one login that wait, so another person still gets one", async () => {
    const { h, id } = setup();
    const waiting = Array.from({ length: MAX_FILE_READS_PER_LOGIN_AND_MACHINE }, () => ask(h, id));
    expect(await ask(h, id)).toEqual(failed("busy"));
    const other = ask(h, id, "src/cli.ts", "login-b");
    expect(asks(h)).toHaveLength(MAX_FILE_READS_PER_LOGIN_AND_MACHINE + 1);
    h.orchestrator.close();
    expect(await Promise.all([...waiting, other])).toEqual(Array.from({ length: MAX_FILE_READS_PER_LOGIN_AND_MACHINE + 1 }, () => failed("offline")));
  });

  it("names the repo of a workspace run, with the tree of that repo", async () => {
    const h = shop(undefined, ["ticket", "workspace", FILE_READ]);
    const id = wsDecision(h);
    const pending = h.orchestrator.readFile(id, { repo: "web", tree: treeOf("web"), path: "src/cli.ts" }, "a");
    expect(asks(h)[0]).toMatchObject({ repo: "web", tree: treeOf("web") });
    answer(h);
    expect((await pending).status).toBe("ok");
    expect(() => h.orchestrator.readFile(id, { repo: undefined, tree: treeOf("web"), path: "src/cli.ts" }, "a")).toThrow("captured again");
    expect(() => h.orchestrator.readFile(id, { repo: "api", tree: treeOf("web"), path: "src/cli.ts" }, "a")).toThrow("captured again");
  });

  it("goes over HTTP to the person who asked only: login, no caching, nothing on the feed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brt-file-"));
    dirs.push(dir);
    const dbPath = join(dir, "db.sqlite");
    const { h, id } = setup(CAPABILITIES, dbPath);
    const { token } = h.orchestrator.rotateToken("m1");
    h.close();
    h.close = () => {};
    const server = await createServer({ auth: { mode: "on", uiToken: "t".repeat(24) }, dbPath });
    try {
      const runner = await connectRunner(server.url, token, { machine_id: "m1", capabilities: CAPABILITIES });
      const cookie = await login(server.url, "t".repeat(24));
      const feed = await connectFeed(server.url, cookie);
      const path = `/api/runs/${id}/file?path=src%2Fcli.ts&tree=tree1`;
      expect((await api(server.url, "GET", path)).status).toBe(401);
      expect((await api(server.url, "POST", path, {}, cookie)).status).toBe(405);
      expect((await api(server.url, "GET", `/api/runs/${id}/file?path=src%2Fcli.ts`, undefined, cookie)).status).toBe(400);
      expect((await api(server.url, "GET", `/api/runs/${id}/file?path=..%2Fsecret&tree=tree1`, undefined, cookie)).status).toBe(404);
      expect((await api(server.url, "GET", `/api/runs/${id}/file?path=src%2Fcli.ts&tree=tree9`, undefined, cookie)).status).toBe(409);
      const pending = fetch(server.url + path, { headers: { cookie } });
      const frame = (await runner.frames.take((f) => f.type === "file.read")) as Ask;
      const seen = feed.frames.seen.length;
      runner.send({ type: "file.content", request_id: frame.request_id, old: "secret old\n", new: "secret new\n" });
      const res = await pending;
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ status: "ok", tree: "tree1", old: "secret old\n", new: "secret new\n", redacted: 0 });
      expect(JSON.stringify(feed.frames.seen.slice(seen))).not.toContain("secret");
      // A frame over the limit is not a frame: the runner is disconnected.
      runner.send({ type: "file.content", request_id: frame.request_id, new: "x".repeat(MAX_READ_FILE_BYTES + 1) });
      expect((await runner.closed).code).toBe(1008);
      feed.ws.close();
    } finally {
      await server.close();
    }
  });
});
