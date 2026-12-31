import { EnrolMachineRequest, isLoopbackHost, type Machine, type MachineToken } from "@brt/protocol";
import { useState, type FormEvent } from "react";
import { enrolMachine } from "../../api.ts";
import { useFeedStore } from "../../feed/react.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Dialog, DIALOG_ACTIONS } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { LabelsInput } from "../shared/LabelsInput.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";
import { useCopied } from "../shared/use-copied.ts";

// The runner dials the orchestrator on the same host and port that served this page.
// A page served over http on a host that is not loopback would hand the worker a ws:// URL the runner refuses.
export function hubUrl(location: { protocol: string; host: string }): string {
  let hostname = location.host;
  try {
    hostname = new URL(`${location.protocol}//${location.host}`).hostname;
  } catch {
    // A host that does not parse is not loopback, so the command uses wss://.
  }
  const secure = location.protocol === "https:" || !isLoopbackHost(hostname);
  return `${secure ? "wss" : "ws"}://${location.host}`;
}

const quote = (arg: string) => (/^[\w.:/@=+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'"'"'`)}'`);

// The token goes in on stdin: printf is a shell builtin, so the token is not in the process list.
// An existing env file keeps its token unless --replace-token is given.
// workspaceRoot: the folder on the worker with agent-docs/workflow.env. The runner takes its repos from there.
export function installCommands(server: string, token: string, machineId: string, replace = false, workspaceRoot = ""): string[] {
  const root = workspaceRoot.trim();
  const install = `printf '%s\\n' ${quote(token)} | deploy/install-runner.sh --server ${quote(server)} --token - --machine-id ${quote(machineId)}${!replace && root !== "" ? ` --workspace-root ${quote(root)}` : ""}`;
  return replace
    ? [`${install} --replace-token --apply`, "systemctl --user restart brt-runner"]
    : [`${install} --apply`, "systemctl --user enable --now brt-runner"];
}

const ID_RULE = /^[\w.-]{1,60}$/;

// How a runner gets its repos. The Fleet card, the enrol panel and the New run page say it with the same words.
export const HOW_TO_ADD_REPOS =
  "A runner takes its repos from REPOS in agent-docs/workflow.env of its workspace folder (--workspace-root of the installer, needed for ticket runs), or from BRT_REPOS=alias=/path,alias2=/path2 in its env file ~/.config/brt/runner.env. Restart the runner after a change.";
export const UPGRADE_DOC = "https://github.com/dcbert/brt-orchestrator/blob/main/docs/guides/upgrading.md#steps";
export const ADD_A_WORKER_DOC = "https://github.com/dcbert/brt-orchestrator/blob/main/docs/guides/add-a-worker.md#give-it-repos";

export function EnrolDialog({ onClose, onEnrolled }: { onClose: () => void; onEnrolled: (result: MachineToken, workspaceRoot: string) => void }) {
  const store = useFeedStore();
  const [id, setId] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [labels, setLabels] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idProblem = id !== "" && !ID_RULE.test(id) ? "Use 1 to 60 letters, digits, or the signs _ . -" : null;

  // Not a react-query mutation: its cache would keep the token in memory after the panel is closed.
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = EnrolMachineRequest.safeParse({ id: id.trim(), labels });
    if (!body.success || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await enrolMachine(body.data);
      store.upsertMachine(result.machine);
      onEnrolled(result, workspaceRoot.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    }
  };

  return (
    <Dialog title="Enrol a machine" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-body text-muted">
          The server makes a token for the machine. You install the runner on the worker with that token, and the machine appears here when it connects.
        </p>
        <div>
          <Label htmlFor="enrol-machine-id" className="mb-2 text-body text-muted">
            Machine id
          </Label>
          <Input
            id="enrol-machine-id"
            value={id}
            onChange={(e) => setId(e.target.value)}
            className="font-mono placeholder:font-sans"
            placeholder="worker-2"
            spellCheck={false}
            autoComplete="off"
            data-autofocus
            required
            aria-invalid={idProblem ? true : undefined}
            aria-describedby="enrol-machine-id-hint"
          />
          <FieldHint id="enrol-machine-id-hint" error={idProblem !== null}>
            {idProblem ?? "A short name that stays the same, such as the host name."}
          </FieldHint>
        </div>
        <LabelsInput label="Labels (optional)" labels={labels} onChange={setLabels} hint="A run that asks for labels goes only to machines that have all of them." />
        <div>
          <Label htmlFor="enrol-workspace-root" className="mb-2 text-body text-muted">
            Workspace folder on the worker <span className="font-normal text-muted">(optional)</span>
          </Label>
          <Input
            id="enrol-workspace-root"
            value={workspaceRoot}
            onChange={(e) => setWorkspaceRoot(e.target.value)}
            className="font-mono placeholder:font-sans"
            placeholder="/home/me/work"
            spellCheck={false}
            autoComplete="off"
            aria-describedby="workspace-root-hint"
          />
          <FieldHint id="workspace-root-hint">
            The folder with agent-docs/workflow.env: the runner takes its repos from its REPOS, and ticket runs need it. Without it, set BRT_REPOS in the runner&apos;s env file; a runner with no repo takes no run.
          </FieldHint>
        </div>
        {error && <Notice>{error}</Notice>}
        <div className={DIALOG_ACTIONS}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending || id.trim() === "" || idProblem !== null}>
            {pending && <SpinnerIcon size={14} />}
            Enrol and make a token
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

// The word "Copied" shows in the button, and a screen reader hears it from the status line.
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, copy] = useCopied();
  return (
    <Button type="button" variant="outline" size="sm" onClick={() => void copy(text)} className="h-8 shrink-0 px-2.5 text-body" aria-label={label}>
      {copied ? "Copied" : "Copy"}
      <span role="status" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </Button>
  );
}

export function CopyLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-line bg-canvas py-1.5 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 py-0.5 font-mono text-body leading-relaxed break-all whitespace-pre-wrap text-fg select-all">{text}</code>
      <CopyButton text={text} label={label} />
    </div>
  );
}

