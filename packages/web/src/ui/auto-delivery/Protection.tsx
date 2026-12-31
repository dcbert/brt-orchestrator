import { DIFFER_TEXT, MACHINES_TEXT, NO_INDEPENDENT_CHECK, OLD_ANSWER, STATE_WORDS, type ProtectionView } from "../../auto-delivery/protection.ts";
import { Mark } from "../../components/app/mark.tsx";
import { MachineName, UntrustedText } from "../../components/app/untrusted.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { cn } from "../../lib/utils.ts";

// One of three lines. Protected is quiet and keeps to one line: who said it is one step away. Not protected and not
// known carry the permanent warning, never folded, with who said it and how old in place. Every value from a runner or
// the forge (a check name, the branch, the forge's message) is untrusted text.
export function ProtectionLine({ view, hostnames, className }: { view: ProtectionView; hostnames: ReadonlyMap<string, string>; className?: string }) {
  const details = <Details view={view} hostnames={hostnames} />;
  return (
    <div className={cn("space-y-0.5 text-body", className)} data-testid="row-protection" data-protection={view.state}>
      <p className={cn("flex items-start gap-2", view.warn ? "text-fg" : "text-muted")}>
        {view.warn && <Mark kind="need" className="mt-[3px]" />}
        <span className="[overflow-wrap:anywhere]">
          <span className="font-medium">{view.head}</span>
          {view.reason !== undefined && <>: {view.reason}</>}
          {view.detail !== undefined && (
            <>
              {" "}
              (the forge said: <UntrustedText value={view.detail} max={160} />)
            </>
          )}
          {view.checks.length > 0 && (
            <>
              {": "}
              {view.checks.map((name, i) => (
                <span key={`${i}:${name}`}>
                  {i > 0 && ", "}
                  <UntrustedText value={name} max={60} className="font-mono" />
                </span>
              ))}
              {view.checks_left_out > 0 && <> and {view.checks_left_out} more</>}
            </>
          )}
          .
          {!view.warn && (
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" variant="link" size="xs" className="ml-1 h-auto p-0 text-body" data-testid="protection-details">
                  Who said it
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-96 space-y-1 text-body" data-testid="protection-details-content">
                {details}
              </PopoverContent>
            </Popover>
          )}
        </span>
      </p>
      {view.warn && (
        <>
          <p className="pl-5.5 text-fg">{NO_INDEPENDENT_CHECK}</p>
          <div className="pl-5.5">{details}</div>
        </>
      )}
    </div>
  );
}

function Details({ view, hostnames }: { view: ProtectionView; hostnames: ReadonlyMap<string, string> }) {
  return (
    <>
      {view.said !== undefined && (
        <p className="text-muted [overflow-wrap:anywhere]" data-testid="protection-said">
          {view.said.by_server ? "Asked the runner of " : "Said by the runner of "}
          <MachineName id={view.said.machine_id} hostname={hostnames.get(view.said.machine_id)} />, {view.said.ago}
          {view.branch !== undefined && (
            <>
              , branch <UntrustedText value={view.branch} max={60} className="font-mono" />
            </>
          )}
          .{view.said.old && <span className="text-fg"> {OLD_ANSWER}</span>}
        </p>
      )}
      {view.machines !== undefined && (
        <div className={view.warn ? "text-fg" : "text-muted"} data-testid="protection-machines">
          <p>{view.differ ? DIFFER_TEXT : MACHINES_TEXT}</p>
          <ul className="list-disc pl-4">
            {view.machines.map((m) => (
              <li key={m.machine_id}>
                <MachineName id={m.machine_id} hostname={hostnames.get(m.machine_id)} />: {STATE_WORDS[m.state]}
                {m.reason !== undefined && <> ({m.reason})</>}
                {m.ago !== undefined && <>, {m.ago}</>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
