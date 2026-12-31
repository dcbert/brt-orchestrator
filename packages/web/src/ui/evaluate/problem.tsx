import type { ReactNode } from "react";
import type { EvidencePack } from "@brt/protocol";
import { Button } from "../../components/ui/button.tsx";
import { scopeOf } from "../../pipeline/evidence.ts";
import { Answers, Wanted } from "./answer.tsx";
import { plural } from "./shared.tsx";
import { AsWritten, Markdown } from "../shared/Markdown.tsx";
import { gatesState } from "./verdict.tsx";
import type { Warning } from "./warnings.tsx";

export const GATES_ROW = "gates";

// What a problem means and what a person can do about it. `change`: the agent can solve it.
type Help = { means?: string; can: string; change: boolean };

const BY_KIND: Record<string, Help> = {
  credential: { means: "BRT's database and backups already hold this text, and an approval sends it to the remote.", can: "Change the credential where it was made. Then ask for a change that takes it out of the code.", change: true },
  no_review: { means: "The run has no review, so no second agent looked for mistakes.", can: "Read the files in step 2 with more care.", change: false },
  no_gates: { means: "No test, lint or build ran. “Passed” only means that nothing was checked.", can: "Read the change with care. To get checks for the next runs, add the repo to agent-docs/gates.json on the worker.", change: false },
  repo_no_gates: { means: "No test, lint or build ran for the change in this repo.", can: "Read its files with care. To get checks for the next runs, add the repo to agent-docs/gates.json on the worker.", change: false },
  repo_setup_error: { means: "The setup of this repo failed, so nothing checked its change.", can: "Read its files with care, or ask for a change that solves the cause: the checks then run again.", change: true },
  ignored_paths: { means: "These files stay on the worker. The delivery does not have them.", can: "If the change needs one of them, ask for a change.", change: true },
  broken_on_base: { means: "The check fails now, and nobody knows whether it failed before this change.", can: "Look at the failure. If the change is the cause, ask for a change.", change: true },
  change_got_smaller: { can: "Compare the change with the task: is every part done? If not, ask for the rest.", change: true },
  check_incomplete: { means: "A check that skips every test, or that is not required, cannot tell whether the change is right.", can: "Look why the tests did not run: the change itself can be the cause. Ask for a change then. Else read the change with more care.", change: true },
  fewer_tests_passed: { means: "The tests are skipped, removed or not found any more. BRT cannot tell which.", can: "Look in the change for the reason. If the tests should still run, ask for a change.", change: true },
  environment_changed: { means: "This folder is not part of the change. So the gates can pass here and fail on another computer.", can: "Ask what was changed there and why. Something that the project needs belongs in its dependency files.", change: true },
  constraint: { means: "A rule of this repo speaks about these files.", can: "Look at the files. Ask for a change, or approve if the rule does not hold here.", change: true },
  unfetched_base: { can: "Look on the forge whether the default branch has moved, before you approve.", change: false },
  other_branch: { can: "Approve only if this is the right branch.", change: false },
  remote_branch: { can: "Look at that branch on the forge before you approve.", change: false },
};

const BY_KEY: Record<string, Help> = {
  "not-picked": { can: "Close the issue by hand when the work is done, or start a run that has that repo.", change: false },
  problems: { means: "The pipeline saw this when it read the report and the change.", can: "Open the change and look at that part yourself.", change: true },
  "net-fallback": { can: "Approve if the checks may reach those services. Else look at what they did there.", change: false },
  "sandbox-unreported": { can: "The results of the checks still count. If they must be confined, look at the runner of that machine.", change: false },
  sandbox: { can: "Look whether the checks changed something on the worker.", change: false },
  "gate-allow": { can: "Look whether the checks changed something there, for example in a database.", change: false },
  lost: { can: "Read the change with care: a failure may not show on this page.", change: false },
};

const UNREADABLE: Help = { can: "Approve only if you know what the hidden part holds. Else ask the agent to say what it does, or to make the change smaller.", change: true };
const OTHER: Help = { can: "Look at it before you approve.", change: true };

