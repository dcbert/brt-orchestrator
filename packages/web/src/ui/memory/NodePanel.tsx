import { MEMORY_LIMITS, stalenessText, type MemoryNode, type UpdateMemoryNodeRequest } from "@brt/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { confirmMemoryNode, deleteMemoryNode, fetchMemoryNode, HttpError, restoreMemoryNode, retireMemoryNode, updateMemoryNode, type MemoryNodeView, type MemoryScopeRef } from "../../api.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { DetailPanel } from "../../components/app/detail-panel.tsx";
import { FactList, type Fact } from "../../components/app/fact-list.tsx";
import { Section } from "../../components/app/section.tsx";
import { StatusBadge } from "../../components/app/status-badge.tsx";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { useNow } from "../../feed/react.tsx";
import { relativeTime } from "../../format.ts";
import { forgetMemoryNode } from "../../memory/cache.ts";
import { checkDraftOf, draftCheck } from "../../memory/check.ts";
import { KIND_LABEL, actionLabel, logDetail, memoryHref, scopeName, scopeNoun, servedStage } from "../../memory/model.ts";
import { runHref } from "../../route.ts";
import { Dialog, useReturnFocus, DIALOG_ACTIONS } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";
import { CheckRule } from "./CheckEditor.tsx";
import { NodeForm, OriginBadge, RetiredBadge, StalenessLine, draftAnchors, draftOf, refusalText, type NodeDraft } from "./parts.tsx";
import { useDirty, useUnsaved } from "./unsaved.tsx";

export const exactTime = (iso: string): string => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

const errorText = (err: unknown): string => refusalText(err instanceof Error ? err.message : String(err));

// The fields of an edit that differ from the node, as the PATCH body. null removes the concept.
function changesOf(node: MemoryNode, draft: NodeDraft): UpdateMemoryNodeRequest | null {
  const out: UpdateMemoryNodeRequest = {};
  if (draft.kind !== node.kind) out.kind = draft.kind;
  if (draft.title !== node.title) out.title = draft.title;
  if (draft.body !== node.body) out.body = draft.body;
  const anchors = draftAnchors(draft);
  if (JSON.stringify(anchors) !== JSON.stringify(node.anchors)) out.anchors = anchors;
  const concept = draft.concept.trim();
  if (concept !== (node.concept ?? "")) out.concept = concept === "" ? null : concept;
  const check = draftCheck(draft.kind, draft.check);
  if (JSON.stringify(check) !== JSON.stringify(draftCheck("constraint", checkDraftOf(node.check)))) out.check = check ?? null;
  if (draft.reviewAfter !== (node.review_after ?? "")) out.review_after = draft.reviewAfter === "" ? null : draft.reviewAfter;
  return Object.keys(out).length > 0 ? out : null;
}

type Pending = "confirm" | "save" | "retire" | "restore" | "delete" | null;

