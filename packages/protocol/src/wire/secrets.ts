// Credential shapes, shared by the runner (hooks, event text) and the server (memory text).
// The text can be long and hostile, so every pattern takes time linear in it: a new one must not scan the same run of
// characters from more than a few starts (secrets-time.test.ts).

// What is stored instead of a secret. The same text every time, so a value cannot be recovered from it.
export const REDACTED = "[redacted]";

export const TOKEN_PATTERN = new RegExp(
  [
    // Before the shape below, which would else match the start of this one and leave the rest of the token.
    "brt_mcp_[0-9a-f]{8}_[A-Za-z0-9_-]{43}",
    "brt_(?:ui_|user_)?[A-Za-z0-9_-]{43}",
    "github_pat_[A-Za-z0-9_]{22,}",
    "gh[pousr]_[A-Za-z0-9]{36}",
    "gl(?:pat|ptt|dt|rt|cbt)-[A-Za-z0-9_-]{20,}",
    // With a digit: without it these starts are those of normal names, such as "glwt-width-of-the-left-column".
    "gl(?:rtr|oas|ft|soat|jsrt|imt|agent|wt|ffct|hcat)-(?=[A-Za-z0-9_-]{0,200}[0-9])[A-Za-z0-9_-]{20,}",
    "ghs_[A-Za-z0-9]{1,40}_eyJ[A-Za-z0-9_-]{10,1000}\\.[A-Za-z0-9_-]{10,1000}\\.[A-Za-z0-9_-]{10,1000}",
    "(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}",
    "xox[baprs]-[A-Za-z0-9-]{10,}",
    "xoxe\\.xox[bp]-(?=[A-Za-z0-9-]{0,200}[0-9])[A-Za-z0-9-]{20,}",
    "(?:xapp|xwfp|xoxe)-(?=[A-Za-z0-9-]{0,200}[0-9])[A-Za-z0-9-]{20,}",
    "AT(?:ATT|CTT)3[A-Za-z0-9_-]{20,}(?:=[A-Fa-f0-9]{8})?",
    "ATBB(?=[A-Za-z]{0,31}[0-9])[A-Za-z0-9]{32}",
    "whsec_(?=[A-Za-z0-9]{0,200}[0-9])[A-Za-z0-9]{24,}",
    "sk-ant-[A-Za-z0-9_-]{20,}",
    "sk-(?:proj-)?[A-Za-z0-9_-]{20,}",
    "npm_[A-Za-z0-9]{36}",
    "hf_[A-Za-z0-9]{20,}",
    "AIza[0-9A-Za-z_-]{35}",
    "(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}",
    // The first part stops before another "-eyJ" that is long enough to be a start of its own.
    "eyJ(?:[A-Za-z0-9_]|-(?!eyJ[A-Za-z0-9_-]{10})){10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}",
    "https://hooks\\.slack\\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]+",
    "https://hooks\\.slack\\.com/triggers/(?=[A-Za-z0-9/_-]{0,200}[0-9])[A-Za-z0-9/_-]{20,}",
  ]
    .map((shape) => `(?<![A-Za-z0-9_])(?:${shape})(?![A-Za-z0-9_])`)
    .join("|"),
  "g",
);
export const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
// The scheme is looked for backwards from "://". The group holds only "://": a replacement puts it back after the scheme.
export const USERINFO_PATTERN = /(:\/\/)(?<=[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi;
export const BEARER_PATTERN = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9\-._~+/]{16,}={0,2}/gi;

// A header after the last end has no end, and the pattern would search the rest of the text from each such header.
export function redactPrivateKeys(text: string, replace: (key: string) => string = () => REDACTED): string {
  let end = 0;
  for (const found of text.matchAll(/-----END [A-Z0-9 ]*PRIVATE KEY-----/g)) end = found.index + found[0].length;
  return end === 0 ? text : text.slice(0, end).replace(PRIVATE_KEY_PATTERN, (key) => replace(key)) + text.slice(end);
}

// Private keys, passwords in URLs, known token shapes and Bearer or Basic values. Nothing that needs a file or the environment.
export function redactTokens(text: string): string {
  return redactPrivateKeys(text)
    .replace(USERINFO_PATTERN, (_match, scheme: string) => `${scheme}${REDACTED}@`)
    .replace(TOKEN_PATTERN, REDACTED)
    .replace(BEARER_PATTERN, (_match, prefix: string) => `${prefix}${REDACTED}`);
}

// How much of a text of a stranger is read at all. redactTokens takes quadratic time on a long word.
export const REDACT_INPUT = 4_000;

// The start of the text, redacted. A word or a private key that the cut went through is left out as a whole, so that no
// part of a secret stays.
export function redactStart(text: string, max = REDACT_INPUT): { text: string; cut: boolean } {
  if (text.length <= max) return { text: redactTokens(text), cut: false };
  let end = max;
  while (end > 0 && !/\s/.test(text.charAt(end)) && !/\s/.test(text.charAt(end - 1))) end--;
  const head = redactTokens(text.slice(0, end));
  const open = head.search(/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY/);
  return { text: open < 0 ? head : head.slice(0, open), cut: true };
}
