import { MAX_READ_FILE_BYTES, MAX_READ_FILE_LINES, countLines, readPathProblem, type FileReadReason } from "@brt/protocol";
import { DIFF_FLAGS, gitBytes, mismatchedObject } from "./diff.ts";

// Reads one changed file of a captured round from git objects. The working files are never opened, and ls-tree and
// cat-file run no filter, textconv or attribute of the repo.

const TIMEOUT_MS = 15_000;
// A missing object of a partial clone is an error here, never a fetch.
const ENV = { GIT_LITERAL_PATHSPECS: "1", GIT_NO_LAZY_FETCH: "1" };
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export class FileReadRefused extends Error {
  readonly reason: FileReadReason;
  constructor(reason: FileReadReason) {
    super(`file read refused: ${reason}`);
    this.reason = reason;
  }
}

const run = (clone: string, args: string[]): Promise<Buffer> => gitBytes(args, clone, { env: ENV, timeoutMs: TIMEOUT_MS });

// The entry of the change list from base to tree with these names. Without one the file is not of this round.
async function listed(clone: string, base: string, tree: string, path: string, oldPath: string | undefined): Promise<"A" | "D" | "M" | "R"> {
  const fields = (await run(clone, ["diff", ...DIFF_FLAGS, "-z", "--name-status", base, tree, "--"])).toString("utf8").split("\0");
  for (let i = 0; i < fields.length - 1; ) {
    const letter = fields[i]?.[0] ?? "";
    const two = letter === "R" || letter === "C";
    const from = fields[i + 1] ?? "";
    const to = two ? (fields[i + 2] ?? "") : from;
    if (to === path && from === (oldPath ?? path)) return letter === "R" ? "R" : letter === "A" || letter === "C" ? "A" : letter === "D" ? "D" : "M";
    i += two ? 3 : 2;
  }
  throw new FileReadRefused("not_listed");
}

async function side(clone: string, treeish: string, path: string): Promise<string> {
  const records = (await run(clone, ["ls-tree", "-z", "--full-tree", treeish, "--", path])).toString("utf8").split("\0").filter(Boolean);
  const [record] = records;
  const match = records.length === 1 && record !== undefined ? /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(record) : null;
  if (!match || match[4] !== path) throw new FileReadRefused("not_listed");
  const [, mode, type, oid = ""] = match;
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new FileReadRefused("special");
  if (Number((await run(clone, ["cat-file", "-s", oid])).toString("latin1").trim()) > MAX_READ_FILE_BYTES) throw new FileReadRefused("too_large");
  // git does not check an object against its id when it reads it: the commit, every tree on the way and the file.
  const parts = path.split("/");
  const above = [`${treeish}^{tree}`, ...parts.slice(1).map((_, i) => `${treeish}:${parts.slice(0, i + 1).join("/")}`)];
  const trees = (await run(clone, ["rev-parse", ...above])).toString("latin1").split("\n").filter(Boolean);
  if ((await mismatchedObject(clone, [treeish, ...trees, oid], ENV)) !== null) throw new FileReadRefused("failed");
  const bytes = await run(clone, ["cat-file", "blob", oid]);
  if (bytes.includes(0)) throw new FileReadRefused("binary");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new FileReadRefused("binary");
  }
  if (countLines(text) > MAX_READ_FILE_LINES) throw new FileReadRefused("too_large");
  return text;
}

export interface FileAsk {
  base_sha: string;
  tree: string;
  path: string;
  old_path?: string | undefined;
}

export async function readChangedFile(clone: string, ask: FileAsk): Promise<{ old?: string; new?: string }> {
  const { base_sha, tree, path, old_path } = ask;
  if (!OBJECT_ID.test(base_sha) || !OBJECT_ID.test(tree)) throw new FileReadRefused("not_captured");
  if (readPathProblem(path) !== null || (old_path !== undefined && readPathProblem(old_path) !== null)) throw new FileReadRefused("path");
  const status = await listed(clone, base_sha, tree, path, old_path);
  const out: { old?: string; new?: string } = {};
  if (status !== "A") out.old = await side(clone, base_sha, old_path ?? path);
  if (status !== "D") out.new = await side(clone, tree, path);
  return out;
}
