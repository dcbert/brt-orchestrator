import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Event } from "@brt/protocol";
import { MAX_TOOL_OUTPUT } from "./mapping.ts";
import { REDACTED, collectSecretValues, redactText, secretValuesFromEnv } from "./redact.ts";
import { TerminalSessions, hookToolOutput } from "./terminal.ts";

const ghp = `ghp_${"A".repeat(36)}`;
const gho = `gho_${"B".repeat(36)}`;
const githubPat = `github_pat_${"a".repeat(22)}_${"b".repeat(59)}`;
const glpat = `glpat-${"c".repeat(20)}`;
const glptt = `glptt-${"d".repeat(20)}`;
const akia = `AKIA${"IOSFODNN7EXAMPLE"}`;
const asia = `ASIA${"IOSFODNN7EXAMPLE"}`;
const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const slack = `xoxb-${"123456789012"}-${"123456789012"}-${"AbCdEfGhIjKlMnOpQrStUvWx"}`;
const slackHook = `https://hooks.slack.com/services/${"T0123ABCD"}/${"B0123ABCD"}/${"abcdefghijklmnopqrstuvwx"}`;
const anthropic = `sk-ant-${"e".repeat(24)}`;
const openai = `sk-proj-${"f".repeat(24)}`;
const npm = `npm_${"g".repeat(36)}`;
const hf = `hf_${"h".repeat(24)}`;
const google = `AIza${"i".repeat(35)}`;
const stripe = `sk_live_${"j".repeat(24)}`;
const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const bearer = `ya29.${"a0AfH6SMExampleTokenValue123"}`;
const basic = "dXNlcjpzM2NyZXQtcGFzcy1vdmVyLXRoaXJ0eQ==";
const custom = "k7Qp9sLm2Xv8Nw4Rt6Yb1Za3Cd5Ef";
const sha = "0123456789abcdef0123456789abcdef01234567";
const privateKey = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW", "-----END OPENSSH PRIVATE KEY-----"].join("\n");

const envDump = [
  "PORT=3000",
  "NODE_ENV=development",
  "DEBUG=true",
  `REV=${sha}`,
  `GITHUB_TOKEN=${ghp}`,
  `GITLAB_TOKEN=${glpat}`,
  `AWS_ACCESS_KEY_ID=${akia}`,
  `AWS_SECRET_ACCESS_KEY=${awsSecret}`,
  `API_TOKEN="${custom}"`,
  `CUSTOM=${custom}`,
  "DATABASE_URL=postgres://app:s3cret-pass-99@db.internal:5432/app",
  "export NPM_TOKEN=" + npm,
  "# kept comment",
  "plain line about the build",
  privateKey,
  `Authorization: Bearer ${bearer}`,
  `Authorization: Basic ${basic}`,
].join("\n");