export function NodePanel({
  scope,
  nodeId,
  fromList,
  nodes,
  onClose,
  onChanged,
  onDeleted,
  openNode,
  openLog,
  onSupersede,
  initialNotice,
}: {
  scope: MemoryScopeRef;
  nodeId: string;
  initialNotice?: string | undefined;
  fromList: MemoryNode | undefined;
  nodes: readonly MemoryNode[];
  onClose: () => void;
  onChanged: (answer: MemoryNodeView) => void;
  onDeleted: (node: MemoryNode) => void;
  openNode: (id: string) => void;
  openLog: (id: string) => void;
  onSupersede: (node: MemoryNode) => void;
}) {
  const client = useQueryClient();
  const now = useNow(30_000);
  const queryKey = ["memory", "repo" in scope ? `repo:${scope.repo}` : `workspace:${scope.workspace}`, "node", nodeId];
  const query = useQuery({ queryKey, queryFn: () => fetchMemoryNode(scope, nodeId), retry: false });
  const node = query.data?.node ?? fromList;
  const [editing, setEditing] = useState<NodeDraft | null>(null);
  const [asking, setAsking] = useState<"retire" | "delete" | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  // Set before the request, so a second activation in the same moment sends nothing.
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(initialNotice ?? null);
  // After a refused save: the version saved now, shown in the form once it is loaded again.
  const [newer, setNewer] = useState<MemoryNode | null>(null);
  const { confirm } = useUnsaved();
  useDirty(editing !== null && node !== undefined && changesOf(node, editing) !== null);

  const run = async (kind: Exclude<Pending, null>, work: () => Promise<void>) => {
    if (sending.current) return;
    sending.current = true;
    setPending(kind);
    setError(null);
    setConflict(null);
    try {
      await work();
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) setConflict(err.message);
      else setError(errorText(err));
    } finally {
      sending.current = false;
      setPending(null);
    }
  };

  const applied = (answer: MemoryNodeView) => {
    client.setQueryData(queryKey, answer);
    setNotice(answer.notice ?? null);
    onChanged(answer);
  };

  // Loads the node as it is now. A draft in the form stays: the person decides whether to save it over the new version.
  const reload = async () => {
    setError(null);
    const fresh = await query.refetch();
    if (!fresh.data) return;
    setConflict(null);
    if (editing) setNewer(fresh.data.node);
  };

  const stopEditing = () => {
    setEditing(null);
    setNewer(null);
    setError(null);
    setConflict(null);
  };

  const notFound = query.error instanceof HttpError && query.error.status === 404;
  const title = node ? node.title : notFound ? "Note not found" : "Loading the note…";

  let body: ReactNode;
  if (!node && notFound) {
    body = (
      <p className="text-body text-muted">
        The {scopeNoun(scope)} {scopeName(scope)} has no note with this id: it was deleted, memory is off, or the link names another repo or workspace. The log still lists what happened to a deleted note.
      </p>
    );
  } else if (!node && query.error) {
    body = <Notice>Could not load the note: {errorText(query.error)}</Notice>;
  } else if (!node) {
    body = (
      <div className="space-y-2" aria-busy="true">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  } else if (editing) {
    body = (
      <NodeForm
        draft={editing}
        onChange={setEditing}
        mode="edit"
        busy={pending === "save"}
        error={error}
        saveBlocked={conflict !== null}
        workspace={"workspace" in scope}
        extra={
          conflict ? (
            <ConflictNotice text={conflict} onReload={() => void reload()} reloading={query.isFetching} keepsDraft />
          ) : (
            newer && (
              <NewerVersion
                node={newer}
                onTake={() => {
                  setEditing(draftOf(newer));
                  setNewer(null);
                }}
              />
            )
          )
        }
        onCancel={() => confirm(stopEditing)}
        onSubmit={() => {
          const update = changesOf(node, editing);
          if (update === null) {
            stopEditing();
            return;
          }
          void run("save", async () => {
            applied(await updateMemoryNode(scope, node.id, update, node.updated_at));
            stopEditing();
          });
        }}
      />
    );
  } else {
    body = (
      <NodeDetails
        node={node}
        log={query.data?.log ?? []}
        seenBy={query.data?.seen_by ?? []}
        seenTotal={query.data?.seen_by_total ?? 0}
        supersededBy={query.data?.superseded_by ?? []}
        nodes={nodes}
        scope={scope}
        now={now}
        openNode={openNode}
        openLog={openLog}
        top={
          <>
            {notice && (
              <Notice tone="warning" live>
                {notice}
              </Notice>
            )}
            {conflict && asking === null && <ConflictNotice text={conflict} onReload={() => void reload()} reloading={query.isFetching} />}
            {error && asking === null && <Notice>{error}</Notice>}
            <StalenessPart
              node={node}
              busy={pending !== null}
              onConfirm={() => void run("confirm", async () => applied(await confirmMemoryNode(scope, node.id, node.touched_since ?? 0, node.updated_at)))}
            />
          </>
        }
      />
    );
  }

  const footer =
    node && !editing ? (
      <>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending !== null}
          onClick={() => {
            setNotice(null);
            setError(null);
            setConflict(null);
            setEditing(draftOf(node));
          }}
        >
          Edit
        </Button>
        {node.status === "active" && (
          <Button type="button" variant="outline" size="sm" disabled={pending !== null} onClick={() => onSupersede(node)}>
            Supersede…
          </Button>
        )}
        {node.status === "active" ? (
          <Button type="button" variant="outline" size="sm" disabled={pending !== null} onClick={() => setAsking("retire")}>
            Retire…
          </Button>
        ) : (
          <Button type="button" variant="outline" size="sm" disabled={pending !== null} onClick={() => void run("restore", async () => applied(await restoreMemoryNode(scope, node.id, node.updated_at)))}>
            {pending === "restore" && <SpinnerIcon size={14} />}
            Restore
          </Button>
        )}
        <span className="flex-1" />
        <Button type="button" variant="ghost" size="sm" className="hover:text-failed" disabled={pending !== null} onClick={() => setAsking("delete")}>
          Delete…
        </Button>
      </>
    ) : undefined;

  return (
    <>
      <DetailPanel
        open
        onOpenChange={(open) => !open && onClose()}
        title={<span className="block [overflow-wrap:anywhere]">{title}</span>}
        description={node ? `${KIND_LABEL[node.kind].one} in ${scopeNoun(scope)} ${scopeName(scope)}` : undefined}
        header={
          node ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {node.status === "retired" ? <RetiredBadge /> : <StatusBadge tone="ok">Active</StatusBadge>}
              <OriginBadge node={node} />
            </div>
          ) : undefined
        }
        footer={footer}
      >
        {body}
      </DetailPanel>
      {node && asking === "retire" && (
        <RetireDialog
          node={node}
          busy={pending === "retire"}
          error={error}
          conflict={conflict}
          onReload={() => void reload()}
          onClose={() => {
            setAsking(null);
            setError(null);
            setConflict(null);
          }}
          onRetire={(reason) =>
            void run("retire", async () => {
              applied(await retireMemoryNode(scope, node.id, reason, node.updated_at));
              setAsking(null);
            })
          }
        />
      )}
      {node && asking === "delete" && (
        <DeleteDialog
          name={
            <>
              “<span className="text-fg [overflow-wrap:anywhere]">{node.title}</span>”
            </>
          }
          active={node.status === "active"}
          checked={node.check !== undefined}
          busy={pending === "delete"}
          error={error}
          conflict={conflict}
          onReload={() => void reload()}
          onCancel={() => {
            setAsking(null);
            setError(null);
            setConflict(null);
          }}
          onDelete={() =>
            void run("delete", async () => {
              await deleteMemoryNode(scope, node.id, node.updated_at);
              forgetMemoryNode(client, node.id);
              setAsking(null);
              onDeleted(node);
            })
          }
        />
      )}
    </>
  );
}

