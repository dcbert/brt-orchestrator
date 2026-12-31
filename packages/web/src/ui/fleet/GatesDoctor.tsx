import type { Machine } from "@brt/protocol";
import type { ReactNode } from "react";
import { Sentence } from "../../components/app/sentence.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { useNow } from "../../feed/react.tsx";
import { doctorCommand, doctorDetail, repoDoctor, type RepoDoctorState } from "../../fleet/doctor.ts";
import { isCompose } from "../../fleet/preflight.ts";
import { machineName } from "../../fleet/queue.ts";
import { agoLong } from "../../format.ts";
import { cn } from "../../lib/utils.ts";

const isProblem = (found: RepoDoctorState) => found.state === "failed" || found.state === "could_not_run";

export function DoctorLine({ found, children }: { found: RepoDoctorState; children: ReactNode }) {
  return (
    <span className={cn("flex items-start gap-2 text-body", isProblem(found) ? "text-fg" : "text-muted")} data-doctor={found.state}>
      {isProblem(found) && <Mark kind="need" className="mt-0.5" />}
      <span className="min-w-0 break-words">{children}</span>
    </span>
  );
}

export function resultText(found: RepoDoctorState, now: number): string {
  if (!("finished_at" in found)) return found.state === "off" ? "the check is off on this machine" : "not checked yet";
  const detail = doctorDetail(found);
  const words = found.state === "passed" ? "passed" : found.state === "failed" ? "failed" : "could not run";
  return `${words}${detail === "" ? "" : ` (${detail})`}, ${agoLong(found.finished_at, now)}`;
}

// The machine panel: the repos that have gates. A repo without gates has its own note.
export function DoctorFacts({ machine, repos, now }: { machine: Machine; repos: readonly string[]; now: number }) {
  if (machine.doctor === undefined) return <span className="text-body text-muted">not reported by this runner</span>;
  if (!machine.doctor.enabled) return <span className="text-body text-muted">Off on this machine (BRT_IDLE_DOCTOR)</span>;
  const found = repos.map((repo) => ({ repo, result: repoDoctor(machine, repo) })).filter(({ result }) => result.state !== "unknown");
  if (found.length === 0) return <span className="text-body text-muted">no repo with gates reported</span>;
  const failed = found.filter(({ result }) => isProblem(result)).map(({ repo }) => repo);
  const command = doctorCommand(failed.length === 1 ? failed[0] : undefined, isCompose([machine]));
  return (
    <div className="space-y-1">
      <ul className="space-y-1" aria-label="Gates check of each repo">
        {found.map(({ repo, result }) => (
          <li key={repo}>
            <DoctorLine found={result}>
              <span className="font-mono text-fg">{repo}</span>: {resultText(result, now)}
            </DoctorLine>
          </li>
        ))}
      </ul>
      {found.some(({ result }) => result.state === "never") && <Sentence className="text-body leading-snug text-muted">The runner checks a new or changed gates entry when it has no work.</Sentence>}
      {failed.length > 0 && (
        <p className="text-body leading-snug text-muted">
          Runs can still start.
          {command !== null && (
            <>
              {" "}
              To see the output, on this machine run <code className="rounded-sm bg-raised px-1 font-mono break-all text-fg">{command}</code>
            </>
          )}
        </p>
      )}
    </div>
  );
}

// New run: one repo shows every state; for the repos of a workspace only the problems, so they are not buried.
export function DoctorNotice({ machines, repos }: { machines: readonly Machine[]; repos: readonly string[] }) {
  const now = useNow(15_000);
  const found = repos.flatMap((repo) =>
    machines
      .filter((m) => m.repos.includes(repo))
      .map((machine) => ({ repo, machine, result: repoDoctor(machine, repo) }))
      .filter(({ result }) => (repos.length === 1 ? result.state !== "unknown" : isProblem(result))),
  );
  if (found.length === 0) return null;
  return (
    <div className="mt-2 space-y-1" data-testid="doctor-notice">
      {found.map(({ repo, machine, result }) => (
        <DoctorLine key={`${repo}-${machine.id}`} found={result}>
          Gates check of {repo} on {machineName(machine)}: {resultText(result, now)}.{isProblem(result) && " The run can still start. The Fleet page shows more."}
        </DoctorLine>
      ))}
    </div>
  );
}
