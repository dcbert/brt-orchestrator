import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BY_COMMAND } from "./access-log.ts";
import { enrolLocalWorker } from "./local-worker.ts";
import { authenticate, changeMachine, newMachineToken } from "./machines.ts";
import { Store } from "../store/store.ts";

describe("enrolLocalWorker", () => {
  let dir: string;
  let store: Store;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "brt-local-worker-"));
    store = new Store(join(dir, "db.sqlite"));
    file = join(dir, "enrol", "brt-runner.env");
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const enrol = (again = false) => enrolLocalWorker(store, "local-worker", [], file, again);
  const token = () => /^BRT_RUNNER_TOKEN=(.+)$/m.exec(readFileSync(file, "utf8"))?.[1] ?? "";
  const accepted = () => authenticate(store.listMachines(), token(), undefined);

  it("enrols once and writes a token that the server accepts", () => {
    expect(enrol()).toBe("enrolled");
    expect(accepted()).toMatchObject({ kind: "machine", machineId: "local-worker" });
    expect(readFileSync(file, "utf8")).toContain("BRT_MACHINE_ID=local-worker\n");
    expect(statSync(file).mode & 0o777).toBe(0o444);
    const first = token();
    expect(enrol()).toBe("kept");
    expect(token()).toBe(first);
  });

  it("does not bring back a removed machine", () => {
    enrol();
    store.deleteMachine("local-worker");
    expect(enrol()).toBe("removed");
    expect(store.listMachines()).toEqual([]);
    expect(accepted()).toBeNull();
    expect(enrol(true)).toBe("enrolled");
    expect(accepted()).not.toBeNull();
  });

  it("does not replace a token that a person changed, and does not enable a disabled machine", () => {
    enrol();
    const hash = store.transaction(() => newMachineToken(store, "local-worker", BY_COMMAND)).record.token_hash;
    expect(enrol()).toBe("token-changed");
    expect(store.getMachine("local-worker")?.token_hash).toBe(hash);
    store.transaction(() => changeMachine(store, "local-worker", { enabled: false }, BY_COMMAND));
    expect(enrol(true)).toBe("reissued");
    expect(accepted()).not.toBeNull();
    expect(store.getMachine("local-worker")?.enabled).toBe(false);
  });

  it("does not take over a machine whose token file is gone", () => {
    enrol();
    const hash = store.getMachine("local-worker")?.token_hash;
    rmSync(file);
    expect(enrol()).toBe("file-missing");
    expect(store.getMachine("local-worker")?.token_hash).toBe(hash);
  });

  it("enrols nothing when the file cannot be written", () => {
    expect(() => enrolLocalWorker(store, "local-worker", [], join(dir, "db.sqlite", "x"))).toThrow();
    expect(store.listMachines()).toEqual([]);
  });

  it("never prints the token from the command", () => {
    const out = execFileSync(process.execPath, [fileURLToPath(new URL("../main.ts", import.meta.url)), "enrol-local", "local-worker", file], {
      env: { ...process.env, BRT_DB: join(dir, "db.sqlite") },
      encoding: "utf8",
    });
    expect(out).toContain("enrolled the local worker local-worker");
    expect(out).not.toContain(token());
  });
});
