import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import type { RunnerOptions } from "./runner.ts";
import { MAX_READ_FILE_BYTES, MAX_READ_FILE_LINES, MAX_READ_LINE, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { gitT, must, waitFor } from "../testing/test-support.ts";
import { clonePath, hub, makeRunner, ofType, repo, restartRunner, runners, ticketStart, useTicketFixture, writeGates } from "../testing/ticket-test-support.ts";

type Ask = Extract<ServerFrame, { type: "file.read" }>;
type Content = Extract<RunnerFrame, { type: "file.content" }>;

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

describe("the file.read frame", () => {
  useTicketFixture();

  const write = (dir: string, path: string, text: string | Uint8Array) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };

  const BASE: Record<string, string> = {
    "src/app.py": `token = "${TOKEN}"\nprint(1)\n`,
    "docs/old name.md": "one\ntwo\nthree\nfour\n",
    "gone.txt": "bye\n",
    "same.txt": "same\n",
    "link": "src/app.py",
  };

  // Round 1 of a run whose change edits, adds, deletes and renames files, and adds what must not be read.
  async function captured(files: Record<string, string> = {}, options: Partial<RunnerOptions> = {}): Promise<{ tree: string; base_sha: string }> {
    for (const [path, text] of Object.entries(BASE)) if (path !== "link") write(repo.source, path, text);
    gitT(repo.source, "add", "-A");
    gitT(repo.source, "commit", "-q", "-m", "base files");
    gitT(repo.source, "push", "-q", "origin", "HEAD:main");
    writeGates({ solar: { gates: [{ id: "ok", cmd: "true" }] } });
    makeRunner(undefined, null, options);
    await hub.command("c1", ticketStart("r1"));
    await hub.command("c2", { type: "gates.run", run_id: "r1", round: 0 });
    await waitFor(() => ofType("r1", "gates.finished").length === 1);
    const clone = clonePath("r1");
    write(clone, "src/app.py", `token = "${TOKEN}"\nprint(2)\n`);
    write(clone, "new.txt", "fresh\n");
    rmSync(join(clone, "gone.txt"));
    mkdirSync(join(clone, "docs"), { recursive: true });
    write(clone, "docs/new name.md", "one\ntwo\nthree\nfour\nfive\n");
    rmSync(join(clone, "docs/old name.md"));
    symlinkSync("/etc/passwd", join(clone, "passwd"));
    write(clone, "blob.bin", new Uint8Array([1, 0, 2]));
    write(clone, "latin1.txt", new Uint8Array([0xe9, 0x0a]));
    write(clone, "big.txt", "x".repeat(MAX_READ_FILE_BYTES + 1));
    write(clone, "a:b.txt", "colon\n");
    write(clone, "run.sh", "echo hi\n");
    write(clone, "min.js", `${"a".repeat(MAX_READ_LINE + 1)}\n`);
    write(clone, "slow.txt", "-----BEGIN PRIVATE KEY-----\n".repeat(MAX_READ_FILE_LINES));
    for (const [path, text] of Object.entries(files)) write(clone, path, text);
    chmodSync(join(clone, "run.sh"), 0o755);
    await hub.command("c3", { type: "gates.run", run_id: "r1", round: 1 });
    await waitFor(() => ofType("r1", "gates.finished").length === 2);
    const diff = must(ofType("r1", "diff.captured")[0]);
    return { tree: must(diff.tree), base_sha: diff.base_sha };
  }

  let n = 0;
  const read = (at: { tree: string; base_sha: string }, path: string, over: Partial<Ask> = {}): Promise<Content> => {
    const request_id = `f${++n}`;
    return hub.ask({ type: "file.read", request_id, run_id: "r1", ...at, path, ...over }, "file.content", (f) => f.request_id === request_id);
  };

  it("reads both versions from git objects, with credentials replaced, and not the working files", async () => {
    const at = await captured();
    write(clonePath("r1"), "src/app.py", "changed after the capture\n");
    expect(await read(at, "src/app.py")).toEqual({
      type: "file.content",
      request_id: expect.any(String),
      old: 'token = "[redacted]"\nprint(1)\n',
      new: 'token = "[redacted]"\nprint(2)\n',
      redacted: 2,
    });
    expect(await read(at, "new.txt")).toEqual({ type: "file.content", request_id: expect.any(String), new: "fresh\n", redacted: 0 });
    expect(await read(at, "gone.txt")).toEqual({ type: "file.content", request_id: expect.any(String), old: "bye\n", redacted: 0 });
    expect(await read(at, "docs/new name.md", { old_path: "docs/old name.md" })).toMatchObject({ old: "one\ntwo\nthree\nfour\n", new: "one\ntwo\nthree\nfour\nfive\n" });
    expect(await read(at, "run.sh")).toMatchObject({ new: "echo hi\n" });
  });

  it("reads nothing that is not a plain text file of the change list", async () => {
    const at = await captured();
    const reason = async (path: string, over: Partial<Ask> = {}) => {
      const answer = await read(at, path, over);
      expect(answer.old ?? answer.new).toBeUndefined();
      return answer.error_code;
    };
    expect(await reason("same.txt")).toBe("not_listed");
    expect(await reason("docs/new name.md")).toBe("not_listed");
    expect(await reason("docs/new name.md", { old_path: "same.txt" })).toBe("not_listed");
    expect(await reason("src")).toBe("not_listed");
    expect(await reason("passwd")).toBe("special");
    expect(await reason("blob.bin")).toBe("binary");
    expect(await reason("latin1.txt")).toBe("binary");
    expect(await reason("big.txt")).toBe("too_large");
    for (const path of ["../ws/agent-docs/gates.json", "/etc/passwd", "-rf", "a:b.txt", ":(top)new.txt", "src/../new.txt", ".git/config", "new\n.txt", "src\\app.py", ""]) expect(await reason(path), path).toBe("path");
    expect(await reason("*.txt")).toBe("not_listed");
  });

  it("reads only a tree it captured for that base commit, also after a restart", async () => {
    const at = await captured();
    const head = gitT(clonePath("r1"), "rev-parse", "HEAD^{tree}");
    expect((await read({ ...at, tree: head }, "new.txt")).error_code).toBe("not_captured");
    expect((await read({ ...at, base_sha: at.tree }, "new.txt")).error_code).toBe("not_captured");
    expect((await read(at, "new.txt", { repo: "solar" })).error_code).toBe("not_captured");
    expect((await read(at, "new.txt", { run_id: "nope" })).error_code).toBe("gone");
    expect((await read(at, "new.txt", { run_id: "../r1" })).error_code).toBe("gone");
    await must(runners.pop()).stop();
    await restartRunner();
    expect((await read(at, "new.txt")).new).toBe("fresh\n");
  });

  it("runs no git command in a clone whose git settings a command changed", async () => {
    const at = await captured();
    writeFileSync(join(clonePath("r1"), ".git", "config"), "[core]\n\tfsmonitor = false\n", { flag: "a" });
    expect((await read(at, "new.txt")).error_code).toBe("tampered");
  });

  it("refuses a line that only a generated file has, and checks every tree on the way", async () => {
    const at = await captured();
    expect((await read(at, "min.js")).error_code).toBe("long_line");
    const clone = clonePath("r1");
    const id = (spec: string) => gitT(clone, "rev-parse", spec).trim();
    const sub = id(`${at.tree}:src`);
    const object = (oid: string) => join(clone, ".git", "objects", oid.slice(0, 2), oid.slice(2));
    const forged = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: clone, input: "forged\n" }).toString().trim();
    const tree = Buffer.concat([Buffer.from("100644 app.py\0"), Buffer.from(forged, "hex")]);
    chmodSync(object(sub), 0o644);
    writeFileSync(object(sub), deflateSync(Buffer.concat([Buffer.from(`tree ${tree.length}\0`), tree])));
    const answer = await read(at, "src/app.py");
    expect(answer.error_code).toBe("failed");
    expect(answer.new).toBeUndefined();
  });

  it("stops a redaction that takes too long, and keeps sending heartbeats while it runs", async () => {
    // A thread that never ends, as with a pattern that is slow on some text.
    const script = new URL('data:text/javascript,import { parentPort } from "node:worker_threads"; parentPort.postMessage("ready"); for (;;);');
    const at = await captured({}, { file_redact_timeout_ms: 1_000, file_redact_script: script, hub: { heartbeatMs: 25 } });
    const beats = () => hub.frames.filter((f) => f.type === "heartbeat").length;
    const before = beats();
    expect((await read(at, "new.txt")).error_code).toBe("slow");
    expect(beats() - before).toBeGreaterThan(5);
  });

  it("reads a file of key headers without an end at once", async () => {
    const at = await captured({}, { file_redact_timeout_ms: 5_000 });
    expect((await read(at, "slow.txt")).error_code).toBeUndefined();
  });
});