function gatesHelp(pack: EvidencePack): Help {
  const override = "Or approve anyway in step 3: that is recorded as an override.";
  if (pack.latest?.capture_error !== undefined) return { means: `Round ${pack.latest.round} could not be checked: ${pack.latest.capture_error}`, can: `Ask for a change: the checks run after it. ${override}`, change: true };
  const state = gatesState(pack).value;
  const broken = (pack.latest?.verdicts ?? []).some((v) => v.verdict === "baseline_broken");
  if (state === "Not checked") return broken
    ? { means: "A check that fails without the change too, or in which no test passes, cannot tell whether the change is right.", can: "Read the change with care and try it yourself. Repair the check on the default branch, so that the next runs are checked.", change: true }
    : BY_KIND.check_incomplete as Help;
  if (state === "Large change") return { means: "The limit is there because a person cannot read so much with care. The agent was not told to make the change smaller: then it leaves work out.", can: `Is this size right for the task, for example a rename in many files? Then approve it. Else ask for a change. ${override}`, change: true };
  const failed = (pack.latest?.verdicts ?? []).filter((v) => v.verdict === "failed" && v.required).length;
  if (failed > 0) return { means: `${plural(failed, "required check", "required checks")} failed. The gate table shows the new failures.`, can: `Ask for a change. ${override}`, change: true };
  if (gatesState(pack).value === "Out of date") return { means: scopeOf(pack) === "none" ? "They checked nothing on an earlier change, and the agent worked after that." : "No required one found a new failure on an earlier change, and the agent worked after that.", can: `Ask for a change: the checks run after it. ${override}`, change: true };
  return { means: "Nothing mechanical checked the change as it is now.", can: `Ask for a change: the checks run after it. ${override}`, change: true };
}

// A typed task sends nothing to a remote.
const TYPED_CREDENTIAL = "BRT's database and backups already hold this text, and an approval puts it into the change file.";

export function helpFor(w: Warning, pack: EvidencePack): Help {
  if (w.key === GATES_ROW) return gatesHelp(pack);
  if (w.kind === "credential" && pack.ticket !== undefined && pack.ticket.number === undefined) return { ...(BY_KIND.credential ?? OTHER), means: TYPED_CREDENTIAL };
  if (w.kind === "finding") {
    return w.tone === "failed"
      ? { means: "The reviewer calls it a blocker: the change should not go out like this.", can: "Read the place in the change. Ask for a change, or approve if you do not agree.", change: true }
      : { means: "The reviewer calls it major: serious, but it did not stop the run.", can: "Read the place in the change. Ask for a change, or approve with it.", change: true };
  }
  return BY_KEY[w.key] ?? (w.key.startsWith("unreadable") ? UNREADABLE : BY_KIND[w.kind ?? w.about ?? ""]) ?? OTHER;
}

// A body that only says the title again is left out, and so is the advice of a credential: the help below says it.
const says = (w: Warning): ReactNode => (typeof w.body === "string" && w.body === w.name) || w.kind === "credential" || w.key === GATES_ROW || w.key === "no-gates" ? null : w.body;

/**
 * One problem: what it means, what a person can do, and two answers. "Seen" is a note in this browser: it makes the mark
 * calm and goes on to the next item, and an approval names the problem all the same.
 */
export function ProblemItem({
  id,
  warning,
  pack,
  single,
  canAnswer,
  canChange,
  seen,
  wanted,
  hidden,
  onSeen,
  onWanted,
  onShow,
  onFiles,
}: {
  id: string;
  warning: Warning;
  pack: EvidencePack;
  // The title holds the only entry of a list, so the list is not shown again.
  single: boolean;
  canAnswer: boolean;
  // The run has a session that can work on a change.
  canChange: boolean;
  seen: boolean;
  wanted: string | undefined;
  hidden: boolean;
  onSeen: () => void;
  // Undefined takes the change back.
  onWanted: (text: string | undefined) => void;
  onShow: (target: string) => void;
  // Undefined: the change has no file to show.
  onFiles: (() => void) | undefined;
}) {
  const help = helpFor(warning, pack);
  const body = single ? null : says(warning);
  const target = warning.key === GATES_ROW ? "evidence-gates" : warning.target;
  return (
    <>
      {canAnswer && (
        <Answers
          content={hidden ? null : JSON.stringify([id, wanted !== undefined])}
          yes="Seen"
          no={help.change && canChange ? (wanted === undefined ? "Ask for a change…" : "Cancel the change") : null}
          chosen={wanted !== undefined ? "no" : seen ? "yes" : undefined}
          busy={false}
          onYes={onSeen}
          onNo={() => onWanted(wanted === undefined ? "" : undefined)}
        />
      )}
      {wanted !== undefined && <Wanted value={wanted} onChange={onWanted} />}
      <div className="max-w-3xl space-y-3 text-body break-words text-fg" data-testid="point">
        {warning.detail && (
          <AsWritten texts={[warning.detail]}>
            <Markdown by="reviewer" size="read" text={warning.detail} />
          </AsWritten>
        )}
        {body}
        {help.means !== undefined && <p>{help.means}</p>}
        <p data-testid="point-can">{help.can}</p>
        {target !== undefined && (
          <Button type="button" variant="link" className="px-0" onClick={() => onShow(target)}>
            {warning.key === GATES_ROW || target === "evidence-gates" ? "Show the results of the checks" : target === "evidence-review" ? "Show the review" : "Show the place in the change"}
          </Button>
        )}
        {warning.key === "problems" && target === undefined && onFiles && (
          <Button type="button" variant="link" className="px-0" onClick={onFiles}>
            Show all files
          </Button>
        )}
      </div>
    </>
  );
}
