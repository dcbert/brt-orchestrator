import { PROTOCOL_VERSION, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { expect, it } from "vitest";
import { Orchestrator, type RunnerConn } from "./orchestrator.ts";
import { Store } from "../store/store.ts";

it("lets the user stop a run on a disabled machine, and then remove the machine", () => {
  const orchestrator = new Orchestrator({ store: new Store(":memory:"), lostRunGraceMs: 0 });
  const { token } = orchestrator.enrolMachine({ id: "m1", labels: [] });
  const sent: ServerFrame[] = [];
  const conn: RunnerConn = { send: (frame) => (sent.push(frame), true), close: () => {} };
  const auth = orchestrator.authenticateHub(`Bearer ${token}`);
  if (typeof auth === "number") throw new Error(`hub auth failed: ${auth}`);
  const hello: Extract<RunnerFrame, { type: "hello" }> = {
    type: "hello",
    protocol: PROTOCOL_VERSION,
    machine_id: "m1",
    hostname: "h",
    runner_version: "0",
    labels: [],
    repos: ["solar"],
    capabilities: [],
    capacity: 1,
  };
  expect(orchestrator.runnerHello(conn, hello, auth)).toBe(true);
  const run = orchestrator.createRun({ kind: "prompt", repo: "solar", prompt: "x", labels: [], limits: {}, priority: 0 });
  const command = sent.find((frame) => frame.type === "command");
  if (command?.type !== "command") throw new Error("no run.start was sent");
  orchestrator.runnerCommandResult({ type: "command.result", command_id: command.command_id, ok: true });
  expect(orchestrator.store.getRun(run.id)?.state).toBe("preparing");

  orchestrator.updateMachine("m1", { enabled: false });
  expect(orchestrator.listMachines()[0]?.active_runs).toEqual([]);
  orchestrator.stop(run.id);

  const stopped = orchestrator.store.getRun(run.id);
  expect(stopped?.state).toBe("discarded");
  expect(() => orchestrator.deleteMachine("m1")).not.toThrow();
  expect(orchestrator.listMachines()).toEqual([]);
  orchestrator.close();
});
