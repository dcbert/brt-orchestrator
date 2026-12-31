import { MEMORY_LIMITS, type EvidenceMemoryServed, type EvidencePack, type MemoryMark, type MemoryMarks } from "@brt/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { useRef, useState } from "react";
import { fetchMemoryMarks, markMemoryNode } from "../../api.ts";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { memoryHref } from "../../memory/model.ts";
import { ApiErrorLine, plural } from "./shared.tsx";

const KIND: Record<string, string | undefined> = {
  constraint: "Constraint",
  rejection: "Rejected approach",
  change_request: "Change request",
  decision: "Decision",
  finding: "Finding",
  note: "Note",
};

// prompts: the stages whose prompt had the node. asked: the stages whose session got it from a memory query.
type ServedNode = { first: EvidenceMemoryServed; prompts: string[]; asked: string[] };

// One row per node, with every way the run got it.
function servedNodes(list: readonly EvidenceMemoryServed[]): ServedNode[] {
  const byId = new Map<string, ServedNode>();
  for (const entry of list) {
    const stage = entry.round === undefined || entry.stage === "implement" ? entry.stage : `${entry.stage} ${entry.round}`;
    const known: ServedNode = byId.get(entry.node_id) ?? { first: entry, prompts: [], asked: [] };
    byId.set(entry.node_id, known);
    const list = entry.via === "tool" ? known.asked : known.prompts;
    if (!list.includes(stage)) list.push(stage);
  }
  return [...byId.values()];
}

const nodeHref = (entry: EvidenceMemoryServed): string | undefined => {
  if (entry.repo !== undefined) return memoryHref({ scope: { repo: entry.repo }, node: entry.node_id });
  if (entry.workspace !== undefined) return memoryHref({ scope: { workspace: entry.workspace }, node: entry.node_id });
  return undefined;
};

const MARK_ITEM = "h-7 border border-control px-2";

// What the person thinks of the note after this run. Pressing the chosen one again takes the mark away.
function Marks({ runId, node, marks }: { runId: string; node: EvidenceMemoryServed; marks: MemoryMarks["marks"] }) {
  const client = useQueryClient();
  const sending = useRef(false);
  const mutation = useMutation({
    mutationFn: (mark: MemoryMark | null) => markMemoryNode(runId, node.node_id, mark),
    onSuccess: (answer) => {
      client.setQueryData(["memory-marks", runId], answer);
      void client.invalidateQueries({ queryKey: ["memory"] });
    },
    onSettled: () => {
      sending.current = false;
    },
  });
  // A disabled button would lose the keyboard focus, so a press while saving is ignored instead.
  const press = (value: string) => {
    if (sending.current) return;
    sending.current = true;
    mutation.mutate(value === "" ? null : (value as MemoryMark));
  };
  return (
    <div className="mt-1.5">
      <ToggleGroup
        type="single"
        spacing={1}
        value={marks[node.node_id] ?? ""}
        aria-busy={mutation.isPending}
        onValueChange={press}
        aria-label={`Your mark for the note ${node.title ?? node.node_id}`}
      >
        <ToggleGroupItem value="useful" className={MARK_ITEM}>
          Useful
        </ToggleGroupItem>
        <ToggleGroupItem value="wrong" className={MARK_ITEM}>
          Wrong or outdated
        </ToggleGroupItem>
      </ToggleGroup>
      {mutation.error && <ApiErrorLine message={`The mark was not saved: ${mutation.error.message}`} />}
    </div>
  );
}

function Row({ node, runId, marks }: { node: ServedNode; runId: string; marks: MemoryMarks["marks"] | undefined }) {
  const { first } = node;
  const href = first.status === "active" || first.status === "retired" ? nodeHref(first) : undefined;
  return (
    <li className="py-2 first:pt-0 last:pb-0" data-testid="memory-served-row">
      <p className="text-body text-fg [overflow-wrap:anywhere]">
        {first.status === "deleted" || first.status === "unknown" ? (
          <span className="text-muted">
            {first.status === "deleted" ? "Deleted node" : "Note"} <span className="font-mono">{first.node_id}</span>
          </span>
        ) : href !== undefined ? (
          <a href={href} className="link">
            {first.title}
          </a>
        ) : (
          first.title
        )}
      </p>
      <p className="text-body text-muted">
        {first.status === "deleted" ? "Deleted since the run saw it" : first.status === "unknown" ? "Could not be read now" : (KIND[first.kind ?? ""] ?? first.kind)}
        {first.status === "retired" && ", retired since the run saw it"}
        {node.prompts.length > 0 && `, in the ${node.prompts.join(", ")} prompt`}
        {node.asked.length > 0 && `, asked for in the ${node.asked.join(", ")} session`}
      </p>
      {marks && (first.status === "active" || first.status === "retired") && <Marks runId={runId} node={first} marks={marks} />}
    </li>
  );
}

// The notes that the run got, in its prompts or as answers to its memory queries. Evidence, not a warning: closed by default.
export function MemoryServedPart({ pack }: { pack: EvidencePack }) {
  const nodes = servedNodes(pack.memory_served ?? []);
  const [open, setOpen] = useState(false);
  const marks = useQuery({ queryKey: ["memory-marks", pack.run_id], queryFn: () => fetchMemoryMarks(pack.run_id), enabled: open && nodes.length > 0 });
  if (nodes.length === 0) return null;
  const changed = nodes.filter((n) => n.first.status === "retired" || n.first.status === "deleted").length;
  const unread = nodes.filter((n) => n.first.status === "unknown").length;
  const leftOut = pack.memory_left_out ?? [];
  return (
    <details className="group border-t border-line" data-testid="memory-served" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-x-3 py-3 text-body font-medium text-fg select-none hover:text-ink">
        <span className="flex items-center gap-2">
          <ChevronRightIcon size={11} className="text-muted transition-transform group-open:rotate-90" />
          Memory this run saw
        </span>
        <span className="text-body font-normal text-muted">
          {plural(nodes.length, "note", "notes")}
          {changed > 0 && `, ${changed} retired or deleted since`}
          {unread > 0 && `, ${unread} could not be read`}
        </span>
      </summary>
      <div className="pb-3">
        <p className="mb-2 text-body text-muted">Notes that a person saved for this code. The agent got them as data, in its prompt or when it searched the memory, with the ticket and the instructions winning over them.</p>
        <ul className="divide-y divide-line">
          {nodes.map((node) => (
            <Row key={node.first.node_id} node={node} runId={pack.run_id} marks={marks.data?.marks} />
          ))}
        </ul>
        {marks.error && <ApiErrorLine message={`The marks could not be loaded: ${marks.error.message}`} />}
        {leftOut.map((l) => (
          <p key={`${l.stage}-${l.round ?? 0}`} className="mt-2 text-body text-muted" data-testid="memory-left-out">
            {l.count === 1 ? "1 more note" : `${l.count} more notes`} did not fit in the {l.round === undefined || l.stage === "implement" ? l.stage : `${l.stage} ${l.round}`} prompt (at most {MEMORY_LIMITS.sliceNodes} notes and {MEMORY_LIMITS.sliceChars} characters).
          </p>
        ))}
      </div>
    </details>
  );
}
