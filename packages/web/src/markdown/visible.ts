// Text of the agent, of the forge or of the change can hold characters that turn the words around it, or that cannot
// be seen. The page shows them as their code, as the file list does.

// An emoji keeps the joiner, the selector and the tags it is made of; the same characters anywhere else do not show.
const PICTURE = "\\p{Extended_Pictographic}\\uFE0F?\\p{Emoji_Modifier}?";
const EMOJI = `\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}|[0-9#*]\\uFE0F\\u20E3|${PICTURE}(?:\\u200D${PICTURE})*`;
// Line breaks and tabs stay.
const HIDDEN = "(?![\\n\\r\\t])[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800]";
const EMOJI_OR_HIDDEN = new RegExp(`(${EMOJI})|${HIDDEN}`, "gu");

export const visible = (value: string): string =>
  value.replace(EMOJI_OR_HIDDEN, (c, emoji: string | undefined) => emoji ?? `\\u${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`);
