import type { DiffFile, EvidencePack, EvidenceRepo, Run } from "@brt/protocol";
import { useMemo, type ReactNode } from "react";
import { Mark } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { issueNotPicked } from "../../format.ts";
import { ignoredNote, noChangeText, noDiffText } from "../../pipeline/evidence.ts";
import { matchPatch, rowReasons, safeName, splitPatch, unreadableCount, type ChangeRow, type MatchedPatch, type PatchFile, type RowReason } from "../../pipeline/patch.ts";

export { rowReasons, unreadableCount, type RowReason };
import { shortSha } from "../../transcript/build.ts";
import { fileAnchor } from "./checkItems.ts";
import { FileDiffBody, type FileSource } from "./file-body.tsx";
import { ChevronRightIcon } from "lucide-react";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { EvidenceSection, plural, useReveal } from "./shared.tsx";

const FILE_STATUS = {
  added: { letter: "A", word: "added", text: "text-ink" },
  modified: { letter: "M", word: "modified", text: "text-muted" },
  deleted: { letter: "D", word: "deleted", text: "text-ink" },
  renamed: { letter: "R", word: "renamed", text: "text-muted" },
} as const;

// inRow: a list whose rows have a sign of their own.
export function FileName({ name, inRow = false }: { name: string; inRow?: boolean }) {
  const safe = safeName(name);
  if (!safe.unusual) return <>{name}</>;
  return (
    <>
      {safe.text}{" "}
      <span className="inline-flex items-center gap-1 font-sans text-body font-medium text-fg" data-testid="unusual-name">
        {!inRow && <Mark kind="need" />}
        unusual characters
      </span>
    </>
  );
}

export function FileChips({ paths, prefix = "" }: { paths: readonly string[]; prefix?: string }) {
  return (
    <ul className="space-y-0.5">
      {paths.map((p) => (
        <li key={p} className="font-mono text-body break-all text-fg">
          <FileName name={`${prefix}${p}`} />
        </li>
      ))}
    </ul>
  );
}

export function ChangedDuringGates({ paths }: { paths: readonly string[] }) {
  return (
    <div className="space-y-1.5" data-testid="changed-during-gates">
      <p>These files changed while the gates ran. They are not delivered:</p>
      <FileChips paths={paths} />
    </div>
  );
}

function blockTitle(row: ChangeRow): string {
  const block = row.block;
  if (!block) return "";
  const parts: string[] = [];
  if (block.title) parts.push(block.oldPath ? `renamed from ${safeName(block.oldPath).text}` : block.title);
  if (row.file === null) parts.push("not in the file list");
  if (row.file?.binary || block.binary) parts.push(block.lines.length > 0 ? "binary, shown as text" : "binary, no text in the patch");
  if (safeName(block.path).unusual) parts.push("unusual characters in the name");
  return parts.join(", ");
}

// What a person cannot read in this change: files without content, a cut patch. Empty when everything is shown.
export function unreadableText(diff: EvidencePack["diff"], matched: MatchedPatch | null): string | null {
  if (!diff || !matched) return null;
  const n = unreadableCount(diff, matched);
  if (diff.truncated) {
    return `The patch was cut at the size limit, so the page does not show the whole change${n > 0 ? `: ${n} of ${plural(diff.files.length, "file", "files")} are not shown in full` : ""}.`;
  }
  if (n > 0) return `${plural(n, "changed file is", "changed files are")} not in the patch in full, so you cannot see everything that changed in ${n === 1 ? "it" : "them"} here.`;
  return null;
}

function TruncatedNote({ files, matched, unreadable }: { files: number; matched: MatchedPatch; unreadable: number }) {
  const last = matched.rows.findLast((r) => r.block !== null)?.block;
  return (
    <MarkedLine kind="need" data-testid="truncated">
        The patch was cut at the size limit, so this page does not show the whole change.{" "}
        {unreadable > 0 ? `${unreadable} of ${plural(files, "file", "files")} are not shown in full` : "Every file has a part of the patch"}
        {last ? (
          <>
            {" "}and the last file shown,{" "}
            <span className="font-mono">
              <FileName name={last.path} />
            </span>
            , may be cut short.
          </>
        ) : (
          "."
        )}{" "}
        The file list and its line counts are complete. BRT could not check the cut part for credentials. Because of the cut the round does not pass, so delivery needs your override.
    </MarkedLine>
  );
}

