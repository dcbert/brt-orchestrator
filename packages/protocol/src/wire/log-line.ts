export type LogLevel = "info" | "warn" | "error";

export const SHORT_RUN_ID_LENGTH = 8;
// The escaped message is cut here, so a caller that quotes text it did not write cannot fill the log with one line.
// A cut line ends with " ... (N more characters)", N counted in the message before escaping.
export const LOG_MESSAGE_MAX = 2000;

// Escaped as \uXXXX (\u{XXXXX} above U+FFFF), so one call is one line and quoted text cannot draw a forged line, move
// the cursor of a terminal or read differently than it is: C0 and C1 controls, lone surrogates, bidirectional marks and
// overrides, zero-width characters, line and paragraph separators, tag characters, and the backslash itself, so a
// typed "\u001b" is never read as an escaped ESC.
const unsafe = (c: number): boolean =>
  c <= 0x1f ||
  (c >= 0x7f && c <= 0x9f) ||
  c === 0x5c ||
  c === 0x061c ||
  (c >= 0x200b && c <= 0x200f) ||
  c === 0x2028 ||
  c === 0x2029 ||
  (c >= 0x202a && c <= 0x202e) ||
  c === 0x2060 ||
  (c >= 0x2066 && c <= 0x2069) ||
  (c >= 0xd800 && c <= 0xdfff) ||
  c === 0xfeff ||
  (c >= 0xe0000 && c <= 0xe007f);

const escapeOne = (ch: string): string => {
  const c = ch.codePointAt(0) ?? 0;
  if (!unsafe(c)) return ch;
  return c > 0xffff ? `\\u{${c.toString(16)}}` : `\\u${c.toString(16).padStart(4, "0")}`;
};

function safeMessage(message: string): string {
  let out = "";
  let taken = 0;
  const chars = [...message];
  for (const ch of chars) {
    const piece = escapeOne(ch);
    if (out.length + piece.length > LOG_MESSAGE_MAX) return `${out} ... (${chars.length - taken} more characters)`;
    out += piece;
    taken += 1;
  }
  return out;
}

// "2026-12-15T10:00:00.000Z [warn] run=1a2b3c4d message"; the run part is left out when no run is known.
export function formatLogLine(level: LogLevel, message: string, runId?: string, now: Date = new Date()): string {
  const run = runId === undefined ? "" : ` run=${[...runId].slice(0, SHORT_RUN_ID_LENGTH).map(escapeOne).join("")}`;
  return `${now.toISOString()} [${level}]${run} ${safeMessage(message)}`;
}