describe("hook redaction", () => {
  it.each([
    ["machine token", `brt_${"k".repeat(43)}`],
    ["login token", `brt_ui_${"l".repeat(42)}-`],
    ["user token", `brt_user_${"m".repeat(43)}`],
    ["GitHub PAT", ghp],
    ["GitHub OAuth token", gho],
    ["GitHub fine-grained PAT", githubPat],
    ["GitLab PAT", glpat],
    ["GitLab pipeline token", glptt],
    ["AWS access key", akia],
    ["AWS temporary key", asia],
    ["Slack token", slack],
    ["Slack webhook", slackHook],
    ["Anthropic key", anthropic],
    ["OpenAI project key", openai],
    ["npm token", npm],
    ["Hugging Face token", hf],
    ["Google API key", google],
    ["Stripe key", stripe],
    ["JWT", jwt],
  ])("redacts a %s", (_name, token) => {
    const text = redactText(`please use ${token} now`);
    expect(text).not.toContain(token);
    expect(text).toContain(REDACTED);
    expect(text).toContain("please use");
    expect(text).toContain("now");
  });

  it("redacts a private key block, bearer and basic credentials, and a password in a URL", () => {
    const text = redactText(`start\n${privateKey}\nend\nAuthorization: Bearer ${bearer}\nAuthorization: Basic ${basic}\npostgres://app:s3cret-pass-99@db.internal/app`);
    expect(text).not.toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(text).not.toContain("b3BlbnNzaC1rZXk");
    expect(text).not.toContain(bearer);
    expect(text).not.toContain(basic);
    expect(text).not.toContain("s3cret-pass-99");
    expect(text).toContain(`Bearer ${REDACTED}`);
    expect(text).toContain(`postgres://${REDACTED}@db.internal/app`);
    expect(text).toContain("start");
    expect(text).toContain("end");
  });

  it("redacts a .env dump and leaves ordinary lines", () => {
    const text = redactText(envDump);
    for (const secret of [ghp, glpat, akia, awsSecret, custom, npm, bearer, basic, "s3cret-pass-99", "BEGIN OPENSSH PRIVATE KEY", "b3BlbnNzaC1rZXk"]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).toContain("PORT=3000");
    expect(text).toContain("NODE_ENV=development");
    expect(text).toContain("DEBUG=true");
    expect(text).toContain(`REV=${sha}`);
    expect(text).toContain("# kept comment");
    expect(text).toContain("plain line about the build");
    expect(text).toContain(`API_TOKEN="${REDACTED}"`);
    expect(text).toContain(REDACTED);
  });

  it("leaves prose, a git url and a commit sha", () => {
    const text = "list the files\nhttps://github.com/dcbert/brt-orchestrator\ngit@github.com:dcbert/brt-orchestrator.git\n" + sha;
    expect(redactText(text)).toBe(text);
  });

  it("redacts secret-named values from the environment and not ordinary ones", () => {
    const known = secretValuesFromEnv({
      PATH: "/usr/bin:/usr/local/bin",
      GH_TOKEN: "not-a-known-shape-99",
      PORT: "3000",
      AUTHOR: "Jane Austen",
      TOKEN_COUNT: "123456789",
      BRT_RUNNER_TOKEN: "runner-token-value-99",
    });
    expect(known).toEqual(expect.arrayContaining(["not-a-known-shape-99", "runner-token-value-99"]));
    expect(known).not.toContain("/usr/bin:/usr/local/bin");
    expect(known).not.toContain("3000");
    expect(known).not.toContain("Jane Austen");
    expect(known).not.toContain("123456789");
    const text = redactText("token is not-a-known-shape-99 and runner-token-value-99 on PATH /usr/bin:/usr/local/bin", known);
    expect(text).not.toContain("not-a-known-shape-99");
    expect(text).not.toContain("runner-token-value-99");
    expect(text).toContain("/usr/bin:/usr/local/bin");
  });
});

describe("secret files", () => {
  let home: string;
  let repo: string;
  const passphrase = "correct-horse-battery-staple";
  const keyLine = `Aa1${"b".repeat(20)}${"C".repeat(20)}`;
  const hookSecret = "ab".repeat(32);
  const example = "example-token-should-stay-99";

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "brt-redact-home-")));
    repo = realpathSync(mkdtempSync(join(tmpdir(), "brt-redact-repo-")));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it("reads credential files under the home folder and .env in the session, and skips examples and links", () => {
    mkdirSync(join(home, ".aws"));
    mkdirSync(join(home, ".config", "brt"), { recursive: true });
    mkdirSync(join(home, ".ssh"));
    mkdirSync(join(home, ".local", "share", "brt"), { recursive: true });
    writeFileSync(join(home, ".aws", "credentials"), `[default]\naws_secret_access_key = ${awsSecret}\n`);
    writeFileSync(join(home, ".config", "brt", "runner.env"), "BRT_RUNNER_TOKEN=runner-token-value-99\nPORT=3000\n");
    writeFileSync(join(home, ".git-credentials"), "https://user:s3cret-pass-99@github.com\n");
    writeFileSync(join(home, ".local", "share", "brt", "hook-secret"), `${hookSecret}\n`);
    writeFileSync(join(home, ".ssh", "id_ed25519"), `-----BEGIN OPENSSH PRIVATE KEY-----\n${keyLine}\n-----END OPENSSH PRIVATE KEY-----\n`);
    writeFileSync(join(home, ".env.example"), `EXAMPLE_TOKEN=${example}\n`);
    writeFileSync(join(repo, ".env"), `DB_PASSWORD=${passphrase}\nPORT=3000\n`);
    writeFileSync(join(repo, ".env.example"), `EXAMPLE_TOKEN=${example}\n`);
    const linked = join(home, "outside.env");
    writeFileSync(linked, "LINKED_TOKEN=linked-secret-value-99\n");
    symlinkSync(linked, join(repo, ".envrc"));

    const known = collectSecretValues({ home, dirs: [repo] });
    const sentence = `db ${passphrase} aws ${awsSecret} runner runner-token-value-99 git s3cret-pass-99 hook ${hookSecret} line ${keyLine} example ${example} linked linked-secret-value-99`;
    const text = redactText(sentence, known);
    for (const secret of [passphrase, awsSecret, "runner-token-value-99", "s3cret-pass-99", hookSecret, keyLine]) expect(text, secret).not.toContain(secret);
    expect(text).toContain(example);
    expect(text).toContain("linked-secret-value-99");
    expect(redactText(sentence)).toContain(passphrase);
    expect(redactText(sentence)).toContain(keyLine);
  });
});