function MissingContent({ text, problem }: { text: string; problem: boolean }) {
  return (
    <p className={`flex items-start gap-2 px-3 py-2 text-body ${problem ? "text-fg" : "text-muted"}`} data-testid="missing-content">
      {problem && <Mark kind="need" className="mt-[3px]" />}
      {text}
    </p>
  );
}

function Lines({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="text-muted tabular-nums">
      +{added} −{removed}
    </span>
  );
}

// One file of the list. The row is a disclosure: its diff opens under it.
function FileRow({ anchor, index, row, file, reason, source }: { anchor: string; index: number; row: ChangeRow | undefined; file: DiffFile | null; reason: RowReason | null; source: FileSource | undefined }) {
  const reveal = useReveal();
  const id = fileAnchor(anchor, index);
  const open = reveal.opened.has(id);
  const block = row?.block ?? null;
  const path = file?.path ?? block?.path ?? "";
  const status = file ? FILE_STATUS[file.status] : null;
  const title = row ? blockTitle(row) : "";
  const empty = reason;
  return (
    <li id={id} className="scroll-mt-4" data-open={open}>
      <button
        type="button"
        onClick={() => reveal.toggle(id)}
        aria-expanded={open}
        aria-controls={`${id}-body`}
        className="flex w-full min-w-0 items-start gap-3 px-2 py-2 text-left text-body hover:bg-hover"
      >
        <ChevronRightIcon size={11} className={`mt-1.5 shrink-0 text-muted transition-transform ${open ? "rotate-90" : ""}`} />
        {status ? (
          <span className={`w-3 shrink-0 font-mono font-semibold ${status.text}`} aria-hidden="true">
            {status.letter}
          </span>
        ) : (
          <span className="w-3 shrink-0" aria-hidden="true" />
        )}
        {status && <span className="sr-only">{status.word} </span>}
        <span className="min-w-0 flex-1 font-mono break-all text-fg">
          <FileName name={path} />
          {title && <span className="ml-1 font-sans text-body break-normal text-muted">{" "}{title}</span>}
          {empty && empty.mark !== "" && (
            <>
              {" "}
              <span className={`ml-2 inline-flex items-center gap-1 font-sans text-body break-normal ${empty.problem ? "text-fg" : "text-muted"}`} data-testid="file-empty-mark">
                {empty.problem && <Mark kind="need" />}
                {empty.mark}
              </span>
            </>
          )}
        </span>
        <span className="shrink-0 text-body">
          {(file?.binary || block?.binary) && <span className="mr-0.5 text-muted">binary{" "}</span>}
          {file ? <Lines added={file.added} removed={file.removed} /> : block ? <Lines added={block.added} removed={block.removed} /> : null}
        </span>
      </button>
      {open && (
        <div id={`${id}-body`} className="border-t border-line">
          {empty && <MissingContent text={empty.text} problem={empty.problem} />}
          {block !== null && (empty === null || empty.partial === true || empty.problem === false) && (
            <FileDiffBody block={{ ...block, path: safeName(block.path).text, title, anchor: id } satisfies PatchFile} file={file} source={source} complete={empty?.problem !== true} />
          )}
        </div>
      )}
    </li>
  );
}