// Shows a token once. The parent holds the only copy and drops it when this closes.
export function TokenPanel({ machine, token, isNew, onClose, workspaceRoot = "" }: { machine: Machine; token: string; isNew: boolean; onClose: () => void; workspaceRoot?: string }) {
  const [step1, step2] = installCommands(hubUrl(window.location), token, machine.id, !isNew, workspaceRoot);
  return (
    <Dialog title={isNew ? `${machine.id} is enrolled` : `New token for ${machine.id}`} onClose={onClose} wide dismissable={false}>
      <div className="space-y-4">
        <div role="note" className="flex items-start gap-2 text-body">
          <Mark kind="need" className="mt-0.5" />
          <p>
            <span className="font-medium text-fg">Copy the token now. It will not be shown again.</span>{" "}
            <span className="text-muted">The server keeps only a hash of it. If you lose it, make a new token.</span>
          </p>
        </div>
        <div>
          <h3 className="mb-1.5 text-body font-medium text-muted">Token</h3>
          <CopyLine text={token} label="Copy the token" />
        </div>
        <div>
          <h3 className="mb-1.5 text-body font-medium text-muted">On the worker machine, in a checkout of brt-orchestrator</h3>
          <ol className="list-decimal space-y-3 pl-5 marker:text-muted">
            <li>
              <p className="mb-1 text-body text-muted">{isNew ? "Install the runner with this token" : "Put the new token in the runner's env file"}</p>
              {step1 && <CopyLine text={step1} label="Copy the install command" />}
            </li>
            <li>
              <p className="mb-1 text-body text-muted">{isNew ? "Start it now and at every login" : "Restart the runner"}</p>
              {step2 && <CopyLine text={step2} label="Copy the start command" />}
            </li>
          </ol>
          <p className="mt-2.5 text-body text-muted">
            {isNew
              ? "When the runner connects, the machine shows as online on this page."
              : "The runner that used the old token is no longer accepted until it has the new one."}
          </p>
          {isNew && workspaceRoot.trim() === "" && (
            <p role="note" className="mt-3 flex items-start gap-2 text-body text-fg" data-testid="no-repos-note">
              <Mark kind="need" className="mt-0.5" />
              <span>
                This command gives the runner no repo, so it takes no run yet. {HOW_TO_ADD_REPOS}
              </span>
            </p>
          )}
        </div>
        <div className={DIALOG_ACTIONS}>
          <Button type="button" onClick={onClose}>
            I have copied it, close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
