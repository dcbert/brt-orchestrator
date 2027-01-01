import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { expect, it } from "vitest";
import { AcpConnection, type AcpHandlers, type AcpLimits } from "./acp-connection.ts";

function connect(handlers: Partial<AcpHandlers> = {}, limits: Partial<AcpLimits> = {}) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  const rpc = new AcpConnection(child as unknown as ChildProcessWithoutNullStreams, "Fake", { notification: () => undefined, request: () => undefined, ...handlers }, limits);
  return { child, rpc, failed: rpc.request("wait", {}).then(() => "answered", (err: Error) => err.message) };
}
const boom = () => {
  throw new RangeError("Maximum call stack size exceeded");
};

// An error thrown out of a listener would fail the test here, and end the runner there.
it("fails only its own session when a message cannot be handled or answered", async () => {
  const note = connect({ notification: boom });
  note.child.stdout.write('{"method":"x"}\n');
  expect(await note.failed).toBe("a message of Fake could not be handled: Maximum call stack size exceeded");
  const asked = connect({ request: boom });
  asked.child.stdout.write('{"method":"x","id":1}\n');
  expect(await asked.failed).toContain("could not be handled");
  const answer = connect({ request: () => ({ not_json: 1n }) });
  answer.child.stdout.write('{"method":"x","id":1}\n');
  expect(await answer.failed).toContain("could not be handled");
});

it("survives an error of every stream", async () => {
  const { child, rpc, failed } = connect();
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.emit("error", new Error("EIO"));
  rpc.fail("over");
  expect(await failed).toBe("over");
});

it("reads a line that comes in many pieces, and limits the bytes of a line and of a turn", async () => {
  const seen: unknown[] = [];
  const { child, rpc } = connect({ notification: (_method, params) => void seen.push(params) });
  for (const byte of Buffer.from('{"method":"x","params":{"a":"è"}}\n{"method":"y","params":{}}\n')) child.stdout.write(Buffer.from([byte]));
  await new Promise((resolve) => setImmediate(resolve));
  expect(seen).toEqual([{ a: "è" }, {}]);
  rpc.fail("over");
  const line = connect({}, { line_bytes: 10 });
  line.child.stdout.write("x".repeat(11));
  expect(await line.failed).toBe("Fake sent a line of more than 10 bytes");
  const turn = connect({}, { received_bytes: 100 });
  for (let n = 0; n < 10; n++) turn.child.stdout.write('{"method":"x"}\n');
  expect(await turn.failed).toBe("Fake sent more than 100 bytes in one turn");
});

it("reads no more while the last messages wait, and reads on after a failure", async () => {
  let waiting = true;
  const { child, rpc } = connect({ behind: () => waiting });
  child.stdout.write('{"method":"x"}\n');
  await new Promise((resolve) => setImmediate(resolve));
  expect(child.stdout.isPaused()).toBe(true);
  waiting = false;
  rpc.resume();
  expect(child.stdout.isPaused()).toBe(false);
  waiting = true;
  child.stdout.write('{"method":"x"}\n');
  await new Promise((resolve) => setImmediate(resolve));
  expect(child.stdout.isPaused()).toBe(true);
  rpc.fail("over");
  expect(child.stdout.isPaused()).toBe(false);
});

it("shows the start of a line that is not JSON, and no secret of it", async () => {
  const { child, failed } = connect();
  child.stdout.write("error: cannot open the config API_KEY=sk-ant-REDACTED\n");
  const text = await failed;
  expect(text).toContain("sent a line that is not JSON: \"error: cannot open the config");
  expect(text).not.toContain("abcdefghij");
});
