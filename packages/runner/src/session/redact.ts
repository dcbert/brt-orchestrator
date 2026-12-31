import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { basename, join } from "node:path";
import { BEARER_PATTERN as BEARER, REDACTED, redactPrivateKeys, TOKEN_PATTERN as TOKEN, USERINFO_PATTERN as USERINFO } from "@brt/protocol";
import { HOME_SECRETS, REPO_SECRETS } from "../sandbox/sandbox.ts";

export { REDACTED };

const MIN_VALUE = 8;
const MAX_VALUE = 4_096;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_HOME_FILES = 40;
const MAX_VALUES = 500;

// .env.example and its cousins hold placeholders, not live secrets.
const SESSION_ENV_FILES = [".env", ".env.local", ".env.development", ".env.production", ".envrc", ".npmrc"];
const SKIP_DIRS = new Set(["projects", "sessions", "debug", "plugins", "cache", "node_modules", "history", "todos", "ide"]);
const PLACEHOLDER = /^(?:true|false|null|none|undefined|changeme|placeholder|example|test|secret|password|passwd|token|your[-_]?token|todo|xxx+|redacted|\[redacted\])$/i;

const JSON_FIELD = /"([A-Za-z_][A-Za-z0-9_.-]*)"(\s*:\s*)"([^"\\]*)"/g;
const ASSIGN_EQ = /^(\s*(?:-\s+)?(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)([\s\S]*)$/;
const ASSIGN_COLON = /^(\s*(?:-\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*:\s*)([\s\S]*)$/;
const SECRET_FILE = /^(?:\.env(?:\.(?!example(?:\.|$)|sample(?:\.|$)|template(?:\.|$))[A-Za-z0-9._-]+)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.gitconfig|runner\.env|credentials(?:\.[A-Za-z0-9]+)?|\.credentials\.json|hosts\.ya?ml|token|stored_tokens|hook-secret|config(?:\.json)?|id_(?:rsa|ed25519|ecdsa|dsa)|[\w.-]+\.(?:pem|key))$/i;

// A name that carries a credential. Plurals match (credentials, tokens); a longer word (secretary, tokenizer) does not.
function isSecretName(name: string): boolean {
  if (/(?:count|limit|size|ttl|timeout|length|budget|usage)/i.test(name)) return false;
  return /(?:^|[^A-Za-z])(?:secrets?|passwords?|passwd|credentials?|api_?keys?|access_?keys?|private_?keys?|(?:api_?)?tokens?|pwd|auth)(?![A-Za-z])/i.test(name);
}

function highEntropy(value: string): boolean {
  if (value.length < 20) return false;
  let lower = false;
  let upper = false;
  let digit = false;
  let symbol = false;
  const freq = new Map<string, number>();
  for (const ch of value) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
    if (ch >= "a" && ch <= "z") lower = true;
    else if (ch >= "A" && ch <= "Z") upper = true;
    else if (ch >= "0" && ch <= "9") digit = true;
    else symbol = true;
  }
  // A digit plus a capital or a symbol: a hex sha (lower and digits) and an ordinary URL stay.
  if (!lower && !upper) return false;
  if (!digit || (!upper && !symbol)) return false;
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy >= 3.5;
}

function shouldRedactValue(name: string, value: string): boolean {
  if (value.length < MIN_VALUE || value.length > MAX_VALUE) return false;
  if (value === REDACTED || PLACEHOLDER.test(value)) return false;
  if (isSecretName(name)) return true;
  return highEntropy(value);
}

function keep(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length < MIN_VALUE || trimmed.length > MAX_VALUE || trimmed === REDACTED || REDACTED.includes(trimmed) || PLACEHOLDER.test(trimmed)) return null;
  return trimmed;
}

function parseAssigned(rest: string): { value: string; quote: string; suffix: string } {
  const trimmed = rest.trimStart();
  const quote = trimmed[0] === "'" || trimmed[0] === '"' ? trimmed[0] : "";
  const close = quote ? trimmed.lastIndexOf(quote) : 0;
  if (close > 0) return { value: trimmed.slice(1, close), quote, suffix: trimmed.slice(close + 1) };
  // The lookbehind gives one start per run of blanks.
  const comment = /(?<!\s)\s+#/.exec(trimmed)?.index ?? trimmed.length;
  return { value: trimmed.slice(0, comment).trimEnd(), quote: "", suffix: trimmed.slice(comment) };
}