function StalenessPart({ node, busy, onConfirm }: { node: MemoryNode; busy: boolean; onConfirm: () => void }) {
  if (node.status !== "active" || stalenessText(node) === undefined) return null;
  const last = node.needs_review?.run_id ?? node.last_touched_run;
  return (
    <section aria-label="Is it still true?" className="space-y-2 border-y border-line py-3 text-body">
      <StalenessLine node={node} className="text-body" />
      {last !== undefined && (
        <p className="text-body text-muted">
          {node.needs_review === undefined ? "Last touched by" : "By"}{" "}
          <a href={runHref(last)} className="font-mono break-all link">
            {last}
          </a>
        </p>
      )}
      <Sentence className="text-body text-muted">Agents still get this note, with this line. Read the note against the code of now.</Sentence>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onConfirm}>
        {busy && <SpinnerIcon size={14} />}
        Still true
      </Button>
    </section>
  );
}

function ConflictNotice({ text, onReload, reloading, keepsDraft = false }: { text: string; onReload: () => void; reloading: boolean; keepsDraft?: boolean }) {
  return (
    <Notice tone="warning">
      <p>The server did not save the change: {text}.</p>
      {keepsDraft && <Sentence className="mt-1">Your text stays in the form. Save waits until you have loaded the version saved now.</Sentence>}
      <Button type="button" variant="outline" size="sm" className="mt-2" disabled={reloading} onClick={onReload}>
        {reloading && <SpinnerIcon size={14} />}
        Reload the note
      </Button>
    </Notice>
  );
}