// One file as an item of its own, with its diff open.
export function FileView({ id, row, file, reason, source }: { id: string; row: ChangeRow; file: DiffFile | null; reason: RowReason | null; source?: FileSource | undefined }) {
  const block = row.block;
  const title = blockTitle(row);
  const status = file ? FILE_STATUS[file.status] : null;
  const lines = file ?? block;
  return (
    <div id={id} className="scroll-mt-4 space-y-2" data-testid="file-view">
      <p className="flex flex-wrap items-baseline gap-x-2 text-body text-muted">
        {status && <span className={status.text}>{status.word}</span>}
        {(file?.binary || block?.binary) && <span>binary</span>}
        {lines && <Lines added={lines.added} removed={lines.removed} />}
        {title && <span>{title}</span>}
        {reason && reason.mark !== "" && (
          <span className={reason.problem ? "inline-flex items-center gap-1 text-fg" : ""}>
            {reason.problem && <Mark kind="need" />}
            {reason.mark}
          </span>
        )}
      </p>
      <div className="overflow-hidden rounded-md border border-line">
        {reason && <MissingContent text={reason.text} problem={reason.problem} />}
        {block !== null && (reason === null || reason.partial === true || reason.problem === false) && (
          <FileDiffBody block={{ ...block, path: safeName(block.path).text, title, anchor: id } satisfies PatchFile} file={file} source={source} complete={reason?.problem !== true} tall />
        )}
      </div>
    </div>
  );
}

export function ChangeCard({
  diff,
  matched,
  empty,
  title = "What changed",
  anchor = "patch",
  subtitle,
  notes = [],
  changedDuring = [],
  source,
}: {
  diff: EvidencePack["diff"];
  matched: MatchedPatch | null;
  empty: string;
  title?: string;
  anchor?: string;
  subtitle?: string;
  notes?: readonly ReactNode[];
  changedDuring?: readonly string[];
  source?: FileSource | undefined;
}) {
  const reveal = useReveal();
  const head = (
    <>
      {subtitle && <p className="font-mono text-body text-muted">{subtitle}</p>}
      {notes.map((note, i) => (
        <MarkedLine key={i} kind="need" role="alert">
          {note}
        </MarkedLine>
      ))}
      {changedDuring.length > 0 && (
        <div className="text-body text-fg">
          <ChangedDuringGates paths={changedDuring} />
        </div>
      )}
    </>
  );
  if (!diff || !matched) {
    return (
      <EvidenceSection title={title}>
        {head}
        <p className="text-body text-muted">{empty}</p>
      </EvidenceSection>
    );
  }
  const ids = matched.rows.map((_, i) => fileAnchor(anchor, i));
  const reasons = rowReasons(diff, matched);
  const unreadable = reasons.filter((r) => r?.problem).length;
  const allOpen = ids.length > 0 && ids.every((id) => reveal.opened.has(id));
  return (
    <EvidenceSection
      title={title}
      testId="change"
      aside={
        <span>
          {plural(diff.files.length, "file", "files")}, <Lines added={diff.added} removed={diff.removed} />
        </span>
      }
      actions={
        ids.length > 0 && (
          <Button type="button" variant="ghost" size="xs" onClick={() => reveal.setOpen(ids, !allOpen)} aria-expanded={allOpen}>
            {allOpen ? "Hide every diff" : "Show every diff"}
          </Button>
        )
      }
    >
      {head}
      {diff.truncated && <TruncatedNote files={diff.files.length} matched={matched} unreadable={unreadable} />}
      {!diff.truncated && unreadable > 0 && (
        <MarkedLine kind="failed" role="alert" data-testid="missing-warning">
          {unreadableText(diff, matched)}
        </MarkedLine>
      )}
      {matched.extra > 0 && (
        <MarkedLine kind="need" data-testid="extra-warning">
          {plural(matched.extra, "part", "parts")} of the patch match no file of the list. {matched.extra === 1 ? "It is" : "They are"} shown at the end.
        </MarkedLine>
      )}
      <ul className="divide-y divide-line border-y border-line" data-testid="file-list" aria-label="Changed files">
        {matched.rows.map((row, i) => (
          <FileRow key={i} anchor={anchor} index={i} row={row} file={i < diff.files.length ? (diff.files[i] ?? null) : null} reason={reasons[i] ?? null} source={source} />
        ))}
      </ul>
    </EvidenceSection>
  );
}

