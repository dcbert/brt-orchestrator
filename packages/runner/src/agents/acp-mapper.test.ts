import { expect, it } from "vitest";
import { MAX_MESSAGE_TEXT } from "../hub/event-guard.ts";
import { ACP_TURN, ACP_UPDATE, AcpMapper } from "./acp-mapper.ts";
import { AGENT_PROFILES, agentSandboxNote } from "./profiles.ts";

const update = (fields: Record<string, unknown>) => ({ type: ACP_UPDATE, update: fields });
const events = (mapper: AcpMapper, ...messages: Parameters<AcpMapper["map"]>[0][]) => messages.flatMap((message) => mapper.map(message)).map(({ event }) => event);

it("waits for the input of a call that is announced without it, and names a changed file", () => {
  const mapper = new AcpMapper("grok");
  const call = { toolCallId: "c1", kind: "edit", title: "Edit" };
  expect(events(mapper, update({ sessionUpdate: "tool_call", ...call, status: "pending", rawInput: {} }))).toEqual([]);
  expect(
    events(
      mapper,
      update({ sessionUpdate: "tool_call_update", ...call, status: "in_progress", rawInput: { file_path: "a.js" } }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "diff", path: "/w/a.js", oldText: "a", newText: "b" }] }),
    ),
  ).toEqual([
    { type: "tool.started", tool_use_id: "c1", name: "edit", input: { file_path: "a.js" } },
    { type: "tool.finished", tool_use_id: "c1", is_error: false, output: "changed /w/a.js", truncated: false },
  ]);
});

it("cuts a long output and marks a call that failed", () => {
  const mapper = new AcpMapper("grok");
  const [, finished] = events(mapper, update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", content: [{ type: "content", content: { type: "text", text: "x".repeat(30_000) } }] }));
  expect(finished).toMatchObject({ type: "tool.finished", is_error: true, truncated: true, output: "x".repeat(20_000) });
});

it.each([
  ["cancelled", "error"],
  ["refusal", "error"],
  ["max_tokens", "error"],
  ["something_new", "error"],
  ["max_turn_requests", "max_turns"],
  ["end_turn", "success"],
])("reads the stop reason %s as %s", (stopReason, outcome) => {
  const ended = events(new AcpMapper("grok"), { type: ACP_TURN, result: { stopReason }, sent: true, model_calls: 1, duration_ms: 1 }).at(-1);
  expect(ended).toMatchObject({ type: "turn.ended", outcome, usage: { incomplete: true } });
});

it("starts Grok without questions, without a shared process and with the address of the login proxy", () => {
  const { grok } = AGENT_PROFILES;
  expect(grok.args({ model: "grok-4.6" })).toEqual(["agent", "--model", "grok-4.6", "--always-approve", "--no-leader", "stdio"]);
  expect(grok.args({ model: undefined })).not.toContain("--model");
  for (const url of ["http://127.0.0.1:81", "http://127.0.0.1:81/", "http://127.0.0.1:81/v1"]) expect(grok.env(url).GROK_CLI_CHAT_PROXY_BASE_URL).toBe("http://127.0.0.1:81/v1");
});

it("does not name a tool of Claude in the note of the sandbox", () => {
  for (const write of [true, false]) expect(agentSandboxNote({ write, network: write })).not.toMatch(/Bash|Read tool|Claude Code/);
});

it("keeps a message without an end inside the limit of an event, and says that it was cut", () => {
  const mapper = new AcpMapper("grok");
  const chunk = { type: ACP_UPDATE, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b".repeat(30_000) } } };
  for (let n = 0; n < 100; n++) mapper.map(chunk);
  const [event] = mapper.map({ type: ACP_UPDATE, update: { sessionUpdate: "response_completed" } });
  const text = (event?.event as { text: string }).text;
  expect(text).toHaveLength(MAX_MESSAGE_TEXT);
  expect(text).toMatch(/the rest of this message is dropped, it is too long\]$/);
  mapper.map({ type: ACP_UPDATE, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "next" } } });
  expect(mapper.map({ type: ACP_UPDATE, update: { sessionUpdate: "response_completed" } })[0]?.event).toEqual({ type: "message.assistant", text: "next" });
});