function NewerVersion({ node, onTake }: { node: MemoryNode; onTake: () => void }) {
  return (
    <section aria-label="The version saved now" className="space-y-2 border-y border-line-strong py-3 text-body">
      <Sentence className="font-medium text-fg">The version saved now, by someone else</Sentence>
      <Sentence className="text-body text-muted">Your text is still in the form above. Saving replaces this version with it.</Sentence>
      <p className="text-fg [overflow-wrap:anywhere]">{node.title}</p>
      {node.body.trim() !== "" && <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{node.body}</p>}
      <Button type="button" variant="outline" size="sm" onClick={onTake}>
        Start again from this version
      </Button>
    </section>
  );
}

function NodeDetails({
  node,
  log,
  seenBy,
  seenTotal,
  supersededBy,
  nodes,
  scope,
  now,
  openNode,
  openLog,
  top,
}: {
  node: MemoryNode;
  log: MemoryNodeView["log"];
  seenBy: NonNullable<MemoryNodeView["seen_by"]>;
  seenTotal: number;
  supersededBy: readonly string[];
  nodes: readonly MemoryNode[];
  scope: MemoryScopeRef;
  now: number;
  openNode: (id: string) => void;
  openLog: (id: string) => void;
  top: ReactNode;
}) {
  const s = node.source;
  const sameConcept = node.concept === undefined ? [] : nodes.filter((n) => n.id !== node.id && n.concept === node.concept);
  const nodeLink = (id: string, label: ReactNode) => (
    <a
      href={memoryHref({ scope, node: id })}
      className="font-mono link"
      onClick={(e) => {
        e.preventDefault();
        openNode(id);
      }}
    >
      {label}
    </a>
  );
  const facts: Fact[] = [];
  if (node.anchors.length > 0)
    facts.push({
      label: "Applies to",
      value: (
        <ul className="space-y-0.5">
          {node.anchors.map((a, i) => (
            <li key={`${a.path}-${i}`} className="font-mono break-all">
              {a.path}
              {a.symbol && <span className="text-muted"> {a.symbol}</span>}
            </li>
          ))}
        </ul>
      ),
    });
  else facts.push({ label: "Applies to", value: <span className="text-muted">The whole {scopeNoun(scope)}</span> });
  if (node.check) facts.push({ label: "Check", value: <CheckRule check={node.check} /> });
  if (node.concept) facts.push({ label: "Concept", value: <span className="font-mono break-all">{node.concept}</span> });
  if (sameConcept.length > 0) facts.push({ label: "Same concept", value: <span className="flex flex-col">{sameConcept.map((n) => <span key={n.id} className="[overflow-wrap:anywhere]">{nodeLink(n.id, n.title)}</span>)}</span> });
  if (node.review_after) facts.push({ label: "Review after", value: node.review_after });
  if (node.confirmed_at) facts.push({ label: "Confirmed", value: <time dateTime={node.confirmed_at}>{exactTime(node.confirmed_at)}</time> });
  if (s.run_id)
    facts.push({
      label: "From run",
      value: (
        <a href={runHref(s.run_id)} className="font-mono break-all link">
          {s.run_id}
        </a>
      ),
    });
  if (node.supersedes) facts.push({ label: "Supersedes", value: nodeLink(node.supersedes, node.supersedes) });
  if (supersededBy.length > 0) facts.push({ label: "Superseded by", value: <span className="flex flex-col">{supersededBy.map((by) => <span key={by}>{nodeLink(by, by)}</span>)}</span> });
  facts.push({ label: "Changed", value: <time dateTime={node.updated_at}>{exactTime(node.updated_at)}</time> });
  const more: Fact[] = [];
  if (s.decision) more.push({ label: "Decision", value: s.decision.replace(/_/g, " ") });
  if (s.ticket) more.push({ label: "Ticket", value: <span className="break-all">{s.ticket}</span> });
  if (s.base_sha) more.push({ label: "Base commit", value: <span className="font-mono">{s.base_sha.slice(0, 7)}</span> });
  if (s.commit_sha) more.push({ label: "Commit", value: <span className="font-mono">{s.commit_sha.slice(0, 7)}</span> });
  if (s.tree) more.push({ label: "Tree", value: <span className="font-mono">{s.tree.slice(0, 7)}</span> });
  if (s.change_request_url) more.push({ label: "Change request", value: <span className="font-mono break-all">{s.change_request_url}</span> });
  more.push({ label: "Created", value: <time dateTime={node.created_at}>{exactTime(node.created_at)}</time> });
  more.push({ label: "Id", value: <span className="font-mono break-all">{node.id}</span> });

  return (
    <>
      {top}
      {node.status === "retired" && (
        <div className="border-y border-line py-3 text-body">
          <Sentence className="font-medium text-fg">Retired: agents do not get this note. The text is kept, and Restore makes it active again.</Sentence>
          {node.retired_reason && <p className="mt-1 whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">Reason: {node.retired_reason}</p>}
        </div>
      )}
      <Section title="Text" level={3}>
        {node.body.trim() === "" ? <p className="text-body text-muted">No text, only the title.</p> : <p className="text-body whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">{node.body}</p>}
      </Section>
      <Section title="Where it applies and where it came from" level={3}>
        <FactList facts={facts} more={more} />
      </Section>
      <Section title="Runs that saw it" level={3}>
        {seenBy.length === 0 ? (
          <Sentence className="text-body text-muted">No run yet. When memory is on, the implement and review prompts of a ticket run can get this note; each such prompt is listed here.</Sentence>
        ) : (
          <>
            <ol className="space-y-1.5" aria-label="Runs that saw this note">
              {seenBy.map((r) => (
                <li key={`${r.run_id}-${r.stage}-${r.round ?? 0}-${r.at}`} className="flex min-w-0 items-baseline gap-2 text-body">
                  <a href={runHref(r.run_id)} className="min-w-0 truncate font-mono link">
                    {r.run_id}
                  </a>
                  <span className="shrink-0 text-muted">{servedStage(r.stage, r.round)} stage</span>
                  <time dateTime={r.at} className="ml-auto shrink-0 text-count text-muted tabular-nums">
                    {relativeTime(r.at, now)}
                  </time>
                </li>
              ))}
            </ol>
            {seenTotal > seenBy.length && <p className="mt-1.5 text-body text-muted">The newest {seenBy.length} of {seenTotal}. The log lists them all.</p>}
          </>
        )}
      </Section>
      <Section
        title="Log of this note"
        level={3}
        actions={
          <Button type="button" variant="link" size="xs" className="px-0" onClick={() => openLog(node.id)}>
            Open in the log
          </Button>
        }
      >
        {log.length === 0 ? (
          <p className="text-body text-muted">Loading…</p>
        ) : (
          <ol className="space-y-1.5" aria-label="Log of this note">
            {log.slice(0, 8).map((e) => (
              <li key={e.seq} className="flex min-w-0 items-baseline gap-2 text-body">
                <span className="shrink-0 font-medium text-fg">{actionLabel(e.action)}</span>
                <span className="min-w-0 truncate text-muted">{logDetail(e)}</span>
                <time dateTime={e.at} className="ml-auto shrink-0 text-count text-muted tabular-nums">
                  {relativeTime(e.at, now)}
                </time>
              </li>
            ))}
          </ol>
        )}
      </Section>
    </>
  );
}

