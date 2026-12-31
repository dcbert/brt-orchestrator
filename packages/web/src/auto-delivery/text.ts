// Text that a runner or a person supplied (a hostname, a typed name, a path, a forge project) sits next to text the
// page vouches for. Control, format, bidi and zero-width characters are dropped for display, so a right-to-left
// override cannot turn the machine id next to it around, and a long value is cut.
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

export const UNTRUSTED_MAX = 80;

export function cleanText(value: string): string {
  return value.replace(HIDDEN, "");
}

export function cutText(value: string, max = UNTRUSTED_MAX): { shown: string; cut: boolean; full: string } {
  const full = cleanText(value);
  const chars = Array.from(full);
  return chars.length <= max ? { shown: full, cut: false, full } : { shown: `${chars.slice(0, max - 1).join("")}…`, cut: true, full };
}

// For a value inside a sentence: cleaned, cut, and wrapped in a first-strong isolate, the plain-text form of <bdi>.
export function isolate(value: string, max = UNTRUSTED_MAX): string {
  return `\u2068${cutText(value, max).shown}\u2069`;
}
