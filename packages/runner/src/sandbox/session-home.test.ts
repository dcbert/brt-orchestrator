import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTree } from "../workspace/workspace.ts";
import { waitFor } from "../testing/test-support.ts";
import { SESSION_HOME_DIR, makeSessionHome } from "./session-home.ts";

describe("makeSessionHome", () => {
  let root: string;
  let home: string;
  let run: string;
  let upper: string;
  const put = (path: string, text = "x") => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-session-home-")));
    home = join(root, "home");
    run = join(root, "run");
    upper = join(run, ".sandbox-home", ".cache", "upper");
    mkdirSync(upper, { recursive: true });
    mkdirSync(home);
  });
  afterEach(() => removeTree(root));

  const make = (links?: number) => makeSessionHome(run, home, [{ rel: ".cache", upper, lower: join(home, ".cache") }], [".cache/browsers", ".nvm", ".gone"], links === undefined ? {} : { limits: { links } });

  it("copies the files of the run, links those of the worker, and gives a read-only file of a tool back its write bit", async () => {
    put(join(home, ".cache", "go", "aa", "old"), "worker");
    put(join(home, ".cache", "go", "both"), "worker");
    put(join(home, ".cache", "browsers", "b"));
    put(join(home, ".nvm", "node"));
    put(join(upper, "go", "both"), "run");
    writeFileSync(join(upper, "go", "locked"), "", { mode: 0o444 });
    symlinkSync("both", join(upper, "go", "link"));
    const { dir } = await make();
    const go = join(dir, ".cache", "go");
    expect(readFileSync(join(go, "both"), "utf8")).toBe("run");
    expect(lstatSync(join(go, "both")).isFile()).toBe(true);
    expect(lstatSync(join(go, "both")).ino).not.toBe(lstatSync(join(upper, "go", "both")).ino);
    expect(lstatSync(join(go, "locked")).mode & 0o200).toBe(0o200);
    expect(readlinkSync(join(go, "link"))).toBe("both");
    // A real folder, so that a tool can add files beside the worker's.
    expect(lstatSync(join(go, "aa")).isDirectory()).toBe(true);
    expect(readlinkSync(join(go, "aa", "old"))).toBe(join(home, ".cache", "go", "aa", "old"));
    expect(readlinkSync(join(dir, ".nvm"))).toBe(join(home, ".nvm"));
    expect(lstatSync(join(dir, ".gone"), { throwIfNoEntry: false })).toBeUndefined();
  });

  const only = () => [{ rel: ".cache", upper, lower: null }];
  const left = () => readdirSync(join(run, SESSION_HOME_DIR));

  it("links to the copy of the gates what takes too long to copy, the large files first and then whole folders", async () => {
    put(join(upper, "big.jar"), "x".repeat(100));
    put(join(upper, "x.lock"), "");
    put(join(upper, "deep", "a", "b"));
    const some = await makeSessionHome(run, home, only(), [], { limits: { large_ms: 0, small_bytes: 10 } });
    expect(readlinkSync(join(some.dir, ".cache", "big.jar"))).toBe(join(upper, "big.jar"));
    expect(lstatSync(join(some.dir, ".cache", "x.lock")).isFile()).toBe(true);
    expect(some.linked).toBe(1);
    const none = await makeSessionHome(run, home, only(), [], { limits: { large_ms: 0, all_ms: 0, small_bytes: 10 } });
    expect(readlinkSync(join(none.dir, ".cache", "x.lock"))).toBe(join(upper, "x.lock"));
    expect(readlinkSync(join(none.dir, ".cache", "deep"))).toBe(join(upper, "deep"));
  });

  it("stops in the middle of a large file when its time is up, and leaves no part of it", async () => {
    put(join(upper, "big.jar"));
    truncateSync(join(upper, "big.jar"), 3 * 1024 ** 3);
    const started = performance.now();
    const { dir } = await makeSessionHome(run, home, only(), [], { limits: { large_ms: 100 } });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(readlinkSync(join(dir, ".cache", "big.jar"))).toBe(join(upper, "big.jar"));
  });

  it("copies no more bytes than its limit", async () => {
    for (const name of ["a", "b", "c"]) put(join(upper, name), "x".repeat(100));
    const { dir, linked } = await makeSessionHome(run, home, only(), [], { limits: { bytes: 250 } });
    expect(linked).toBe(1);
    expect(["a", "b", "c"].filter((name) => lstatSync(join(dir, ".cache", name)).isFile())).toHaveLength(2);
  });

  it("gives up after its last limit or a stop, and removes what it made", async () => {
    for (let i = 0; i < 3_000; i += 1) put(join(upper, String(i % 50), String(i)));
    await expect(makeSessionHome(run, home, only(), [], { limits: { give_up_ms: 1 } })).rejects.toThrow("was not ready after 0.001 s");
    await waitFor(() => left().length === 0);
    const stop = new AbortController();
    const making = makeSessionHome(run, home, only(), [], { signal: stop.signal });
    stop.abort(new Error("the run was stopped"));
    await expect(making).rejects.toThrow("the run was stopped");
    expect(left()).toEqual([]);
  });

  it("has ended every copy when a stop is answered, so the run folder can be removed at once", async () => {
    for (let i = 0; i < 3_000; i += 1) put(join(upper, String(i % 50), String(i)));
    const stop = new AbortController();
    const making = makeSessionHome(run, home, only(), [], { signal: stop.signal });
    making.catch(() => undefined);
    await waitFor(() => existsSync(join(run, SESSION_HOME_DIR)) && left().some((name) => readdirSync(join(run, SESSION_HOME_DIR, name)).includes("home")));
    stop.abort(new Error("the run was stopped"));
    await expect(making).rejects.toThrow("the run was stopped");
    expect(left()).toEqual([]);
    removeTree(run);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lstatSync(run, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("leaves nothing when a file cannot be copied", async () => {
    put(join(upper, "a", "fine"));
    put(join(upper, "a", "secret"));
    chmodSync(join(upper, "a", "secret"), 0);
    await expect(makeSessionHome(run, home, only(), [])).rejects.toThrow("EACCES");
    await waitFor(() => left().length === 0);
  });

  it("links a whole folder of the worker when its files are too many", async () => {
    for (let i = 0; i < 20; i += 1) put(join(home, ".cache", "big", String(i)));
    const { dir } = await make(10);
    expect(readlinkSync(join(dir, ".cache", "big"))).toBe(join(home, ".cache", "big"));
  });
});
