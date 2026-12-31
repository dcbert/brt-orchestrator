// Colours and other sequences of a terminal, whole: the rest of them would stay as text. An OSC, DCS, SOS, PM or APC
// string that has no end goes to the end of its line only.
// eslint-disable-next-line no-control-regex
const SEQUENCES = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b[\]PX^_]|[\u009d\u0090\u0098\u009e\u009f])[^\u0007\u001b\u009c\n]*(?:\u0007|\u001b\\|\u009c)?/g;

/**
 * Text of a repo or of a program, for a terminal. Newline and tab stay; what moves the cursor, hides text or turns
 * its direction goes away, so the text cannot clear the screen or draw a result of its own.
 */
export const terminalText = (text: string): string =>
  text
    .replace(SEQUENCES, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));

export const oneLine = (text: string, max = 200): string => {
  const line = terminalText(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)} ... (${line.length - max} more characters)` : line;
};