function RetireDialog({
  node,
  busy,
  error,
  conflict,
  onReload,
  onClose,
  onRetire,
}: {
  node: MemoryNode;
  busy: boolean;
  error: string | null;
  conflict: string | null;
  onReload: () => void;
  onClose: () => void;
  onRetire: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const tooLong = reason.length > MEMORY_LIMITS.retiredReason;
  const empty = reason.trim() === "";
  return (
    <Dialog title="Retire this note?" onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!empty && !tooLong && !busy) onRetire(reason);
        }}
      >
        <p className="text-body text-muted">
          Retire hides “<span className="text-fg [overflow-wrap:anywhere]">{node.title}</span>” from agents. The text stays, the page still shows it under Retired, and you can restore it at any time.
        </p>
        <div>
          <div className="mb-1.5 flex items-baseline justify-between gap-2">
            <Label htmlFor="retire-reason" className="text-body text-muted">
              Why is it no longer true?
            </Label>
            <span className={tooLong ? "text-count text-failed tabular-nums" : "text-count text-muted tabular-nums"}>{`${reason.length} / ${MEMORY_LIMITS.retiredReason}`}</span>
          </div>
          <Textarea id="retire-reason" className="min-h-20 text-body" value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={Boolean(error) || tooLong} data-autofocus />
        </div>
        {conflict && (
          <Notice tone="warning">
            <p>The server did not retire it: {conflict}.</p>
            <Button type="button" variant="outline" size="sm" className="mt-2" onClick={onReload}>
              Reload the note
            </Button>
          </Notice>
        )}
        {error && <Notice>{error}</Notice>}
        <div className={DIALOG_ACTIONS}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={empty || tooLong || busy}>
            {busy && <SpinnerIcon size={14} />}
            Retire the note
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

