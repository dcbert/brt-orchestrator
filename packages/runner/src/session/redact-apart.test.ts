import { describe, expect, it } from "vitest";
import { redactApart } from "./redact-apart.ts";

const thread = (code: string): URL => new URL(`data:text/javascript,${encodeURIComponent(code)}`);

describe("redactApart", () => {
  it.each([
    ["before it is ready", "process.exit(3)", 3],
    ["while it works", 'import { parentPort } from "node:worker_threads"; parentPort.postMessage("ready"); setImmediate(() => process.exit(0))', 0],
  ])("fails when the thread ends by itself %s", async (_when, code, status) => {
    await expect(redactApart(["text"], [], 60_000, thread(code))).rejects.toThrow(`the redaction thread ended with code ${status}`);
  });
});