describe("terminal hook payloads", () => {
  let root: string;
  let repo: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-redact-term-")));
    repo = join(root, "solar");
    mkdirSync(repo);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("redacts prompts, tool inputs and tool outputs before they are emitted, and caps tool output", () => {
    writeFileSync(join(repo, ".env"), `DB_PASSWORD=correct-horse-battery-staple\nAWS_SECRET_ACCESS_KEY=${awsSecret}\n`);
    const emitted: { event: Event }[] = [];
    const sessions = new TerminalSessions({
      repos: new Map([["solar", repo]]),
      own_roots: [],
      hook_all: false,
      file: null,
      emit: (_run, _session, _agent, event) => emitted.push({ event }),
      announce: () => {},
      log: () => {},
      home: root,
    });
    const base = { session_id: "s1", cwd: repo, transcript_path: "/x", permission_mode: "default" };
    sessions.handle({
      payload: { ...base, hook_event_name: "UserPromptSubmit", prompt: `read the password correct-horse-battery-staple and ${ghp}` },
      brt_run_id: "",
    });
    sessions.handle({
      payload: { ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: `echo ${ghp}`, description: "List" } },
      brt_run_id: "",
    });
    sessions.handle({
      payload: {
        ...base,
        hook_event_name: "PostToolUse",
        tool_use_id: "toolu_1",
        tool_response: { stdout: `correct-horse-battery-staple\n${ghp}\n${"x".repeat(MAX_TOOL_OUTPUT)}`, stderr: "" },
      },
      brt_run_id: "",
    });
    sessions.handle({
      payload: { ...base, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: `the key was ${awsSecret}` },
      brt_run_id: "",
    });
    const blob = JSON.stringify(emitted);
    expect(blob).not.toContain("correct-horse-battery-staple");
    expect(blob).not.toContain(ghp);
    expect(blob).not.toContain(awsSecret);
    expect(blob).toContain(REDACTED);
    const finished = emitted.find((e) => e.event.type === "tool.finished");
    expect(finished?.event).toMatchObject({ type: "tool.finished", truncated: true });
    if (finished?.event.type === "tool.finished") expect(finished.event.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    const started = emitted.find((e) => e.event.type === "tool.started");
    expect(started?.event).toMatchObject({ type: "tool.started", input: { command: `echo ${REDACTED}`, description: "List" } });
    for (const item of emitted) expect(Event.safeParse(item.event).success, item.event.type).toBe(true);
  });

  it("cuts tool output at the same cap after redaction, including a token at the cut", () => {
    const token = `ghp_${"c".repeat(36)}`;
    const got = hookToolOutput(`${"x".repeat(MAX_TOOL_OUTPUT)}\n${token}`);
    expect(got.truncated).toBe(true);
    expect(got.output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(got.output).not.toContain("ghp_");
    expect(got.output).not.toContain("c".repeat(20));
    expect(hookToolOutput({ stdout: `out ${ghp}`, stderr: "err" })).toEqual({ output: `out ${REDACTED}\nerr`, truncated: false });
  });
});

describe("redactText on a long hostile text", () => {
  const blocks: [string, string][] = [
    ["letters", "a".repeat(400_000)],
    ["tokens that never end", "-eyJ".repeat(100_000)],
    ["blanks inside a value", `token=a${" ".repeat(400_000)}b`],
    ["blanks and a line separator after =", `token=${" ".repeat(400_000)}\u2028`],
    ["blanks and a line separator after :", `token:${" ".repeat(400_000)}\u2028`],
    ["quotes and a line separator", `token=${'"'.repeat(400_000)}\u2028`],
    ["key headers", "-----BEGIN PRIVATE KEY-----".repeat(15_000)],
    ["lines of key headers", "-----BEGIN PRIVATE KEY-----\n".repeat(40_000)],
  ];
  // Quadratic takes minutes here, linear well under a second.
  it.each(blocks)("takes time linear in %s", (_name, text) => {
    const before = performance.now();
    redactText(text);
    expect(performance.now() - before).toBeLessThan(5000);
  });

  it("keeps the separator of a JSON field", () => {
    expect(redactText('{"token":"abcdefgh1234","password" :  "abcdefgh1234"}')).toBe('{"token":"[redacted]","password" :  "[redacted]"}');
  });

  it("keeps quotes and comments as before", () => {
    expect(redactText('DB_PASSWORD="hunter2hunter2" # prod')).toBe('DB_PASSWORD="[redacted]" # prod');
    expect(redactText("DB_PASSWORD=hunter2hunter2  # prod")).toBe("DB_PASSWORD=[redacted]  # prod");
  });
});
