import { describe, expect, test } from "vitest";
import { TOKEN_PATTERN, redactTokens } from "../wire/secrets.ts";
import { findCredentials } from "./credentials.ts";

// Built from parts, so this file holds no text with the shape of a credential.
const body = (n: number) => "A1b2C3d4E5f6G7h8J9k0".repeat(10).slice(0, n);
const TOKENS: [string, string][] = [
  ["BRT token", `brt_${body(43)}`],
  ["BRT token", `brt_user_${body(43)}`],
  ["BRT token", `brt_mcp_0a1b2c3d_${body(43)}`],
  ["GitHub token", `github_${"pat"}_${body(40)}`],
  ["GitHub token", `ghp_${body(36)}`],
  ["GitLab token", `glpat-${body(20)}`],
  ["AWS access key ID", `AKIA${"Q7WE2RT9YU4IO5PA"}`],
  ["AWS access key ID", `ASIA${"Q7WE2RT9YU4IO5PA"}`],
  ["Slack token", `xoxb-${"123456789012"}-${body(20)}`],
  ["Slack webhook address", `https://hooks.slack.com/services/${"T01ABCD2E"}/${"B02FGHI3J"}/${body(24)}`],
  ["Anthropic API key", `sk-ant-${body(40)}`],
  ["OpenAI API key", `sk-${body(48)}`],
  ["OpenAI API key", `sk-proj-${body(30)}_${body(30)}`],
  ["npm token", `npm_${body(36)}`],
  ["Hugging Face token", `hf_${body(34)}`],
  ["OpenAI API key", `sk-svcacct-${body(60)}`],
  ["OpenAI API key", `sk-admin-${body(60)}`],
  ["GitHub token", `ghs_${"12345"}_eyJ${body(30)}.${body(30)}.${body(30)}`],
  ["GitLab token", `glsoat-${body(20)}`],
  ["GitLab token", `glft-${body(20)}`],
  ["Slack token", `xapp-1-${body(10)}-${"1234567890"}-${body(40)}`],
  ["Slack token", `xoxe-1-${body(60)}`],
  ["Slack token", `xoxe.xoxb-1-${body(60)}`],
  ["Slack token", `xoxe.xoxp-1-${"1234567890"}-${body(60)}`],
  ["Slack token", `xwfp-${"1234567890"}-${body(20)}`],
  ["Slack webhook address", `https://hooks.slack.com/triggers/${body(12)}/${"1234567890"}/${body(30)}`],
  ["Stripe webhook secret", `whsec_${body(32)}`],
  ["Atlassian token", `ATATT${"3xFfGF0"}${body(180)}=${"0A1B2C3D"}`],
  ["Atlassian token", `ATCTT${"3xFfGF0"}${body(60)}_-${body(60)}=${"0A1B2C3D"}`],
  ["Atlassian token", `ATBB${body(32)}`],
  ["Stripe secret key", `sk_live_${body(24)}`],
];

const patch = (lines: string[], path = "src/config.ts") => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1,9 +10,9 @@", ...lines, ""].join("\n");
const added = (...lines: string[]) => patch(lines.map((line) => `+${line}`));
const found = (text: string) => findCredentials(text).map(({ path, line, kind }) => ({ path, line, kind }));

const header = (name = "") => `-----BEGIN ${name}PRIVATE KEY-----`;
const footer = (name = "") => `-----END ${name}PRIVATE KEY-----`;
const BASE64 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";

