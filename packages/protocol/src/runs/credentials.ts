import { splitPatch } from "./patch.ts";

// Credentials in the added lines of a captured patch, for a warning. The patch stays as it is: it is the evidence, and
// a hidden line cannot be reviewed. Only shapes that are certain, because a warning that is often wrong is ignored. No
// NAME=value and no Bearer or Basic value: normal code has them. No finding is not a proof that there is no credential.
// The patch can be long and hostile: every pattern takes time linear in it (credentials.test.ts).

// real: false for a match that is a placeholder or an identifier and not a credential.
type Shape = { kind: string; pattern: string; real?: (value: string) => boolean };

// The prefixes of TOKEN_PATTERN. Left out, because normal code and test data hold them often: AIDA and AROA (ids of
// users and roles, not credentials), pk_ keys of Stripe (public), Google API keys (often public by design), the test mode
// keys of Stripe, and JSON web tokens (examples and public keys of web applications). Narrowed: "sk-" alone is also a CSS
// class of common libraries, "hf_" and "brt_" start identifiers, and documentation writes "xoxb-your-token".
const digit = (value: string) => /\d/.test(value);
const SHAPES: Shape[] = [
  { kind: "BRT token", pattern: "brt_(?:ui_|user_)?[A-Za-z0-9_-]{43}", real: digit },
  { kind: "BRT token", pattern: "brt_mcp_[0-9a-f]{8}_[A-Za-z0-9_-]{43}", real: digit },
  { kind: "GitHub token", pattern: "github_pat_[A-Za-z0-9_]{22,}" },
  { kind: "GitHub token", pattern: "gh[pousr]_[A-Za-z0-9]{36}" },
  // The longer form of an app installation token: an app id and a JSON web token.
  { kind: "GitHub token", pattern: "ghs_[A-Za-z0-9]{1,40}_eyJ[A-Za-z0-9_-]{10,1000}\\.[A-Za-z0-9_-]{10,1000}\\.[A-Za-z0-9_-]{10,1000}" },
  { kind: "GitLab token", pattern: "gl(?:pat|ptt|dt|rt|rtr|cbt|oas|ft|soat|jsrt|imt|agent|wt|ffct|hcat)-[A-Za-z0-9_-]{20,}", real: digit },
  { kind: "AWS access key ID", pattern: "AKIA[A-Z0-9]{16}" },
  // "ASIA" starts words in capital letters.
  { kind: "AWS access key ID", pattern: "ASIA[A-Z0-9]{16}", real: digit },
  // A rotating token; its inner "xoxb-" is not reported a second time.
  { kind: "Slack token", pattern: "xoxe\\.xox[bp]-[A-Za-z0-9-]{20,}", real: digit },
  { kind: "Slack token", pattern: "(?<!xoxe\\.)xox[baprs]-[A-Za-z0-9-]{10,}", real: (v) => /\d{8}/.test(v) },
  { kind: "Slack token", pattern: "(?:xapp|xwfp|xoxe)-[A-Za-z0-9-]{20,}", real: digit },
  { kind: "Slack webhook address", pattern: "https://hooks\\.slack\\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]+" },
  { kind: "Slack webhook address", pattern: "https://hooks\\.slack\\.com/triggers/[A-Za-z0-9/_-]{20,}", real: digit },
  { kind: "Anthropic API key", pattern: "sk-ant-[A-Za-z0-9_-]{20,}", real: digit },
  { kind: "OpenAI API key", pattern: "sk-[A-Za-z0-9]{32,}", real: digit },
  { kind: "OpenAI API key", pattern: "sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}", real: digit },
  { kind: "npm token", pattern: "npm_[A-Za-z0-9]{36}" },
  { kind: "Hugging Face token", pattern: "hf_[A-Za-z0-9]{34}" },
  { kind: "Stripe secret key", pattern: "(?:sk|rk)_live_[A-Za-z0-9]{16,}" },
  { kind: "Atlassian token", pattern: "AT(?:ATT|CTT)3[A-Za-z0-9_-]{20,}(?:=[A-Fa-f0-9]{8})?" },
  { kind: "Atlassian token", pattern: "ATBB[A-Za-z0-9]{32}", real: digit },
  { kind: "Stripe webhook secret", pattern: "whsec_[A-Za-z0-9]{24,}", real: digit },
];
// A token starts a word. The "n" of "\n", the digits of "\uFEFF" and those of "%3D" end one in the text of a string or
// an address.
const START = "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt])|(?<=\\\\u[0-9A-Fa-f]{4})|(?<=%[0-9A-Fa-f]{2}))";
const PATTERNS = SHAPES.map((shape) => ({ ...shape, regex: new RegExp(`${START}(?:${shape.pattern})(?![A-Za-z0-9_])`, "g") }));