// Which repos the run cloned, and whether the person picked them or the run took every repo of the workspace.
function RunRepos({ run, pack }: { run: Run; pack: EvidencePack }) {
  const cloned = pack.workspace_repos;
  if (cloned === undefined) return null;
  const number = run.ticket?.number;
  const unpickedIssue = pack.picked_repos !== undefined && number !== undefined && !pack.picked_repos.includes(run.repo);
  return (
    <p className="text-body text-muted" data-testid="run-repos">
      Repos of this run: <span className="font-mono text-fg">{cloned.join(", ")}</span>.{" "}
      {pack.picked_repos !== undefined
        ? `Picked when the run started: the other repos of the workspace ${pack.workspace ?? ""} were not cloned, checked or delivered.`
        : `Every repo of the workspace ${pack.workspace ?? ""}.`}
      {unpickedIssue && (
        <span className="mt-1 flex items-start gap-2 text-fg" data-testid="issue-not-picked">
          <Mark kind="need" className="mt-[3px]" />
          {issueNotPicked(run.repo, number)}
        </span>
      )}
    </p>
  );
}

// The notes of one repo of a workspace run, in this order. The warnings list repeats them with the repo name.
export const REPO_NOTE_KINDS = ["repo_no_gates", "repo_setup_error", "ignored_paths", "repo_sandbox_opened"] as const;

export function repoNoteText(kind: (typeof REPO_NOTE_KINDS)[number], repo: EvidenceRepo): string | undefined {
  if (kind === "repo_no_gates") return repo.gates_configured ? undefined : "No gates are configured for this repo: nothing mechanical checked its change.";
  if (kind === "repo_setup_error") return repo.setup_error === undefined ? undefined : `No gate of this repo ran: ${repo.setup_error}`;
  if (kind === "ignored_paths") return ignoredNote(repo);
  const opened = repo.sandbox_opened;
  if (!opened || (opened.home_ro.length === 0 && opened.home_rw.length === 0 && !opened.network_off)) return undefined;
  const parts = [
    opened.home_ro.length > 0 ? `could read ~/${opened.home_ro.join(", ~/")}` : "",
    opened.home_rw.length > 0 ? `could write ~/${opened.home_rw.join(", ~/")}` : "",
    opened.network_off ? "had no network" : "",
  ].filter((p) => p !== "");
  return `The settings of this repo changed the gate sandbox: its gates ${parts.join("; ")}.`;
}

export const repoNotes = (repo: EvidenceRepo): string[] => REPO_NOTE_KINDS.flatMap((kind) => repoNoteText(kind, repo) ?? []);

function RepoChange({ runId, repo }: { runId: string; repo: EvidenceRepo }) {
  const diff = repo.diff;
  const matched = useMemo(() => (diff ? matchPatch(diff.files, splitPatch(diff.patch)) : null), [diff]);
  return (
    <div data-testid={`change-repo-${repo.repo}`}>
      <ChangeCard
        diff={diff}
        matched={matched}
        empty={noDiffText(repo)}
        title={`Change in repo ${repo.repo}`}
        anchor={`patch-${repo.repo}`}
        subtitle={[repo.project, repo.tree ? `tree ${shortSha(repo.tree)}` : undefined, repo.base_sha ? `from ${shortSha(repo.base_sha)}` : undefined].filter((p) => p !== undefined).join(", ")}
        notes={repoNotes(repo)}
        changedDuring={repo.changed_during_gates}
        source={repo.tree === undefined ? undefined : { runId, repo: repo.repo, tree: repo.tree }}
      />
    </div>
  );
}

export function RepoChanges({ run, pack }: { run: Run; pack: EvidencePack }) {
  const repos = pack.repos ?? [];
  if (repos.length === 0) {
    return (
      <EvidenceSection title="What changed">
        <RunRepos run={run} pack={pack} />
        <p className="text-body text-muted">{noChangeText(pack)}</p>
      </EvidenceSection>
    );
  }
  return (
    <div className="space-y-8">
      <RunRepos run={run} pack={pack} />
      {repos.map((repo) => (
        <RepoChange key={repo.repo} runId={run.id} repo={repo} />
      ))}
    </div>
  );
}