describe("findCredentials", () => {
  test.each(TOKENS)("finds a %s in an added line, with its file and line", (kind, token) => {
    expect(found(patch([" const a = 1;", `+const key = "${token}";`]))).toEqual([{ path: "src/config.ts", line: 11, kind }]);
  });

  test("every token shape is one of the shapes that are redacted", () => {
    for (const [, token] of TOKENS) expect(token.replace(TOKEN_PATTERN, "")).toBe("");
  });

  test("reads only added lines", () => {
    const token = `ghp_${body(36)}`;
    expect(found(patch([`-old = "${token}"`, ` kept = "${token}"`]))).toEqual([]);
  });

  test.each([
    ["normal code", "const auth = require_admin(request)"],
    ["a NAME=value", `PASSWORD=${body(24)}`],
    ["a Bearer value", `Authorization: Bearer ${body(30)}`],
    ["a placeholder", `ghp_${"x".repeat(36)}`],
    ["the example key of AWS", `AKIAIOSFODNN7${"EXAMPLE"}`],
    ["a word in capitals", "ASIAPACIFICSOUTHEAST"],
    ["a DNA sequence", `ATATT${"ACGTTGCA".repeat(8)}`],
    ["an ambiguous DNA sequence", `ATBB${"ACGTTGCA".repeat(4)}`],
    ["a constant after ATATT", "ATATT3_MAX"],
    ["a hash that holds the letters", `sha512-${"b9"}ATATT3${body(60)}==`],
    ["a Slack placeholder", "xoxb-your-token-goes-here"],
    ["a CSS class", "sk-circle-fade-dot-before-animation-delay"],
    ["a test key of Stripe", `sk_test_${body(24)}`],
    ["a public key of Stripe", `pk_live_${body(24)}`],
    ["a Google API key", `AIza${body(35)}`],
    ["a long name after brt_", `brt_${"abcdefgh_".repeat(5).slice(0, 43)}`],
    ["a JSON web token", `eyJ${body(20)}.${body(20)}.${body(20)}`],
    ["a check for a key header", `if (text.startsWith("${header()}")) return true;`],
  ])("says nothing about %s", (_name, line) => {
    expect(found(added(line, "return true", "}"))).toEqual([]);
  });

  test("finds a private key block, at its first added line", () => {
    expect(found(added(header("RSA "), BASE64, BASE64, footer("RSA ")))).toEqual([{ path: "src/config.ts", line: 10, kind: "private key" }]);
  });

  test("finds a key in one string, and an encrypted one", () => {
    expect(found(added(`"private_key": "${header()}\\n${BASE64}\\n${BASE64}\\n${footer()}\\n",`))).toHaveLength(1);
    expect(found(added(header("RSA "), "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,00FF", "", BASE64, BASE64))).toHaveLength(1);
  });

  test("finds a new body under a header that stayed", () => {
    expect(found(patch([` ${header()}`, `-old`, `+${BASE64}`, `+${BASE64}`, ` ${footer()}`]))).toEqual([{ path: "src/config.ts", line: 11, kind: "private key" }]);
  });

  test("says nothing about a key that only the context has", () => {
    expect(found(patch([` ${header()}`, ` ${BASE64}`, ` ${BASE64}`, "+const a = 1;"]))).toEqual([]);
  });

  const token = `ghp_${body(36)}`;
  test.each([
    ["an escaped newline", `"a\\n${token}"`],
    ["an escaped tab", `"a\\t${token}"`],
    ["a byte order mark", `\uFEFF${token}`],
    ["a zero width space", `a\u200B${token}`],
    ["an escaped character", `a\\u003d${token}`],
    ["an encoded equals sign", `?token%3D${token}`],
  ])("finds a token after %s", (_name, line) => {
    expect(found(added(line))).toHaveLength(1);
  });

  test.each([
    ["newlines escaped twice", [`"{\\"key\\": \\"${header()}\\\\n${BASE64}\\\\n${BASE64}\\\\n${footer()}\\"}"`]],
    ["one line with spaces", [`KEY="${header()} ${BASE64} ${BASE64} ${footer()}"`]],
    ["comment lines", [header(), BASE64, BASE64, footer()].map((line) => `# ${line}`)],
    ["lines of // comments", [header(), BASE64, BASE64, footer()].map((line) => `  // ${line}`)],
    ["a block comment", [header(), BASE64, BASE64, footer()].map((line) => ` * ${line}`)],
    ["Python bytes", [header(), BASE64, BASE64, footer()].map((line) => `    b"${line}\\n"`)],
  ])("finds a private key in %s", (_name, lines) => {
    expect(found(added(...lines))).toMatchObject([{ kind: "private key" }]);
  });

  test.each(["glagent-server-deployment-config", "glwt-width-of-the-left-column", "glft-panel-with-long-class-name", "xapp-my-application-component-name"])("neither reports nor redacts the name %s", (name) => {
    expect(found(added(`<div class="${name}">`))).toEqual([]);
    expect(redactTokens(name)).toBe(name);
  });

  test("takes linear time on hostile text", () => {
    const size = 400_000;
    const hostile = ["sk-proj-", "-sk-", "xoxb-", "glpat-", "-----BEGIN ", "-----BEGIN PRIVATE KEY-----", "\\n", '"', "eyJ", "https://hooks.slack.com/services/T", "-ghs_1_eyJ", "\\", "\\nsk-proj-", "%3Dsk-", "# ", `${"a".repeat(40)} `, "https://hooks.slack.com/triggers/"].flatMap((part) => {
      const line = part.repeat(Math.ceil(size / part.length));
      return [added(line), added(`${line}_`), added(header(), `${line}!`)];
    });
    const started = performance.now();
    for (const text of hostile) findCredentials(text);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
