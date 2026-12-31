// The patch reader lives in the protocol, so the warnings of the page and the automatic delivery decision read the
// patch the same way.
export {
  decodeGitPath,
  matchPatch,
  rowReasons,
  safeName,
  splitPatch,
  unreadableCount,
  type ChangeRow,
  type MatchedPatch,
  type PatchFile,
  type PatchLine,
  type RowReason,
  type SafeName,
} from "@brt/protocol";
