// Records one real Claude Code session as JSONL, one raw SDK message per line, scrubbed.
// Usage: node packages/testkit/scripts/record.ts --cwd <dir> --out <file.jsonl> --prompt <text> [--followup <text>]
// It costs tokens. Sessions run with the runner's read-only policy.
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { createSdkDriver } from "../../runner/src/session/sdk-driver.ts";
import { scrub } from "../src/scrub.ts";

const { values } = parseArgs({
  options: {
    cwd: { type: "string" },
    out: { type: "string" },
    prompt: { type: "string" },
    followup: { type: "string" },
    model: { type: "string" },
  },
});
if (!values.cwd || !values.out || !values.prompt) throw new Error("--cwd, --out and --prompt are required");

const session = createSdkDriver().start({ cwd: values.cwd, prompt: values.prompt, model: values.model, limits: {} });
const lines: string[] = [];
let followupSent = !values.followup;
for await (const message of session.messages) {
  lines.push(JSON.stringify(scrub(message, homedir())));
  process.stderr.write(`${message.type}${"subtype" in message ? `/${String(message.subtype)}` : ""}\n`);
  if (message.type !== "result") continue;
  if (!followupSent && values.followup) {
    followupSent = true;
    session.send(values.followup);
  } else {
    await session.stop();
  }
}
writeFileSync(values.out, `${lines.join("\n")}\n`);
process.stderr.write(`wrote ${lines.length} messages to ${values.out}\n`);