// The opener (Delete… in the panel) is not the confirm control, and the focus starts on Cancel.
export function DeleteDialog({
  name,
  active,
  checked = false,
  busy,
  error,
  conflict,
  onReload,
  onCancel,
  onDelete,
}: {
  name: ReactNode;
  active: boolean;
  checked?: boolean;
  busy: boolean;
  error: string | null;
  conflict: string | null;
  onReload?: () => void;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const returnFocus = useReturnFocus();
  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent aria-modal="true" onCloseAutoFocus={returnFocus} className="gap-0 rounded-lg border-failed bg-pop p-0 shadow-pop sm:max-w-md">
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-title leading-snug">Delete this note for good?</AlertDialogTitle>
        </AlertDialogHeader>
        <div className="px-5 py-4">
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-body text-muted">
              <p>{name}</p>
              <p>The title, the text and the paths are removed from the server, also from disk. This cannot be undone.</p>
              <p>The log keeps the id, the actions, the times and the runs that saw the note, but none of its words.</p>
              <p>What an agent quoted from the note stays in the history of that run. Runs from before the server took notes out of stored prompts can still show the title.</p>
              {checked && <p>A run that used the check of this note keeps its patterns in the history of the run.</p>}
              {active && <p>To only hide it from agents and keep the text, retire it instead.</p>}
            </div>
          </AlertDialogDescription>
          {conflict && (
            <Notice tone="warning" className="mt-3">
              <p>The server did not delete it: {conflict}.</p>
              {onReload && (
                <Button type="button" variant="outline" size="sm" className="mt-2" onClick={onReload}>
                  Reload the note
                </Button>
              )}
            </Notice>
          )}
          {error && <Notice className="mt-3">{error}</Notice>}
          <AlertDialogFooter className="mt-5">
            <AlertDialogCancel variant="ghost" onClick={onCancel}>
              Cancel
            </AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={onDelete} disabled={busy}>
              {busy && <SpinnerIcon size={14} />}
              Delete for good
            </Button>
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