function rewrite(match: RegExpExecArray, colon: boolean): string | null {
  const name = match[2] ?? "";
  if (colon && !isSecretName(name)) return null;
  const parsed = parseAssigned(match[4] ?? "");
  if (!shouldRedactValue(name, parsed.value)) return null;
  const shown = parsed.quote ? `${parsed.quote}${REDACTED}${parsed.quote}` : REDACTED;
  return `${match[1] ?? ""}${name}${match[3] ?? ""}${shown}${parsed.suffix}`;
}

function redactLine(line: string): string {
  if (/^\s*[a-z][a-z0-9+.-]*:\/\//i.test(line)) return line;
  const eq = ASSIGN_EQ.exec(line);
  if (eq) return rewrite(eq, false) ?? line;
  const colon = ASSIGN_COLON.exec(line);
  if (colon) return rewrite(colon, true) ?? line;
  const password = /^\s*password\s+(\S+)\s*$/i.exec(line);
  const secret = password?.[1];
  if (secret && !secret.includes("=") && shouldRedactValue("password", secret)) return line.replace(secret, REDACTED);
  return line;
}

function redactLines(text: string): string {
  if (!text.includes("=") && !text.includes(":") && !/password/i.test(text)) return text;
  return text
    .split("\n")
    .map((line) => {
      const cr = line.endsWith("\r");
      const body = cr ? line.slice(0, -1) : line;
      const next = redactLine(body);
      return cr ? `${next}\r` : next;
    })
    .join("\n");
}

function replaceKnown(text: string, known: readonly string[]): string {
  const needles = [...new Set(known.map((value) => value.trim()).filter((value) => keep(value) !== null))].sort((a, b) => b.length - a.length);
  let out = text;
  for (const needle of needles) {
    if (!out.includes(needle)) continue;
    out = out.split(needle).join(REDACTED);
  }
  return out;
}

function sub(text: string, re: RegExp, replacement: string | ((match: string, ...groups: string[]) => string)): string {
  re.lastIndex = 0;
  if (typeof replacement === "string") return text.replace(re, replacement);
  return text.replace(re, (match, ...rest: unknown[]) => replacement(match, ...rest.filter((part): part is string => typeof part === "string")));
}

// Known token shapes, passwords in URLs, secret-named and high-entropy KEY=value lines, and the given values.
export function redactText(text: string, known: readonly string[] = []): string {
  if (!text) return text;
  let out = redactPrivateKeys(text);
  out = sub(out, USERINFO, (_match, scheme) => `${scheme}${REDACTED}@`);
  out = sub(out, TOKEN, REDACTED);
  out = sub(out, BEARER, (_match, prefix) => `${prefix}${REDACTED}`);
  if (known.length > 0) out = replaceKnown(out, known);
  out = redactLines(out);
  out = sub(out, JSON_FIELD, (full, name, separator, value) => (shouldRedactValue(name ?? "", value ?? "") ? `"${name}"${separator}"${REDACTED}"` : full));
  return out;
}

// A file that a person reads beside its patch: the same redaction, line by line, so no line moves. lines: how many
// lines it changed.
export function redactFile(text: string, known: readonly string[] = []): { text: string; lines: number } {
  const keys = redactPrivateKeys(text, (key) => key.split("\n").map(() => REDACTED).join("\n"));
  const before = text.split("\n");
  let lines = 0;
  const out = keys.split("\n").map((line, i) => {
    const next = redactText(line, known);
    if (next !== before[i]) lines++;
    return next;
  });
  return { text: out.join("\n"), lines };
}

export function redactValue(value: unknown, known: readonly string[] = []): unknown {
  if (typeof value === "string") return redactText(value, known);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, known));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, known);
  return out;
}

