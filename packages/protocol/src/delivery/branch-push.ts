import { z } from "zod";
import { Id, RepoAlias, RepoTrees, Timestamp } from "../models.ts";
import { REDACT_INPUT, redactStart } from "../wire/secrets.ts";

// A person asks for the push of the run branch before they approve, to try the change on their own machine
// (POST /api/runs/:id/push-branch). The runner pushes the tree the gates judged and opens no change request. A runner
// that can do this says the capability in its hello.
export const PUSH_BRANCH = "push_branch";

export const PUSH_LIMITS = { error: 2000, command: 500, commands: 50 } as const;

// Ends a command that is not whole. The page offers no copy of such a command.
export const CUT_MARK = " …(cut)";

// The same shape as an object id of merge.ts, kept here so that no import goes in a circle.
const CommitId = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

// repo: the alias in a workspace run, absent in a run on one repo.
export const PushedTree = z.object({ repo: RepoAlias.optional(), tree: z.string().min(1).max(100) });
export type PushedTree = z.infer<typeof PushedTree>;

export const PushedRepo = PushedTree.extend({
  ok: z.boolean(),
  commit_sha: CommitId.optional(),
  // Untrusted text of git, of the forge or of the runner.
  error: z.string().optional(),
});
export type PushedRepo = z.infer<typeof PushedRepo>;

// round: the gate round the person looked at. tree, or trees for a workspace run: what that round captured, as in an
// approval. 409 when the run has another capture now.
export const PushBranchRequest = z.object({
  round: z.number().int().positive(),
  tree: z.string().optional(),
  trees: RepoTrees.optional(),
});
export type PushBranchRequest = z.infer<typeof PushBranchRequest>;

export const pushCommandId = (runId: string, attempt: number): string => `${runId}:push:${attempt}`;
export const pushAttempt = (commandId: string): number | undefined => {
  const attempt = /:push:(\d{1,9})$/.exec(commandId)?.[1];
  return attempt === undefined ? undefined : Number(attempt);
};

// What the evaluation shows about the push.
export const BranchPush = z.object({
  pushing: z.literal(true).optional(),
  // Why the last push did not work. Untrusted text, redacted and cut.
  error: z.string().optional(),
  // What BRT pushed last to each repo.
  pushed: z.array(PushedTree.extend({ commit_sha: z.string(), at: Timestamp })),
  // A pushed repo has another change on the remote than an approval would deliver, or is no longer in the change.
  old: z.literal(true).optional(),
  // Workspace runs: repos of the change that were not pushed, and pushed repos that new work took out of the change.
  missing: z.array(RepoAlias).optional(),
  dropped: z.array(RepoAlias).optional(),
  // Nobody can say how the last push ended.
  unknown: z.literal(true).optional(),
  command_id: Id.optional(),
});
export type BranchPush = z.infer<typeof BranchPush>;

// The commands of gates.json, written by the operator. They are only shown; BRT never runs `start`.
// Text of a runner: cut where it is read, not refused, so that a stored event stays readable.
const Command = z.string().transform((text) => (text.length > REDACT_INPUT ? `${redactStart(text).text}${CUT_MARK}` : text));
export const TryCommands = z.object({ repo: RepoAlias.optional(), setup: z.array(Command).transform((all) => all.slice(0, PUSH_LIMITS.commands)), start: Command.optional() });
export type TryCommands = z.infer<typeof TryCommands>;

type Pushed = BranchPush["pushed"][number];

// The server and the mock server of the web page show the same state.
export function branchPushView(state: {
  command_id: string;
  waiting: boolean;
  unknown: boolean;
  error: string | undefined;
  pushed: readonly Pushed[];
  // The change of the last capture. Absent: nothing was captured, so nothing can be compared.
  now: readonly PushedTree[] | undefined;
  workspace: boolean;
  // ended: the run is in a final state, so no result is on its way any more.
  ended: boolean;
  delivered: boolean;
}): BranchPush {
  const { waiting, ended, delivered, pushed, now, workspace } = state;
  const view: BranchPush = { pushed: [...pushed], command_id: state.command_id };
  if (waiting && !ended) view.pushing = true;
  else if (!delivered && (waiting || state.unknown)) view.unknown = true;
  else if (!delivered && state.error !== undefined) view.error = redactStart(state.error).text.slice(0, PUSH_LIMITS.error);
  if (now === undefined || pushed.length === 0) return view;
  const current = new Map(now.map(({ repo, tree }) => [repo ?? "", tree]));
  const dropped = workspace ? pushed.flatMap(({ repo }) => (repo !== undefined && !current.has(repo) ? [repo] : [])) : [];
  const missing = now.flatMap(({ repo }) => (repo !== undefined && !pushed.some((p) => p.repo === repo) ? [repo] : []));
  if (pushed.some((p) => (current.has(p.repo ?? "") ? current.get(p.repo ?? "") !== p.tree : !workspace))) view.old = true;
  if (dropped.length > 0) view.dropped = dropped;
  if (missing.length > 0 && !waiting) view.missing = missing;
  return view;
}

// NAME= of an assignment, also inside another value or a URL. One start per name, so that a long text takes linear time.
const ASSIGNMENT = /(?<![A-Za-z0-9_$-])[A-Za-z0-9_-]+=/g;
// The value after it. One that only points at something else stays ($VAR, $(...), backticks).
const VALUE = /(?!["']?[$`])(?:'[^']*'|"(?:\\.|[^"\\])*"|`[^`]*`|\$\([^()]*\)|[^\s;&|()<>'"`$]|\$(?!\())+/y;
// In a text that was cut, the closing quote can be gone: an open quote then runs to the end.
const VALUE_OF_CUT_TEXT = /(?!["']?[$`])(?:'[^']*(?:'|$)|"(?:\\.|[^"\\])*(?:"|\\?$)|`[^`]*`|\$\([^()]*\)|[^\s;&|()<>'"`$]|\$(?!\())+/y;
const SECRET_NAME = /(?:(?:^|-)[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)|(?:token|secret|password|passwd|api[_-]?key))=$/;
export const HIDDEN_VALUE = "<hidden>";

function hideSecrets(text: string, value: RegExp): string {
  let out = "";
  let done = 0;
  for (const name of text.matchAll(ASSIGNMENT)) {
    if (name.index < done || !SECRET_NAME.test(name[0])) continue;
    const from = name.index + name[0].length;
    value.lastIndex = from;
    if (!value.test(text)) continue;
    out += text.slice(done, from) + HIDDEN_VALUE;
    done = value.lastIndex;
  }
  return out + text.slice(done);
}

export function cutCommand(command: string): string {
  const marked = command.endsWith(CUT_MARK);
  const { text, cut: over } = redactStart(marked ? command.slice(0, -CUT_MARK.length) : command);
  const cut = marked || over;
  const shown = hideSecrets(text, cut ? VALUE_OF_CUT_TEXT : VALUE);
  return cut || shown.length > PUSH_LIMITS.command ? `${shown.slice(0, PUSH_LIMITS.command - CUT_MARK.length)}${CUT_MARK}` : shown;
}

// An error of a push that does not clearly say that nothing arrived: a timeout or a lost connection can come after it.
// What stands after the runner's mark for the remote is text of a stranger and is not read.
export function mayBeOnRemote(error: string): boolean {
  return !/nothing was pushed|\[(?:remote )?rejected\]|not pushed, so that|the check before the push failed/.test(error.split(" Text of the remote: ")[0] ?? "");
}
