import { CHANGE_READ_REASONS, TYPED_FOLLOW_UP_REFUSAL, type EvidencePack, type Run } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { announce } from "../../announce.ts";
import { downloadChange } from "../../api.ts";
import { Button } from "../../components/ui/button.tsx";
import { useFeed, useNow } from "../../feed/react.tsx";
import { CopyLine } from "../fleet/Enrol.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { ApiErrorLine } from "./shared.tsx";
import { visible } from "./shown.tsx";
import { identityCommands, takeHome } from "./take-home.ts";

const NOTHING_KNOWN: readonly string[] = [];

function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const when = (iso: string): string => new Date(iso).toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

// The result of an approved run with a typed task: one file, and the commands for the person's own clone.
export function KeptChange({ run, pack, refreshing }: { run: Run; pack: EvidencePack | undefined; refreshing: boolean }) {
  const capabilities = useFeed((s) => (run.machine_id === null ? undefined : s.machines[run.machine_id]?.capabilities)) ?? NOTHING_KNOWN;
  const download = useMutation({
    mutationFn: () => downloadChange(run.id),
    onSuccess: (blob) => {
      const file = pack?.kept?.file ?? "change.patch";
      save(blob, file);
      announce(`The download of ${visible(file)} started.`);
    },
  });
  const now = useNow(30_000);
  const kept = pack?.kept;
  if (kept === undefined) {
    // Older evidence, from before the approval, has no file yet.
    if (pack === undefined || refreshing) return <p className="text-body text-muted">Loading the file of the change…</p>;
    return <p className="text-body text-fg">This run has no file of its change: none came with its approval, or what came cannot be used. Start a new run for the task.</p>;
  }
  const folder = visible(run.repo);
  const steps = takeHome({ ...kept, file: visible(kept.file) }, folder, capabilities);
  const until = kept.expires_at;
  // Only the worker knows whether the file is there, so the download stays possible after the date.
  const over = until !== undefined && Date.parse(until) <= now;
  const notFound = download.error?.message === CHANGE_READ_REASONS.gone;
  return (
    <div className="space-y-4" data-testid="kept-change">
      <p className="text-fg">Nothing was pushed, and no branch of the repo changed. Take the change as one file.</p>
      {pack?.base_date !== undefined && (
        <p className="text-body text-muted">
          It starts from commit <span className="font-mono">{kept.base_sha.slice(0, 7)}</span> of {pack.base_date}, the worker&apos;s copy of the repo. Nothing was fetched.
        </p>
      )}
      <div className="space-y-1.5">
        {over && <p className="text-fg">The worker may have removed the file after {when(until)}.</p>}
        <Button type="button" variant={over ? "outline" : "default"} onClick={() => !download.isPending && download.mutate()} aria-disabled={download.isPending || undefined} className="aria-disabled:opacity-40">
          {download.isPending && <SpinnerIcon />}
          {over ? "Try to download" : "Download the change"}
        </Button>
        <p className="text-body text-muted [overflow-wrap:anywhere]">
          <span className="font-mono">{visible(kept.file)}</span>, {Math.max(1, Math.round(kept.bytes / 1024))} KB, made by git
        </p>
        {until !== undefined && !over && <p className="text-body text-muted">You can download it until {when(until)}. After that the worker may remove it.</p>}
        {notFound ? (
          <p className="text-fg" role="alert" data-testid="kept-not-found">
            The worker did not find the file. {over ? "It removes a kept file after its date." : "Check that it uses the same state folder as before."} If you really need the change, start a new run for the task.
          </p>
        ) : (
          download.error && <ApiErrorLine message={download.error.message} />
        )}
      </div>
      {kept.local_source !== undefined && <p className="text-fg">The repo is only on the worker. These commands make a copy of it with your change, and do not need the downloaded file{kept.path === undefined ? ", except the last one" : ""}.</p>}
      {steps.map((step) => (
        <div key={step.where} className="space-y-1.5" data-testid="take-home">
          <p className="text-body text-muted">{step.where}</p>
          {step.commands.map((command) => (
            <CopyLine key={command.text} text={command.text} label={command.label} />
          ))}
        </div>
      ))}
      <div className="space-y-1.5" data-testid="git-identity">
        <p className="text-body text-muted">Does git stop with &quot;Committer identity unknown&quot;? Then it does not know your name yet. Run these two once, then the git am command again:</p>
        {identityCommands(kept.local_source === undefined ? undefined : folder).map((text) => (
          <CopyLine key={text} text={text} label={`Copy the command for ${text.includes("user.name") ? "your name" : "your e-mail"}`} />
        ))}
      </div>
      <p className="text-body text-muted">{TYPED_FOLLOW_UP_REFUSAL}</p>
    </div>
  );
}