export function secretValuesFromEnv(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || !shouldRedactValue(name, value)) continue;
    const kept = keep(value);
    if (kept) out.push(kept);
  }
  return out;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function valuesFromText(filename: string, text: string): string[] {
  const found: string[] = [];
  const push = (name: string, value: string | undefined) => {
    const trimmed = value?.trim() ?? "";
    if (!shouldRedactValue(name, trimmed)) return;
    const kept = keep(trimmed);
    if (kept && found.length < MAX_VALUES) found.push(kept);
  };
  if (!text.includes("\0")) {
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*[a-z][a-z0-9+.-]*:\/\//i.test(line)) continue;
      const assign = ASSIGN_EQ.exec(line) ?? ASSIGN_COLON.exec(line);
      if (assign?.[2]) push(assign[2], parseAssigned(assign[4] ?? "").value);
      const password = /^\s*password\s+(\S+)\s*$/i.exec(line);
      if (password?.[1] && !password[1].includes("=")) push("password", password[1]);
    }
    for (const match of text.matchAll(/:\/\/(?<=[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:([^/\s@]+)@/gi)) {
      const raw = match[1];
      if (!raw) continue;
      push("password", raw);
      const decoded = decode(raw);
      if (decoded !== raw) push("password", decoded);
    }
    for (const match of text.matchAll(/<(?:password|token|secret|apiKey|accessKey|privateKey)>([^<]+)<\//gi)) push("password", match[1]);
    for (const match of text.matchAll(/"([A-Za-z_][A-Za-z0-9_.-]*)"\s*:\s*"([^"\\]*)"/g)) push(match[1] ?? "", match[2]);
    if (text.includes("PRIVATE KEY")) {
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length >= 40 && /^[A-Za-z0-9+/=]+$/.test(trimmed)) push("private_key", trimmed);
      }
    }
  }
  const only = text.trim();
  if (found.length === 0 && only !== "" && !only.includes("\n") && isSecretName(filename)) push(filename, only);
  return found;
}

function isSecretFileName(name: string): boolean {
  return !name.endsWith(".pub") && SECRET_FILE.test(name);
}

function readText(path: string): string | null {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return null;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) return null;
  try {
    const buf = readFileSync(path);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function takeFile(path: string, out: string[]): void {
  if (out.length >= MAX_VALUES) return;
  const text = readText(path);
  if (text) out.push(...valuesFromText(basename(path), text));
}

function walk(dir: string, depth: number, left: { n: number }, out: string[]): void {
  if (depth > 2 || left.n <= 0 || out.length >= MAX_VALUES) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (left.n <= 0 || out.length >= MAX_VALUES) return;
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path, depth + 1, left, out);
      continue;
    }
    if (!entry.isFile() || !isSecretFileName(entry.name)) continue;
    left.n -= 1;
    takeFile(path, out);
  }
}

function take(path: string, left: { n: number }, out: string[]): void {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    walk(path, 0, left, out);
    return;
  }
  if (left.n <= 0) return;
  left.n -= 1;
  takeFile(path, out);
}

export interface SecretScan {
  home: string | null;
  // The session directory, and the repo root when that is a parent of it.
  dirs?: readonly string[];
}

// Values of secret-named and high-entropy assignments in the credential files under home (HOME_SECRETS and
// REPO_SECRETS) and in .env files of the session directory. A link is not followed. Files past 256 KB are skipped.
export function collectSecretValues(scan: SecretScan): string[] {
  const out: string[] = [];
  for (const dir of scan.dirs ?? []) {
    if (!dir) continue;
    for (const name of SESSION_ENV_FILES) takeFile(join(dir, name), out);
  }
  if (scan.home) {
    const left = { n: MAX_HOME_FILES };
    for (const rel of [...HOME_SECRETS, ...REPO_SECRETS]) take(join(scan.home, rel), left, out);
    let entries: Dirent[];
    try {
      entries = readdirSync(scan.home, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (entry.isFile() && !entry.isSymbolicLink() && entry.name.startsWith(".claude")) takeFile(join(scan.home, entry.name), out);
    }
  }
  return [...new Set(out)];
}
