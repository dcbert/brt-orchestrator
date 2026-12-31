import type { AgentContext, ContextItem, ContextSource } from "@brt/protocol";
import { ChevronRightIcon } from "lucide-react";

export const SOURCE_LABEL: Record<ContextSource, string> = {
  repo: "repo",
  kit: "worker kit",
  declared_global: "declared for all repos",
  declared_repo: "declared for this repo",
};

const KIND_LABEL: Record<ContextItem["kind"], string> = { instruction: "Instruction file", skill: "Skill", agent: "Agent definition" };
const KIND_TITLE: Record<ContextItem["kind"], string> = { instruction: "Instruction files", skill: "Skills", agent: "Agent definitions" };
const KINDS = ["instruction", "skill", "agent"] as const;

export const contextSummary = (context: AgentContext): string => {
  const count = (kind: ContextItem["kind"]) => context.items.filter((item) => item.kind === kind).length;
  const files = count("instruction");
  const skills = count("skill");
  return `${files} instruction file${files === 1 ? "" : "s"}, ${skills} skill${skills === 1 ? "" : "s"}`;
};

function Item({ item }: { item: ContextItem }) {
  const title = item.kind === "skill" ? item.name : item.path;
  return (
    <li data-testid="context-item">
      <details className="group">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 text-body text-muted hover:text-fg">
          <ChevronRightIcon size={11} className="transition-transform group-open:rotate-90" />
          <span className="font-mono text-fg">{title}</span>
          {item.repo !== undefined && <span>repo {item.repo}</span>}
          <span data-testid="context-source">
            {SOURCE_LABEL[item.source]}
          </span>
          {item.sha256 !== "" && (
            <span className="font-mono">{item.sha256.slice(0, 12)}</span>
          )}
        </summary>
        <div className="mt-1.5 ml-4 space-y-1.5">
          <p className="text-body text-muted">
            {KIND_LABEL[item.kind]} at <span className="font-mono">{item.path}</span>, {item.bytes} bytes{item.sha256 !== "" && <>, sha256 <span className="font-mono break-all">{item.sha256}</span></>}.
          </p>
          {item.note !== undefined && <p className="text-body text-fg">{item.note}</p>}
          {item.text !== undefined ? (
            <pre className="max-h-80 overflow-auto rounded-md bg-raised px-3 py-2 text-body whitespace-pre-wrap text-fg" data-testid="context-text">
              {item.text}
            </pre>
          ) : (
            <p className="text-body text-muted">The runner did not send the text.</p>
          )}
          {item.truncated && <p className="text-body text-fg">The text is cut at a size limit. The hash is of the whole file.</p>}
          {item.files !== undefined && item.files.length > 0 && (
            <ul className="text-body text-muted">
              {item.files.map((file) => (
                <li key={file.path}>
                  <span className="font-mono text-fg">{file.path}</span> {file.bytes} bytes <span className="font-mono">{file.sha256.slice(0, 12)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </li>
  );
}

// Text of a repo or a kit is shown as plain text, never as markup.
export function AgentContextList({ context }: { context: AgentContext }) {
  const skipped = context.skipped ?? [];
  return (
    <div className="space-y-3">
      <p className="text-body text-muted">As the runner found them when it prepared the run. The run may not change them.</p>
      {context.items.length === 0 && <p className="text-body text-muted">The run has no instruction file and no skill.</p>}
      {KINDS.map((kind) => {
        const items = context.items.filter((item) => item.kind === kind);
        if (items.length === 0) return null;
        return (
          <div key={kind}>
            <h3 className="mb-1 text-body font-semibold text-fg">
              {KIND_TITLE[kind]} ({items.length})
            </h3>
            <ul className="space-y-1">
              {items.map((item) => (
                <Item key={`${item.repo ?? ""}:${item.path}`} item={item} />
              ))}
            </ul>
          </div>
        );
      })}
      {skipped.length > 0 && (
        <div data-testid="context-skipped">
          <h3 className="mb-1 text-body font-semibold text-fg">Skills not loaded ({skipped.length})</h3>
          <ul className="space-y-0.5 text-body text-muted">
            {skipped.map((skill) => (
              <li key={`${skill.repo ?? ""}:${skill.source}:${skill.name}`}>
                <span className="font-mono text-fg">{skill.name}</span> ({SOURCE_LABEL[skill.source]}
                {skill.repo !== undefined && `, repo ${skill.repo}`}): {skill.reason}.
              </li>
            ))}
          </ul>
        </div>
      )}
      {context.incomplete && <p className="text-body text-fg">The list is not complete: the runner found more than it lists, or could not read a folder.</p>}
    </div>
  );
}
