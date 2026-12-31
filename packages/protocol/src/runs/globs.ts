// The glob matcher of protected paths. Patterns are those that protectedPathProblem accepts: `*` and `?` stay inside
// one folder name, `**` as a whole segment is any number of folders (also none), the pattern is matched against the
// whole repo-relative path. Case is ignored, so `.GitHub/x` is protected like `.github/x`.

export const MAX_JUDGED_PATH = 4096;

// Control, format, separator, private-use, surrogate and unassigned characters.
const ODD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}]/u;

/**
 * Why the matcher cannot judge a path, or null. Such a path counts as protected: a name that may read, or be stored,
 * differently from what the matcher compares could hide a protected file.
 */
export function unjudgedPathReason(path: string): string | null {
  if (path === "") return "empty";
  if (path.length > MAX_JUDGED_PATH) return "too_long";
  if (ODD.test(path)) return "odd_character";
  if (path.normalize("NFC") !== path || path.normalize("NFKC") !== path) return "not_normalized";
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path) || path.includes("\\")) return "not_relative";
  if (path.startsWith('"')) return "quoted";
  const segments = path.split("/");
  if (segments.some((s) => s === "")) return "empty_folder";
  if (segments.some((s) => s === "." || s === "..")) return "dot_folder";
  // Some file systems drop a trailing dot or space, so "AGENTS.md." can be AGENTS.md.
  if (segments.some((s) => /[. ]$/.test(s) || s.startsWith(" "))) return "trailing_dot_or_space";
  return null;
}

const fold = (text: string): string => text.normalize("NFKC").toLowerCase();

// No regex and no recursion: a pattern with many `*` must not make the server wait. The work is at most the length of
// the pattern times the length of the path.
export function segmentMatches(glob: readonly string[], name: readonly string[]): boolean {
  let gi = 0;
  let ni = 0;
  let star = -1;
  let retry = 0;
  while (ni < name.length) {
    if (glob[gi] === "*") {
      star = gi++;
      retry = ni;
    } else if (gi < glob.length && (glob[gi] === "?" || glob[gi] === name[ni])) {
      gi++;
      ni++;
    } else if (star >= 0) {
      gi = star + 1;
      ni = ++retry;
    } else return false;
  }
  while (glob[gi] === "*") gi++;
  return gi === glob.length;
}

type Segment = { text: string; chars: readonly string[] };
export type PreparedPath = readonly Segment[];
type GlobSegment = Segment & { wild: boolean };
// The pieces between the `**` of a pattern. One piece: the pattern has no `**`.
export type PreparedGlob = readonly (readonly GlobSegment[])[];

const segmentsOf = (text: string): Segment[] => fold(text).split("/").map((segment) => ({ text: segment, chars: [...segment] }));

// To match many paths with many patterns, prepare each one once. Only for a path that unjudgedPathReason accepts.
export const preparePath = (path: string): PreparedPath => segmentsOf(path);

export function prepareGlob(glob: string): PreparedGlob {
  const pieces: GlobSegment[][] = [[]];
  for (const segment of segmentsOf(glob)) {
    if (segment.text === "**") pieces.push([]);
    else pieces.at(-1)?.push({ ...segment, wild: /[*?]/.test(segment.text) });
  }
  return pieces;
}

function pieceAt(piece: readonly GlobSegment[], path: PreparedPath, at: number): boolean {
  for (let i = 0; i < piece.length; i++) {
    const glob = piece[i] as GlobSegment;
    const name = path[at + i];
    if (name === undefined || !(glob.wild ? segmentMatches(glob.chars, name.chars) : glob.text === name.text)) return false;
  }
  return true;
}

export function matchesPrepared(glob: PreparedGlob, path: PreparedPath): boolean {
  const head = glob[0] ?? [];
  if (glob.length === 1) return head.length === path.length && pieceAt(head, path, 0);
  const tail = glob.at(-1) ?? [];
  const end = path.length - tail.length;
  if (end < head.length || !pieceAt(head, path, 0) || !pieceAt(tail, path, end)) return false;
  // The first place where a middle piece fits leaves the most room for the next one.
  let at = head.length;
  for (const piece of glob.slice(1, -1)) {
    while (at + piece.length <= end && !pieceAt(piece, path, at)) at++;
    if (at + piece.length > end) return false;
    at += piece.length;
  }
  return true;
}

// Only for a path that unjudgedPathReason accepts.
export const globMatches = (glob: string, path: string): boolean => matchesPrepared(prepareGlob(glob), preparePath(path));

export type PathJudgement = { protected: false } | { protected: true; glob: string } | { protected: true; unjudged: string };

export function judgePath(path: string, globs: readonly string[]): PathJudgement {
  const unjudged = unjudgedPathReason(path);
  if (unjudged !== null) return { protected: true, unjudged };
  const prepared = preparePath(path);
  const glob = globs.find((candidate) => matchesPrepared(prepareGlob(candidate), prepared));
  return glob === undefined ? { protected: false } : { protected: true, glob };
}
