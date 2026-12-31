import {
  GATE_TEMPLATES,
  NEW_REPO_FORGES,
  newRepoAliasProblem,
  newRepoCommand,
  newRepoComposeAdd,
  COMPOSE_WORKER_SHELL_COMMAND,
  RESTART_COMPOSE_WORKER_COMMAND,
  newRepoProjectProblem,
  newRepoPushCommand,
  newRepoReposLine,
  RESTART_RUNNER_COMMAND,
  type Machine,
  type NewRepoForge,
} from "@brt/protocol";
import { useId, useMemo, useState, type ReactNode } from "react";
import { Sentence } from "../../components/app/sentence.tsx";
import { Section } from "../../components/app/section.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { useFeed, useNow } from "../../feed/react.tsx";
import { doctorCommand, repoDoctor } from "../../fleet/doctor.ts";
import { repoGates, isCompose } from "../../fleet/preflight.ts";
import { doesTicketRuns, machineNames, sortMachines } from "../../fleet/queue.ts";
import { Dialog } from "../shared/Dialog.tsx";
import { CopyLine } from "../fleet/Enrol.tsx";
import { DoctorLine, resultText } from "../fleet/GatesDoctor.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint } from "../shared/Notice.tsx";

const GUIDE = "https://github.com/dcbert/brt-orchestrator/blob/main/docs/guides/new-application.md";
const FORGE_TITLES = { github: "GitHub", gitlab: "GitLab" } as const;

const Code = ({ children }: { children: ReactNode }) => <code className="rounded-sm bg-canvas px-1 font-mono break-words text-fg">{children}</code>;

const Done = ({ children }: { children: ReactNode }) => (
  <p className="text-body font-semibold break-words text-ink">{children}</p>
);

export function NewApplication() {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-body text-muted">
      No repository yet?
      <Button type="button" variant="outline" size="sm" className="text-body text-fg" onClick={() => setOpen(true)}>
        New application
      </Button>
      {open && <NewApplicationDialog onClose={() => setOpen(false)} />}
    </div>
  );
}