// Documentation writes "ghp_xxxxxxxx" or "AKIA...EXAMPLE"; a random token has no such run.
const PLACEHOLDER = /(.)\1{7}|EXAMPLE/;

const KEY_HEADER = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
// Base64 of a private key. A header alone is normal code, such as a check for a key file.
const KEY_BODY_MIN = 64;

// value: what was found. It is for the caller to compare findings and must not be stored or shown.
export type CredentialHit = { path: string; line: number; kind: string; value: string };

// What stands around the base64 of a key when the line is indented, quoted or a part of a longer string.
const AROUND = new Set([..." \t\r\"'`+,;)"]);

// A key that stands on one line with spaces for its line ends has long pieces; words of code do not.
const PIECE_MIN = 40;

// The base64 characters that a line adds to a key, or null when the line is something else. Trimmed by hand: a pattern
// anchored at the end takes quadratic time on a long line. For the same reason a run of backslashes is matched whole.
function keyText(text: string): string | null {
  const plain = text
    .replace(/\\+[rn]?/g, (found) => (found.endsWith("\\") ? found : ""))
    // A comment mark, and the prefix of a Python bytes string.
    .replace(/^\s*(?:(?:#+|\*|\/\/(?=\s))\s*)?(?:[rbf]{1,2}(?=["']))?/, "");
  let start = 0;
  let end = plain.length;
  while (start < end && AROUND.has(plain.charAt(start))) start++;
  while (end > start && AROUND.has(plain.charAt(end - 1))) end--;
  const pieces = plain.slice(start, end).split(/[ \t]+/);
  if (pieces.some((piece, i) => i < pieces.length - 1 && piece.length < PIECE_MIN)) return null;
  const body = pieces.join("");
  return /^[A-Za-z0-9+/=]*$/.test(body) ? body : null;
}

export function findCredentials(patch: string): CredentialHit[] {
  const out: CredentialHit[] = [];
  for (const file of splitPatch(patch)) {
    let key: { line: number | undefined; size: number; value: string } | null = null;
    const close = () => {
      if (key !== null && key.line !== undefined && key.size >= KEY_BODY_MIN) out.push({ path: file.path, line: key.line, kind: "private key", value: key.value });
      key = null;
    };
    for (const { kind: change, text, line } of file.lines) {
      // Removed lines are not part of the new file.
      if (change === "del" || line === undefined) continue;
      const added = change === "add";
      if (added) {
        for (const shape of PATTERNS) {
          for (const match of text.matchAll(shape.regex)) {
            const value = match[0];
            if (!PLACEHOLDER.test(value) && (shape.real?.(value) ?? true)) out.push({ path: file.path, line, kind: shape.kind, value });
          }
        }
      }
      // A key is reported at its first added line. A new body under an old header is found too.
      const header = KEY_HEADER.exec(text);
      let rest = text;
      if (header !== null) {
        close();
        key = { line: added ? line : undefined, size: 0, value: "" };
        rest = text.slice(header.index + header[0].length);
      }
      if (key === null) continue;
      const end = rest.indexOf("-----END ");
      const body = keyText(end < 0 ? rest : rest.slice(0, end));
      // Headers of an encrypted or armored key stand before the body.
      if (body === null && key.size === 0 && /^\s*(?:Proc-Type|DEK-Info|Version|Comment):/.test(rest)) continue;
      if (body !== null && added && body.length > 0) {
        key.line ??= line;
        key.size += body.length;
        key.value += body.slice(0, KEY_BODY_MIN);
      }
      if (body === null || end >= 0) close();
    }
    close();
  }
  return out;
}
