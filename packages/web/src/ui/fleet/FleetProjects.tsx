import { OTHER_PROJECT } from "@brt/protocol";
import { Fragment, useState, type ReactNode } from "react";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { limitText, NOT_KNOWN, showsSlotsByProject, type ProjectAtLimit, type ProjectShare } from "../../fleet/projects.ts";
import { ProjectMark } from "../shell/ProjectSwitcher.tsx";

// More than four items show three and a button for the rest, so a long list of projects does not fill the header.
const CUT = 3;

export function CutList<T>({ items, keyOf, render, separator }: { items: readonly T[]; keyOf: (item: T) => string; render: (item: T) => ReactNode; separator: ReactNode }) {
  const [all, setAll] = useState(false);
  const cut = items.length > CUT + 1;
  const shown = all || !cut ? items : items.slice(0, CUT);
  return (
    <>
      {shown.map((item, i) => (
        <Fragment key={keyOf(item)}>
          {i > 0 && separator}
          {render(item)}
        </Fragment>
      ))}
      {cut && (
        <>
          {" "}
          <Button type="button" variant="link" className="h-auto px-0 py-0 text-body" aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? "show less" : `and ${items.length - CUT} more`}
          </Button>
        </>
      )}
    </>
  );
}

const DOT = (
  <>
    <span aria-hidden="true"> · </span>
    <span className="sr-only">, </span>
  </>
);

const NAME = "inline-block max-w-40 min-w-0 truncate align-bottom text-fg";

function ShareName({ share }: { share: ProjectShare }) {
  if (share.project) return <IsolatedText value={share.project.name} className={NAME} />;
  return <span className="text-fg">{share.id === OTHER_PROJECT ? "Other" : "not known yet"}</span>;
}

export function Share({ share }: { share: ProjectShare }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 whitespace-nowrap" data-testid="project-share">
      {share.id !== NOT_KNOWN && <ProjectMark project={share.project} />}
      <ShareName share={share} />{" "}
      <span className="font-medium text-fg tabular-nums">
        {share.count}
        <span className="sr-only"> {share.count === 1 ? "run" : "runs"}</span>
      </span>
    </span>
  );
}

function AtLimit({ item }: { item: ProjectAtLimit }) {
  return (
    <span data-testid="project-at-limit">
      <ProjectMark project={item.project} className="mr-1.5" />
      <IsolatedText value={item.project.name} className={NAME} />{" "}
      {limitText(item)}
    </span>
  );
}

// Which projects fill the machines. Each line shows only when it says something; without projects there is none.
export function ProjectLines({ shares, atLimit }: { shares: readonly ProjectShare[]; atLimit: readonly ProjectAtLimit[] }) {
  return (
    <div className="space-y-1 text-body text-muted" data-testid="fleet-projects">
      {showsSlotsByProject(shares) && (
        <p data-testid="slots-by-project">
          Slots by project: <CutList items={shares} keyOf={(s) => s.id} render={(s) => <Share share={s} />} separator={DOT} />
        </p>
      )}
      {atLimit.length > 0 && (
        <p data-testid="projects-at-limit">
          <CutList items={atLimit} keyOf={(a) => a.project.id} render={(a) => <AtLimit item={a} />} separator={DOT} />
        </p>
      )}
    </div>
  );
}