function NewApplicationDialog({ onClose }: { onClose: () => void }) {
  const id = useId();
  const byId = useFeed((s) => s.machines);
  const machines = useMemo(() => sortMachines(Object.values(byId)), [byId]);
  const names = machineNames(machines);
  const [alias, setAlias] = useState("");
  const [project, setProject] = useState("");
  const [forge, setForge] = useState<NewRepoForge>("github");
  const [machineId, setMachineId] = useState(() => (machines.length === 1 ? (machines[0]?.id ?? "") : ""));
  const [template, setTemplate] = useState("");

  const machine = byId[machineId];
  const name = machine ? (names.get(machine.id) ?? machine.id) : "the worker";
  const aliasProblem = alias === "" ? null : newRepoAliasProblem(alias);
  const projectProblem = project === "" ? null : newRepoProjectProblem(project, forge);
  const repo = { alias, project };
  const command = newRepoCommand(repo, template, forge, machine !== undefined && isCompose([machine]));
  const label = (key: string, text: string) => (
    <Label htmlFor={`${id}-${key}`} className="mb-2 text-body text-muted">
      {text}
    </Label>
  );

  return (
    <Dialog title="New application" onClose={onClose} wide
      footer={
        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={onClose}>
            Done
          </Button>
        </div>
      }
    >
      <div className="relative space-y-6">
        <p className="text-body text-muted">
          A command on the worker makes a local repo with a small starter, one commit and its gates. This page only shows the command and the steps after it: it sends nothing and keeps nothing.
        </p>

        <Section title="1. The application" level={3}>
          <div>
            <p id={`${id}-forge`} className="mb-2 text-body font-medium text-muted">
              Forge of the worker
            </p>
            <ToggleGroup type="single" variant="outline" size="sm" value={forge} onValueChange={(v) => v !== "" && setForge(v as NewRepoForge)} aria-labelledby={`${id}-forge`} aria-describedby={`${id}-forge-hint`}>
              {NEW_REPO_FORGES.map((f) => (
                <ToggleGroupItem key={f} value={f} className="text-body">
                  {FORGE_TITLES[f]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <FieldHint id={`${id}-forge-hint`}>
              FORGE in its agent-docs/workflow.env. The command refuses a project that this forge cannot have.
              {forge === "gitlab" && " Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab."}
            </FieldHint>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="min-w-0">
              {label("alias", "Alias")}
              <Input
                id={`${id}-alias`}
                data-autofocus
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                className="font-mono placeholder:font-sans"
                placeholder="shop"
                spellCheck={false}
                autoCapitalize="none"
                autoComplete="off"
                aria-invalid={aliasProblem !== null ? true : undefined}
                aria-describedby={`${id}-alias-hint`}
              />
              <FieldHint id={`${id}-alias-hint`} error={aliasProblem !== null}>
                {aliasProblem === null ? "The name of the repo in BRT, and of its folder." : `Not possible: ${aliasProblem}.`}
              </FieldHint>
            </div>
            <div className="min-w-0">
              {label("project", "Project on the forge")}
              <Input
                id={`${id}-project`}
                value={project}
                onChange={(e) => setProject(e.target.value)}
                className="font-mono placeholder:font-sans"
                placeholder="example/shop"
                spellCheck={false}
                autoCapitalize="none"
                autoComplete="off"
                aria-invalid={projectProblem !== null ? true : undefined}
                aria-describedby={`${id}-project-hint`}
              />
              <FieldHint id={`${id}-project-hint`} error={projectProblem !== null}>
                {projectProblem === null ? "The project that you make in step 3." : `Not possible: ${projectProblem}.`}
              </FieldHint>
            </div>
            <div className="min-w-0">
              {label("machine", "Machine")}
              <NativeSelect id={`${id}-machine`} wrapperClassName="w-full" value={machine ? machineId : ""} onChange={(e) => setMachineId(e.target.value)} disabled={machines.length === 0} aria-describedby={`${id}-machine-hint`}>
                <NativeSelectOption value="">{machines.length === 0 ? "No machine enrolled" : "Choose a machine"}</NativeSelectOption>
                {machines.map((m) => (
                  <NativeSelectOption key={m.id} value={m.id}>
                    {names.get(m.id)}
                    {m.online ? "" : " · offline"}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <FieldHint id={`${id}-machine-hint`}>The worker where you run the command.</FieldHint>
            </div>
            <div className="min-w-0">
              {label("template", "Starter")}
              <NativeSelect id={`${id}-template`} wrapperClassName="w-full" value={template} onChange={(e) => setTemplate(e.target.value)} aria-describedby={`${id}-template-hint`}>
                <NativeSelectOption value="" disabled>
                  Choose a starter
                </NativeSelectOption>
                {GATE_TEMPLATES.map((t) => (
                  <NativeSelectOption key={t.name} value={t.name}>
                    {t.title}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <FieldHint id={`${id}-template-hint`}>{template === "java-gradle" ? "The worker needs gradle on its PATH." : "One source file, one test, and the gates for them."}</FieldHint>
            </div>
          </div>
          {machine && !doesTicketRuns(machine) && (
            <MarkedLine role="note">
              The runner on {name} takes no ticket runs. The command needs a workspace folder with <Code>agent-docs/workflow.env</Code> (<Code>BRT_WORKSPACE_ROOT</Code>).
            </MarkedLine>
          )}
        </Section>

        {command === null ? (
          <p className="text-body text-muted" data-testid="new-app-waiting">
            The command and the steps appear here when the alias, the project and the starter are filled in and correct.
          </p>
        ) : (
          <Steps repo={repo} forge={forge} command={command} machine={machine} name={name} />
        )}
        <p className="text-body">
          <a href={GUIDE} target="_blank" rel="noreferrer" className="link">
            Guide: start a new application
          </a>
        </p>
      </div>
    </Dialog>
  );
}

function Steps({
  repo,
  forge,
  command,
  machine,
  name,
}: {
  repo: { alias: string; project: string };
  forge: NewRepoForge;
  command: string;
  machine: Machine | undefined;
  name: string;
}) {
  const now = useNow(15_000);
  const { alias } = repo;
  const reported = machine?.repos.includes(alias) === true;
  const compose = machine !== undefined && isCompose([machine]);
  const add = compose ? newRepoComposeAdd(repo, forge) : null;
  const gates = machine && reported ? repoGates(machine, alias).state : "unknown";
  const doctor = machine && reported ? repoDoctor(machine, alias) : undefined;
  return (
    <div className="space-y-6" data-testid="new-app-steps">
      <Section title="2. Make the repo" level={3} description={compose ? `Run this on ${name}, in the folder of compose.yaml.` : `Run this on ${name}, in the checkout of the runner, as the user of the runner.`}>
        <CopyLine text={command} label="Copy the new-repo command" />
        <div aria-live="polite">{gates === "ok" && <Done>{`${name} reports gates for ${alias}.`}</Done>}</div>
      </Section>
      <Section title="3. Make the private project and push" level={3} description="Run this in the new folder, with your own login. The command of step 2 prints it too, with the path of the folder and the host of your forge: use that one when the forge has a host of its own.">
        {compose && (
          <>
            <Sentence className="text-body text-muted">The new folder is inside the worker. Open a shell there first:</Sentence>
            <CopyLine text={COMPOSE_WORKER_SHELL_COMMAND} label="Copy the shell command" />
          </>
        )}
        <CopyLine key={forge} text={newRepoPushCommand(repo, forge) ?? ""} label={`Copy the ${FORGE_TITLES[forge]} command`} />
      </Section>
      <Section title="4. Give the repo to the runner" level={3}>
        {add === null ? (
          <>
            <p className="text-body text-muted">
              Add this line to <Code>REPOS</Code> in <Code>agent-docs/workflow.env</Code> of the workspace folder:
            </p>
            <CopyLine text={newRepoReposLine(repo) ?? ""} label="Copy the REPOS line" />
          </>
        ) : (
          <>
            <p className="text-body text-muted">
              {add.where === "host" ? (
                <>
                  Leave the worker shell with <Code>exit</Code>. Then, in the folder of <Code>compose.yaml</Code>, add the repo to the worker:
                </>
              ) : (
                <>
                  In the same worker shell, add the repo to <Code>REPOS</Code> of <Code>workflow.env</Code>:
                </>
              )}
            </p>
            <CopyLine text={add.command} label="Copy the command that adds the repo" />
          </>
        )}
        <p className="text-body text-muted">{compose ? "Then start the worker again:" : "Then start the runner again. For the user service:"}</p>
        <CopyLine text={compose ? RESTART_COMPOSE_WORKER_COMMAND : RESTART_RUNNER_COMMAND} label="Copy the restart command" />
        <div aria-live="polite">
          {reported && <Done>{`${name} reports the repo ${alias}. If that is another repo, choose another alias: the command refuses an alias that the worker knows.`}</Done>}
        </div>
      </Section>
      <Section title="5. Check the repo and its gates" level={3}>
        <CopyLine text={doctorCommand(alias, compose) ?? ""} label="Copy the doctor command" />
        <div aria-live="polite">
          {doctor && doctor.state !== "unknown" && (
            <DoctorLine found={doctor}>
              Gates check on {name}: {resultText(doctor, now)}
            </DoctorLine>
          )}
        </div>
        <Sentence className="text-body text-muted">Then write the first issue in the project, and start a ticket run for it on this page.</Sentence>
      </Section>
    </div>
  );
}
