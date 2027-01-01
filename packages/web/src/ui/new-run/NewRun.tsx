import { agentRefusal, DEFAULT_AGENT, readsKeys, adviceFor, BUILTIN_PRESETS, SAMPLE_REPO, ChangeType, CHECKS_PREFLIGHT_ID, followUpRefusal, FULL_PRESET, LOW_COST_LIMIT_NOTE, MAX_COST_LIMIT_USD, MAX_INSTRUCTIONS_LENGTH, NEW_RUN_ADVICE, newRunCostLimit, presetText, projectIdOf, projectsHolding, SETTINGS_LIMITS, takesDefaultCostLimit, TICKET_KEY_PATTERN, VERIFY_PRESET, type AdviceAction, type AgentName, type Machine, type Preset, type RunTemplate, type Settings, type TicketLookupRequest } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { agentChoice } from "../../agents/model.ts";
import { otherAgent } from "../../agents/title.ts";
import { createRun, fetchSettings, HttpError, saveSettings, type NewRun } from "../../api.ts";
import { doesTicketRuns, effectiveSlots, machineName, machinesFor, neverConnected, predictPlacement, reposWithMemory, runsHolding, sortMachines, type Placement } from "../../fleet/queue.ts";
import { newRunFacts } from "../../advice/new-run.ts";
import { ticketWords, useRunHistory, type HistoryAsk } from "../../advice/history.ts";
import { useAdvice } from "../../advice/use-advice.ts";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { issueNotPicked, sentence } from "../../format.ts";
import { lastRepo, rememberRepo } from "../../last-repo.ts";
import { rememberTitle } from "../../ticket-title.ts";
import { runSummary, type Target } from "../../auto-delivery/model.ts";
import { checkLabel, gatesInitCommand, gatesNameProblem, gatesProblems, isCompose, missingContent } from "../../fleet/preflight.ts";
import { cannotReadIssue, failedChecks, isUnfit, leftOutChecks, startConcerns, type RunScope } from "../../fleet/concerns.ts";
import { confines } from "../../fleet/sandbox.ts";
import { FLEET_HREF, followUpOf, navigate, runHref, runTabHref, SETTINGS_HREF } from "../../route.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { LeaveGuard } from "../../components/app/leave-guard.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Page, PageBody, PageHeader } from "../../components/app/page.tsx";
import { Suggestion } from "../../components/app/suggestion.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { cn } from "../../lib/utils.ts";
import { Dialog, useReturnFocus, DIALOG_ACTIONS } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { followUpNext, followUpReverted } from "../run/FollowUp.tsx";
import { DoctorNotice } from "../fleet/GatesDoctor.tsx";
import { useGatesSetup } from "../fleet/GatesSetup.tsx";
import { AgentField } from "./AgentField.tsx";
import { NewApplication } from "./NewApplication.tsx";
import { LabelsInput } from "../shared/LabelsInput.tsx";
import { useAuth } from "../shared/useAuth.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";
import { ADD_A_WORKER_DOC, CopyButton, HOW_TO_ADD_REPOS } from "../fleet/Enrol.tsx";
import { MAX_PRIORITY, MIN_PRIORITY } from "../shared/Priority.tsx";
import { PlanOption, planUnavailable } from "./PlanOption.tsx";
import { TaskSourceTabs, typedRefusal, typedTitleProblem, TypedTaskFields, type TaskSource } from "./TypedTask.tsx";
import { lookupKey, TicketLookupLine, type LookupAnswer } from "./TicketLookup.tsx";
import { runTitle } from "../../board/model.ts";
import { cleanText } from "../../auto-delivery/text.ts";
import { IsolatedText, UntrustedText } from "../../components/app/untrusted.tsx";
import { presetChoice, presetExtras, presetHoldText, savedPresets, type PresetChoice } from "../../presets/model.ts";
import { focusFirst, NO_PROJECT, projectChoice } from "../../projects/new-run.ts";
import { ProjectMark } from "../shell/ProjectSwitcher.tsx";
import { useProjectFocus } from "../shell/useProjectFocus.ts";

const fieldLabel = "mb-2 text-body text-muted";
const optional = <span className="font-normal text-muted">(optional)</span>;
const helper = "mt-1.5 block text-body";
const NO_TICKET_MACHINE = "No machine takes ticket runs yet: a worker needs a workspace kit for them (see the guide Ticket runs).";

const KIND_TEXT = {
  ticket: "Work on an issue of the repo's tracker or on a task you type. The pipeline prepares, implements, runs the gates, fixes, reviews, and then asks you for one evaluation.",
  prompt: "Start a Claude Code session with a free prompt. You can follow it live and send follow-up messages. No gates run.",
} as const;

function machineOption(m: Machine, used: number): string {
  const name = machineName(m);
  if (!m.enabled) return `${name} · disabled`;
  if (neverConnected(m)) return `${name} · never connected, waits`;
  if (!m.online) return `${name} · offline, waits`;
  if (m.draining) return `${name} · draining, waits`;
  return `${name} · ${used}/${effectiveSlots(m)} in use`;
}

// The value of a workspace in the target select. A repo name never starts with this control character.
const WORKSPACE_VALUE = "\u0001workspace:";

// Workspace names of the machines whose runner can do workspace runs.
const workspacesOf = (machines: readonly Machine[]): string[] =>
  [...new Set(machines.flatMap((m) => (m.workspace !== undefined && m.capabilities.includes("workspace") ? [m.workspace] : [])))].sort();

function machineNote(m: Machine | undefined): string | null {
  if (!m) return null;
  if (neverConnected(m)) return `${machineName(m)} has never connected. The run will wait until it does.`;
  if (!m.online) return `${machineName(m)} is offline. The run will wait until it connects.`;
  if (m.draining) return `${machineName(m)} is draining. The run will wait until it is resumed.`;
  return null;
}

// The repos a workspace run can pick: the REPOS of the workspace as the runners report them, else (older runners) all
// their repos.
const workspaceRepos = (machines: readonly Machine[], reposOf: (m: Machine) => readonly string[]): string[] =>
  [...new Set(machines.flatMap((m) => m.workspace_repos ?? reposOf(m)))].sort();

type RunKind = "ticket" | "prompt";

const KIND_KEY = "brt.newrun.kind";

function storedKind(): string | null {
  try {
    return localStorage.getItem(KIND_KEY);
  } catch {
    return null;
  }
}

function rememberKind(kind: RunKind) {
  try {
    localStorage.setItem(KIND_KEY, kind);
  } catch {
    // Storage can be blocked; the choice then lasts for this page only.
  }
}

// The fields a person types in, apart from the issue. A template fills them, so only a change to what it put there is
// typed text.
const EMPTY_FIELDS = { prompt: "", instructions: "", model: "", maxCost: null as string | null, priority: "0", labels: [] as readonly string[] };

// The kind the page opens on: the last kind the person used, unless it is Ticket and no machine can take a ticket
// run (a worker without a workspace kit takes prompt runs only); then Prompt.
export function defaultKind(stored: string | null, ticketMachines: boolean): RunKind {
  if (stored === "prompt") return "prompt";
  if (stored === "ticket" && ticketMachines) return "ticket";
  return ticketMachines ? "ticket" : "prompt";
}

const names = (list: readonly Machine[]) => list.map(machineName).join(", ");

// The repo of the last run of this browser, or the only one there is. Never the first of several by its name.
function defaultRepo(repos: readonly string[]): string {
  const last = lastRepo();
  if (last !== null && repos.includes(last)) return last;
  return repos.length === 1 ? (repos[0] ?? "") : "";
}

// What can let unconfined code run, or stop the run, on the enabled machines that may take it. A runner that does not
// report its sandbox counts as not confined, as on the Fleet page.
export function safetyWarnings(machines: readonly Machine[], run: RunScope): string[] {
  const reported = machines.filter((m) => m.enabled && !neverConnected(m));
  const notConfined = reported.filter((m) => m.sandbox !== undefined && !confines(m.sandbox));
  const notReported = reported.filter((m) => m.sandbox === undefined);
  const out: string[] = [];
  if (notConfined.length > 0) out.push(`Not confined on ${names(notConfined)}: nothing confines the code the run executes there.`);
  if (notReported.length > 0) out.push(`Sandbox not reported by ${names(notReported)}: treated as not confined.`);
  for (const m of reported) {
    const failed = failedChecks(m, run);
    if (failed.length > 0) out.push(`Preflight failed on ${machineName(m)}: ${failed.map(checkLabel).join(", ")}. The Fleet page shows why.`);
    if (leftOutChecks(m, run).length > 0) out.push(`No GitHub login on ${machineName(m)}, so it cannot read an issue or open a pull request. Choose Type the task, or run the setup step of the worker again to log in.`);
    const unread = run.kind === "ticket" && !run.verify && run.typed !== true ? (m.preflight?.checks ?? []).filter((c) => c.id === CHECKS_PREFLIGHT_ID && c.repo !== undefined && run.repos.includes(c.repo)) : [];
    if (unread.length > 0) out.push(`${machineName(m)} cannot read the checks of ${unread.map((c) => c.repo).join(", ")}: BRT will not merge a pull request there automatically. The Fleet page says what helps.`);
  }
  return out;
}

export function NewRunPage() {
  const store = useFeedStore();
  const machinesById = useFeed((s) => s.machines);
  const known = useFeed((s) => s.knownRepos);
  const runsById = useFeed((s) => s.runs);
  const runs = useMemo(() => Object.values(runsById), [runsById]);
  const machines = useMemo(() => sortMachines(Object.values(machinesById)), [machinesById]);
  const reposOf = useMemo(() => reposWithMemory(known), [known]);
  const repos = useMemo(() => [...new Set([...machines.flatMap((m) => reposOf(m)), ...Object.values(known).flat()])].sort(), [machines, reposOf, known]);
  const allLabels = useMemo(() => [...new Set(machines.flatMap((m) => m.labels))].sort(), [machines]);

  // Until the person picks a kind, it follows the fleet: Ticket only when a machine can take ticket runs.
  const [followUp] = useState(() => followUpOf(window.location.hash));
  const [chosenKind, setChosenKind] = useState<RunKind | null>(followUp === null ? null : "ticket");
  const ticketMachines = machines.some(doesTicketRuns);
  const kind = chosenKind ?? defaultKind(storedKind(), ticketMachines);
  const followed = runsById[followUp?.run ?? ""];
  const reverted = followUpReverted(followed ?? {});
  // Read-only is a preset of a ticket run and a switch of a prompt run. A change of the kind keeps it.
  const setKind = (next: RunKind) => {
    if (next === "prompt" && kind === "ticket") setVerifyPrompt(verifyOnly);
    if (next === "ticket" && kind === "prompt" && (verifyPrompt || chosenPreset === VERIFY_PRESET.id)) setChosenPreset(verifyPrompt ? VERIFY_PRESET.id : null);
    setChosenKind(next);
    rememberKind(next);
  };
  const [repo, setRepo] = useState(followUp?.repo ?? "");
  const [workspace, setWorkspace] = useState("");
  const [issueRepo, setIssueRepo] = useState("");
  // Repos of the workspace that the person unticked. Empty: the run takes every repo.
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const [prompt, setPrompt] = useState("");
  const [issue, setIssue] = useState(followUp?.issue ?? "");
  // null: the form's default.
  const [chosenSource, setChosenSource] = useState<TaskSource | null>(null);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskText, setTaskText] = useState("");
  const [changeType, setChangeType] = useState<ChangeType | "">("");
  const [instructions, setInstructions] = useState("");
  const [allowUnfetched, setAllowUnfetched] = useState(false);
  // null: the person did not say, so the preset fills the box.
  const [planChoice, setPlanChoice] = useState<boolean | null>(null);
  const [verifyPrompt, setVerifyPrompt] = useState(false);
  // The preset the person picked, or the template carried. null: the default of the project of the run.
  const [chosenPreset, setChosenPreset] = useState<string | null>(null);
  const [verifyGates, setVerifyGates] = useState(false);
  // null: the person did not say, so the preset or the default fills the field. "": the person removed the limit.
  const [costText, setMaxCost] = useState<string | null>(null);
  // The applied template was saved without a limit: it gets no default.
  const [noDefault, setNoDefault] = useState(false);
  const [machineId, setMachineId] = useState("");
  const [labels, setLabels] = useState<string[]>([]);
  // A model belongs to the agent it was written for: another agent neither shows nor gets it.
  const [modelText, setModelText] = useState<{ text: string; agent: AgentName }>({ text: "", agent: DEFAULT_AGENT });
  // null: the person did not choose, so the default of the settings counts.
  const [chosenAgent, setChosenAgent] = useState<AgentName | null>(null);
  const [priority, setPriority] = useState("0");
  const [templateId, setTemplateId] = useState("");
  // The project the person picked, or the template carried. null: the form's default.
  const [chosenProject, setChosenProject] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);
  // The options most runs leave alone are folded away. A template that sets one opens them, and so does a
  // problem in one of them.
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [filled, setFilled] = useState(EMPTY_FIELDS);
  const [labelDraft, setLabelDraft] = useState("");
  // The run exists and the page is about to open it: nothing typed is lost.
  const started = useRef(false);
  // A start was tried: empty required fields now say so next to them.
  const [tried, setTried] = useState(false);
  // Set before the request, so a second activation in the same moment sends nothing.
  const sending = useRef(false);
  const [lookup, setLookup] = useState<LookupAnswer | null>(null);
  const [askUnread, setAskUnread] = useState(false);
  const settings = useFeed((s) => s.settings);
  const ready = useFeed((s) => s.ready);
  const templates = settings?.templates ?? [];

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    setSavedName(null);
    const t = templates.find((x) => x.id === id);
    if (!t) return;
    setKind(t.kind === "ticket" ? "ticket" : "prompt");
    setWorkspace(t.kind === "ticket" ? (t.workspace ?? "") : "");
    const templateRepos = t.workspace === undefined ? [] : workspaceRepos(machines.filter((m) => m.workspace === t.workspace), reposOf);
    setLeftOut(t.picked_repos === undefined ? [] : templateRepos.filter((r) => !t.picked_repos?.includes(r)));
    if (t.kind === "ticket" && t.workspace !== undefined) setIssueRepo(t.repo);
    else setRepo(t.repo);
    // A template that says nothing leaves the box to its preset, whatever it held before.
    setPlanChoice(t.plan ?? null);
    setLabels(t.labels);
    setModelText({ text: t.model ?? "", agent: t.agent ?? DEFAULT_AGENT });
    setChosenAgent(t.agent ?? null);
    if (t.kind === "ticket" && t.agent !== undefined && issue.trim() === "" && agentRefusal(t.agent, { kind: "ticket" }) !== null) setChosenSource("typed");
    const templateCost = t.limits.max_cost_usd !== undefined ? String(t.limits.max_cost_usd) : t.cost_limit === "none" ? "" : null;
    setMaxCost(templateCost);
    setNoDefault(templateCost === null && t.cost_limit !== "default");
    setPriority(String(t.priority));
    setPrompt(t.prompt ?? "");
    setChangeType(t.change_type ?? "");
    setInstructions(t.kind === "ticket" ? (t.instructions ?? "") : "");
    setChosenProject(t.project ?? null);
    // A template without a preset does not turn a read-only choice of the person into a run that changes code.
    const ownVerify = kind === "prompt" ? verifyPrompt : chosenPreset === VERIFY_PRESET.id && templates.find((x) => x.id === templateId)?.preset !== VERIFY_PRESET.id;
    if (t.kind === "ticket") setChosenPreset(t.preset ?? (ownVerify ? VERIFY_PRESET.id : null));
    setFilled({
      prompt: t.prompt ?? "",
      instructions: t.kind === "ticket" ? (t.instructions ?? "") : "",
      model: t.model ?? "",
      maxCost: templateCost,
      priority: String(t.priority),
      labels: t.labels,
    });
    if (t.labels.length > 0 || t.model || templateCost !== null || t.priority !== 0 || t.change_type) setOptionsOpen(true);
  };

  const workspaces = useMemo(() => workspacesOf(machines), [machines]);
  // A workspace of a template that no machine reports now is still the target; the placement says it waits.
  const wsTarget = kind === "ticket" && workspace !== "" ? workspace : undefined;
  const wsMachines = wsTarget === undefined ? [] : machines.filter((m) => m.workspace === wsTarget);
  const wsRepos = workspaceRepos(wsMachines, reposOf);
  const issueKey = TICKET_KEY_PATTERN.test(issue.trim().toUpperCase()) ? issue.trim().toUpperCase() : undefined;
  const pickedRepos = wsRepos.filter((r) => !leftOut.includes(r));
  // Sent only when the person left a repo out, so a run on every repo has the same request as before.
  const picked = wsTarget !== undefined && pickedRepos.length < wsRepos.length ? pickedRepos : undefined;
  const chosenIssueRepo = issueRepo !== "" && (wsRepos.includes(issueRepo) || wsRepos.length === 0) ? issueRepo : (wsRepos[0] ?? "");
  const repoMissing = wsTarget === undefined && repo !== "" && !repos.includes(repo);
  const { projects, focus, project: focused } = useProjectFocus();
  const focusRepos = focusFirst(repos, focused?.repos);
  const focusWorkspaces = focusFirst(workspaces, focused?.workspaces);
  // A repo that was preselected stays, also when another one is reported later.
  const offered = focusRepos.first.length > 0 ? focusRepos.first : repos;
  const [kept, setKept] = useState("");
  const preselected = offered.includes(kept) ? kept : defaultRepo(offered);
  if (preselected !== kept) setKept(preselected);
  // The run is a follow-up run as long as the form still names the repo and the ticket of the delivered run. The server
  // checks it again, also for a run this page has not loaded.
  const followable = followUp !== null && followUp.run !== null && (followed === undefined || followUpRefusal(followed) === null) ? followUp : null;
  const chosenRepo = wsTarget !== undefined ? (issueKey !== undefined ? wsTarget : chosenIssueRepo) : repo !== "" ? repo : preselected;
  // A machine that never connected has no repos yet; it is offered so a run can be pinned to it.
  const machinesForRepo =
    wsTarget !== undefined ? wsMachines : machines.filter((m) => reposOf(m).includes(chosenRepo) || (neverConnected(m) && reposOf(m).length === 0));
  const chosenMachine = machinesForRepo.some((m) => m.id === machineId) ? machineId : "";
  const pinnedNote = machineNote(machines.find((m) => m.id === chosenMachine));
  const priorityNumber = /^-?\d+$/.test(priority.trim()) ? Number(priority.trim()) : NaN;
  const priorityValid = Number.isInteger(priorityNumber) && priorityNumber >= MIN_PRIORITY && priorityNumber <= MAX_PRIORITY;
  // The workers the ticket can go to: the picked one, else every one of the target.
  const trackerMachines = machinesForRepo.filter((m) => (chosenMachine === "" || m.id === chosenMachine) && m.capabilities.includes("ticket"));
  // A machine that has not connected since the server started can be a worker that reads issue numbers.
  const unknownMachine = chosenMachine === "" && machines.some((m) => m.enabled && neverConnected(m) && reposOf(m).length === 0);
  const keysOnly = trackerMachines.length > 0 && !unknownMachine && trackerMachines.every(readsKeys);
  const ticketName = keysOnly ? "ticket key" : "issue number or key";
  const noTyped = typedRefusal({ workspace: wsTarget !== undefined, followUp: followable !== null, machines: machinesForRepo });
  // The sample repo has no tracker. Text that is there already stays in view when the repo changes.
  const typedFirst = chosenRepo === SAMPLE_REPO || taskTitle !== "" || taskText !== "" || (trackerMachines.length > 0 && trackerMachines.every((m) => cannotReadIssue(m, chosenRepo)));
  const source: TaskSource = noTyped !== null ? "issue" : (chosenSource ?? (issue.trim() === "" && typedFirst ? "typed" : "issue"));
  const isTyped = kind === "ticket" && source === "typed";
  const followUpTarget = followable !== null && kind === "ticket" && wsTarget === undefined && chosenRepo === followable.repo && issue.trim().toUpperCase() === followable.issue.toUpperCase();
  const projectTarget = { repo: chosenRepo, workspace: wsTarget, picked_repos: picked };
  const targetKey = JSON.stringify([chosenRepo, wsTarget ?? null, picked ?? null]);
  // Once the form asked for the project of a target, the select stays until the target changes.
  const [askedFor, setAskedFor] = useState("");
  // The project of the run that is followed up comes before the focus, as long as it holds the target.
  const linkedProject = projectsHolding(projectTarget, projects).find((p) => p.id === followUp?.project)?.id;
  const projectAsk = projectChoice(projects, projectTarget, linkedProject ?? focus, chosenProject, askedFor === targetKey);
  if (projectAsk.ask && askedFor !== targetKey) setAskedFor(targetKey);
  const projectById = (id: string | null) => projects.find((p) => p.id === id);
  const runProject = projectById(projectAsk.value);
  const staleProject = projectAsk.stale === null ? null : (projectById(projectAsk.stale) ?? null);
  const presets = savedPresets(settings);
  const presetPick = presetChoice(presets, runProject, chosenPreset, followUpTarget);
  const preset = presetPick.preset;
  const presetWrong = kind === "ticket" && presetPick.stale;
  const verifyOnly = kind === "ticket" ? preset.id === VERIFY_PRESET.id : verifyPrompt;
  const followUpId = followUpTarget && !verifyOnly ? (followable.run ?? undefined) : undefined;
  const noPlan = planUnavailable({ verifyOnly });
  const presetPlan = kind === "ticket" && preset.plan === true;
  const planBox = planChoice ?? presetPlan;
  const planFirst = planBox && kind === "ticket" && noPlan === null;
  const agents = agentChoice({ machines, preferred: settings?.default_agent, chosen: chosenAgent, run: { kind, typed: isTyped, mode: verifyOnly ? "verify" : undefined } });
  const { agent } = agents;
  const otherTitle = otherAgent({ agent });
  const agentWrong = agents.refused !== null;
  const model = modelText.agent === agent ? modelText.text : "";
  const placementRequest = { ...(planFirst ? { plan: true } : {}), repo: chosenRepo, labels, machineId: chosenMachine || undefined, kind, ticketKey: kind === "ticket" && !isTyped && (issueKey !== undefined || (keysOnly && issue.trim() === "")), typed: isTyped, agent, workspace: wsTarget, pickedRepos: picked, verify: verifyOnly, followUp: followUpId !== undefined, priority: priorityValid ? priorityNumber : 0 };
  const canTake = machinesFor(placementRequest, machinesForRepo, reposOf);
  // With no machine that can take the run now, the warning still names every machine with the repo.
  const gatesMachines = chosenMachine ? machinesForRepo.filter((m) => m.id === chosenMachine) : canTake.length > 0 ? canTake : machinesForRepo;
  // What the preset gives a run whose form leaves these fields empty.
  const presetCost = kind === "ticket" ? preset.max_cost_usd : undefined;
  const presetModel = kind === "ticket" && otherTitle === null ? preset.model : undefined;
  const fullRequest = { ...placementRequest, project: projectIdOf({ repo: chosenRepo, workspace: wsTarget, project: projectAsk.send }, projects) };
  const fleet = { repos: reposOf, runs, repoLimits: settings?.repo_limits ?? {}, projects };
  const placement = chosenRepo && !repoMissing ? predictPlacement(fullRequest, machines, fleet) : null;
  const runScope: RunScope = { repos: wsTarget === undefined ? [chosenRepo] : (picked ?? wsRepos), kind, verify: verifyOnly, typed: isTyped };
  const gatesRepos = wsTarget === undefined ? (chosenRepo === "" ? [] : [chosenRepo]) : (picked ?? wsRepos);
  const usesGates = kind === "ticket" && (!verifyOnly || (verifyGates && wsTarget === undefined));
  const safety = chosenRepo && !repoMissing ? safetyWarnings(gatesMachines, runScope) : [];
  const concerns = placement?.kind === "start" ? startConcerns(placement.machine, runScope) : [];

  const now = useNow(60_000);
  const adviceReady = settings !== undefined && chosenRepo !== "" && !repoMissing && !presetWrong;
  // A key is a ticket of its own; a number belongs to the repo of the issue.
  const issueText = issue.trim();
  const issueTicket: HistoryAsk["ticket"] = isTyped ? null : issueKey !== undefined ? { name: issueKey } : /^[1-9]\d{0,14}$/.test(issueText) ? { name: issueText, repo: wsTarget === undefined ? chosenRepo : chosenIssueRepo } : null;
  // A follow-up run needs instructions, and the form says so itself.
  const openTicket = kind === "ticket" && !verifyOnly && followUpId === undefined && preset.implement_instructions === undefined && instructions.trim() === "" ? issueTicket : null;
  const takesDefault = takesDefaultCostLimit({ kind, workspace: wsTarget });
  const defaultCost = !takesDefault || !settings ? undefined : (newRunCostLimit(settings) ?? undefined);
  const filledCost = presetCost ?? (noDefault ? undefined : defaultCost);
  // Without the settings the default is not known yet, and a start now would go out with no limit.
  const costPending = !settings && !ready && takesDefault && costText === null && !noDefault;
  // What the field holds. What a person wrote wins over the preset, and the preset over the default.
  const maxCost = costText ?? (filledCost === undefined ? "" : String(filledCost));
  const costSource: CostSource = costText !== null ? "own" : presetCost !== undefined ? "preset" : filledCost !== undefined ? "default" : "none";
  const costLimit = maxCost.trim() === "" ? NaN : Number(maxCost.trim());
  const limitKnown = Number.isFinite(costLimit) && costLimit > 0;
  const review = kind !== "ticket" || preset.review;
  const history = useRunHistory({ settings: settings?.advice, target: adviceReady && !verifyOnly ? { kind, repo: chosenRepo, workspace: wsTarget } : null, ticket: adviceReady ? openTicket : null, costs: limitKnown ? { review, follow_up: followUpId !== undefined } : null }, runs, now);
  const { advice, accept, dismiss, dismissing, error: dismissError } = useAdvice(
    settings && adviceReady
      ? adviceFor(
          NEW_RUN_ADVICE,
          newRunFacts(
            {
              request: fullRequest,
              placement,
              has_cost_limit: maxCost.trim() !== "",
              review,
              cost_limit: limitKnown ? costLimit : null,
              uses_gates: usesGates,
              ticket_without_instructions: openTicket === null ? null : ticketWords(openTicket),
              ...history,
              avoid: (m) => isUnfit(m, { ...runScope, repos: gatesRepos, usesGates }),
            },
            machines,
            runs,
            fleet,
            now,
          ),
          settings.advice,
        )
      : [],
  );
  // Fills one field and shows it; the person still starts the run.
  const applyAdvice = (action: AdviceAction) => {
    if (action.kind === "open_run") return;
    if (action.kind !== "focus_instructions") setOptionsOpen(true);
    if (action.kind === "pin_machine") setMachineId(action.machine_id);
    else if (action.kind === "set_cost_limit") {
      setMaxCost(String(action.usd));
      setFilled((before) => ({ ...before, maxCost: String(action.usd) }));
    }
    const field = action.kind === "pin_machine" ? "new-run-machine" : action.kind === "focus_instructions" ? "new-run-instructions" : "new-run-max-cost";
    requestAnimationFrame(() => document.getElementById(field)?.focus());
  };

  const mutation = useMutation({
    // The title of the ticket that is sent: the field can hold another number before the answer comes.
    mutationFn: ({ body }: { body: NewRun; title: string | undefined }) => createRun(body),
    onSuccess: (run, { title }) => {
      if (title !== undefined) rememberTitle(run.id, title);
      if (run.workspace === undefined) rememberRepo(run.repo);
      store.upsertRun(run);
      started.current = true;
      navigate(runHref(run.id));
    },
    onSettled: () => {
      sending.current = false;
    },
  });

  const noRepos = repos.length === 0;
  const targetChosen = chosenRepo !== "" || wsTarget !== undefined;
  // The first field that is empty gets the focus, once, as soon as there is something to choose from.
  const opened = useRef(false);
  const [focusBefore] = useState(() => document.activeElement);
  useEffect(() => {
    if (opened.current || noRepos) return;
    opened.current = true;
    // The machines can arrive late: then a person may be in another field.
    const now = document.activeElement;
    if (!targetChosen && followable === null && (now === focusBefore || now === document.body)) document.getElementById("new-run-repo")?.focus();
  });
  const issueNumber = /^\d+$/.test(issue.trim()) ? Number(issue.trim()) : NaN;
  const issueValid = (!keysOnly && Number.isSafeInteger(issueNumber) && issueNumber > 0) || issueKey !== undefined;
  const costNumber = maxCost.trim() === "" ? undefined : Number(maxCost.trim());
  const costValid = costNumber === undefined || (Number.isFinite(costNumber) && costNumber > 0 && costNumber <= MAX_COST_LIMIT_USD);
  const instructionsValid = instructions.trim().length <= MAX_INSTRUCTIONS_LENGTH;
  const instructionsMissing = followUpId !== undefined && instructions.trim() === "";
  const subjectValid = isTyped ? typedTitleProblem(taskTitle) === null : issueValid;
  const taskGiven = kind === "ticket" ? subjectValid && instructionsValid && !instructionsMissing : prompt.trim() !== "";
  const nonePicked = picked !== undefined && picked.length === 0;
  const projectWrong = projectAsk.stale !== null;
  const canSubmit = !noRepos && !nonePicked && chosenRepo !== "" && !repoMissing && !projectWrong && !presetWrong && !agentWrong && !costPending && taskGiven && costValid && priorityValid && placement?.kind !== "refused" && !mutation.isPending;
  // Why the start button is off, said next to it.
  const blocked =
    noRepos
      ? "No repository to run in."
      : chosenRepo === ""
        ? "Choose a repository."
      : repoMissing
        ? "Pick a repository that a machine reports."
        : nonePicked
          ? "Pick at least one repo."
          : projectWrong
            ? "Pick the project of this run."
          : isTyped && taskTitle.trim() === ""
            ? "Write the title of the task to start."
          : kind === "ticket" && !isTyped && issue.trim() === ""
            ? `Write the ${ticketName} to start.`
            : kind === "prompt" && prompt.trim() === ""
              ? "Write a prompt to start."
              : instructionsMissing && issueValid
                ? "Write what the follow-up run must do."
              : presetWrong
                ? "Pick the preset of this run."
              : agentWrong
                ? "Pick the agent of this run."
              : !taskGiven || !costValid || !priorityValid
                ? "Fix the fields marked in red to start."
                : costPending
                  ? "Waiting for the settings of the server."
                : placement?.kind === "refused"
                  ? "The server would refuse this run."
                  : null;

  const templateProblem =
    kind === "prompt" && prompt.trim().length > SETTINGS_LIMITS.prompt
      ? `A template keeps a prompt of at most ${SETTINGS_LIMITS.prompt} characters; this one has ${prompt.trim().length}.`
      : kind === "ticket" && instructions.trim().length > SETTINGS_LIMITS.instructions
        ? `A template keeps instructions of at most ${SETTINGS_LIMITS.instructions} characters; these have ${instructions.trim().length}.`
        : model.trim().length > SETTINGS_LIMITS.model
          ? `A template keeps a model name of at most ${SETTINGS_LIMITS.model} characters.`
          : null;

  // What the folded options hold when they differ from the defaults, so a closed fold hides nothing that matters.
  const pinned = machines.find((m) => m.id === chosenMachine);
  const optionsSet = [
    pinned && `machine ${machineName(pinned)}`,
    model.trim() && `model ${model.trim()}`,
    labels.length > 0 && `labels ${labels.join(", ")}`,
    kind === "ticket" && changeType && `type ${changeType}`,
    costSource === "own" && maxCost.trim() && `max $${maxCost.trim()}`,
    priority.trim() !== "0" && `priority ${priority.trim()}`,
    kind === "ticket" && allowUnfetched && "local copy allowed",
    kind === "prompt" && verifyPrompt && "verify only",
  ].filter((x): x is string => typeof x === "string" && x !== "");
  const optionsProblems = [
    pinnedNote,
    !costValid && "Max cost: fix the value.",
    !priorityValid && "Priority: fix the value.",
  ].filter((x): x is string => typeof x === "string");
  // A problem that appears in the options opens them once; the person can close them again.
  const problemKey = optionsProblems.join("|");
  const [openedFor, setOpenedFor] = useState("");
  if (problemKey !== openedFor) {
    setOpenedFor(problemKey);
    if (problemKey !== "" && !optionsOpen) setOptionsOpen(true);
  }

  const typed =
    taskTitle !== "" ||
    taskText !== "" ||
    (issue.trim() !== "" && issue !== followUp?.issue) ||
    prompt !== filled.prompt ||
    instructions !== filled.instructions ||
    modelText.text !== filled.model ||
    maxCost !== (filled.maxCost ?? (filledCost === undefined ? "" : String(filledCost))) ||
    priority !== filled.priority ||
    labelDraft.trim() !== "" ||
    JSON.stringify(labels) !== JSON.stringify(filled.labels);

  // What the title lookup under the issue field asks for: the target of the run that would be created.
  const lookupTarget = wsTarget === undefined ? { repo: chosenRepo } : issueKey !== undefined ? { workspace: wsTarget } : { workspace: wsTarget, repo: chosenIssueRepo };
  const lookupRequest: TicketLookupRequest | null =
    kind !== "ticket" || isTyped || !issueValid || (wsTarget === undefined ? chosenRepo === "" : issueKey === undefined && chosenIssueRepo === "")
      ? null
      : { ...lookupTarget, ...(issueKey !== undefined ? { ticket_key: issueKey } : { ticket_number: issueNumber }) };

  const answered = lookupRequest !== null && lookup?.key === lookupKey(lookupRequest) ? lookup.result : null;
  const unread = answered?.status === "not_found" || (answered?.status === "failed" && answered.machine_id !== undefined) ? answered.message : null;

  const asTemplate = (name: string): RunTemplate => ({
    id: `tpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    kind,
    repo: wsTarget !== undefined ? (chosenIssueRepo || wsTarget) : chosenRepo,
    ...(wsTarget !== undefined ? { workspace: wsTarget } : {}),
    ...(picked !== undefined && picked.length > 0 ? { picked_repos: picked } : {}),
    labels,
    limits: costSource !== "own" || costNumber === undefined || !costValid ? {} : { max_cost_usd: costNumber },
    ...(costText?.trim() === "" ? { cost_limit: "none" as const } : costSource === "default" ? { cost_limit: "default" as const } : {}),
    priority: priorityValid ? priorityNumber : 0,
    ...(model.trim() ? { model: model.trim() } : {}),
    // A model says nothing without its agent, and without one the template would follow the default.
    ...(!agentWrong && (chosenAgent !== null || (otherTitle !== null && model.trim() !== "")) ? { agent } : {}),
    ...(kind === "prompt" && prompt.trim() ? { prompt: prompt.trim() } : {}),
    ...(kind === "ticket" && changeType ? { change_type: changeType } : {}),
    ...(kind === "ticket" && instructions.trim() ? { instructions: instructions.trim() } : {}),
    ...(projectAsk.send !== undefined ? { project: projectAsk.send } : {}),
    ...(kind === "ticket" && chosenPreset !== null && !presetWrong ? { preset: chosenPreset } : {}),
    ...(kind === "ticket" && planChoice !== null && noPlan === null ? { plan: planChoice } : {}),
  });

  // The first field that keeps the run from starting, in the order of the form.
  const firstWrongField = (): string | null => {
    if (repoMissing) return "new-run-repo";
    if (nonePicked) return "picked-repos-first";
    if (projectWrong) return "new-run-project";
    if (agentWrong) return "new-run-agent";
    if (isTyped && !subjectValid) return "new-run-task-title";
    if (kind === "ticket" && !subjectValid) return "new-run-issue";
    if (kind === "ticket" && (!instructionsValid || instructionsMissing)) return "new-run-instructions";
    if (presetWrong) return "new-run-preset";
    if (kind === "prompt" && prompt.trim() === "") return "new-run-prompt";
    if (!costValid) return "new-run-max-cost";
    if (!priorityValid) return "new-run-priority";
    return null;
  };

  const submit = (e?: FormEvent, startUnread = false) => {
    e?.preventDefault();
    if (!canSubmit) {
      setTried(true);
      const wrong = firstWrongField();
      if (wrong === "new-run-max-cost" || wrong === "new-run-priority") setOptionsOpen(true);
      // The options open in this render; focus the field once they show.
      if (wrong !== null) requestAnimationFrame(() => document.getElementById(wrong)?.focus());
      return;
    }
    if (sending.current) return;
    if (unread !== null && !startUnread) {
      setAskUnread(true);
      return;
    }
    // The server applies the limit of the preset itself.
    const limits = costNumber === undefined || costSource === "preset" ? {} : { max_cost_usd: costNumber };
    const noLimit = costText?.trim() === "" ? { no_cost_limit: true as const } : {};
    const body: NewRun =
      kind === "ticket"
        ? {
            kind: "ticket",
            ...(wsTarget === undefined ? { repo: chosenRepo } : issueKey !== undefined ? { workspace: wsTarget } : { workspace: wsTarget, repo: chosenIssueRepo }),
            ...(picked !== undefined ? { picked_repos: picked } : {}),
            ...(isTyped ? { task: { title: taskTitle.trim(), text: taskText.trim() } } : issueKey !== undefined ? { ticket_key: issueKey } : { ticket_number: issueNumber }),
            labels,
            limits,
            ...noLimit,
            ...(changeType ? { change_type: changeType } : {}),
            ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
            ...(followUpId !== undefined ? { follow_up_of: followUpId } : {}),
            // false only against a preset that asks for a plan.
            ...(planFirst ? { plan: true } : presetPlan ? { plan: false } : {}),
            ...(allowUnfetched ? { allow_unfetched_base: true as const } : {}),
            ...(verifyOnly ? { mode: "verify" as const } : preset.id !== FULL_PRESET.id ? { preset: preset.id } : {}),
            ...(verifyOnly && verifyGates && wsTarget === undefined ? { verify_gates: true as const } : {}),
          }
        : { kind: "prompt", repo: chosenRepo, prompt: prompt.trim(), labels, limits, ...noLimit, ...(verifyOnly ? { mode: "verify" as const } : {}) };
    if (priorityNumber !== 0) body.priority = priorityNumber;
    if (chosenMachine) body.machine_id = chosenMachine;
    if (model.trim()) body.model = model.trim();
    // The server's default can have changed since the page read it, so the run gets the agent that the form showed.
    if (agents.shown || body.model !== undefined) body.agent = agent;
    if (projectAsk.send !== undefined) body.project = projectAsk.send;
    sending.current = true;
    mutation.mutate({ body, title: kind === "ticket" && !isTyped && answered?.status === "found" ? answered.title : undefined });
  };

  // A browser does not submit by Enter while the start button is disabled, so the form says here which field is wrong.
  const enterWhileBlocked = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key !== "Enter" || e.defaultPrevented || e.nativeEvent.isComposing || canSubmit) return;
    const field = e.target;
    // React also sends the keys of a dialog opened from the form here.
    if (!(field instanceof HTMLInputElement) || !e.currentTarget.contains(field) || ["checkbox", "radio", "button", "submit"].includes(field.type)) return;
    e.preventDefault();
    submit();
  };

  const issueEmptyShown = tried && kind === "ticket" && issue.trim() === "";
  const issueWrong = (issue.trim() !== "" && !issueValid) || issueEmptyShown;
  const promptEmptyShown = tried && kind === "prompt" && prompt.trim() === "";
  const where = wsTarget !== undefined ? `workspace ${wsTarget}` : chosenRepo;
    const saveOff = noRepos || !settings || templateProblem !== null;

  return (
    <Page>
      <PageHeader
        title="New run"
        actions={
          <div className="flex items-center gap-2">
            <Label htmlFor="new-run-template" className="text-body font-normal text-muted">
              Template
            </Label>
            <NativeSelect
              id="new-run-template"
              aria-label="Template"
              className="w-56"
              value={templateId}
              onChange={(e) => applyTemplate(e.target.value)}
              disabled={templates.length === 0}
            >
              <NativeSelectOption value="">{templates.length === 0 ? "no template saved" : "none"}</NativeSelectOption>
              {templates.map((t) => (
                <NativeSelectOption key={t.id} value={t.id}>
                  {t.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        }
      />
      <PageBody>
        {noRepos && (
          <Notice tone="warning">
            {machines.some((m) => m.online) ? (
              <>
                <Sentence className="font-medium text-fg">The machines that are online have no repository.</Sentence>
                <p className="text-muted" data-testid="online-no-repos">
                  {HOW_TO_ADD_REPOS}{" "}
                  <a href={ADD_A_WORKER_DOC} target="_blank" rel="noreferrer" className="link">
                    How to add repos
                  </a>
                </p>
              </>
            ) : (
              <>
                <Sentence className="font-medium text-fg">No machine has reported a repository yet.</Sentence>
                <p className="text-muted">
                  A machine reports its repos when its runner connects.{" "}
                  <a href={FLEET_HREF} className="link">
                    Open the fleet
                  </a>{" "}
                  to enrol one or check why it is offline.
                </p>
              </>
            )}
          </Notice>
        )}

        {followable !== null && (
          <div className="mb-8 space-y-1 border-y border-line py-3 text-body" data-testid="follow-up-note">
            {followUpId !== undefined ? (
              <>
                <p className="font-medium text-fg">
                  Follow-up of{" "}
                  <a href={runHref(followUpId)} className="link [overflow-wrap:anywhere]">
                    {followed === undefined ? "the delivered run" : <IsolatedText value={runTitle(followed)} />}
                  </a>
                </p>
                <Sentence className="text-muted">Write under Instructions what the run must do. BRT copies no comment, review or check result into the form.</Sentence>
                <p className="text-muted">{followUpNext(followed ?? {})}</p>
                {reverted !== null && <MarkedLine>{reverted}</MarkedLine>}
              </>
            ) : (
              <Sentence className="text-muted">This is no longer a follow-up run: it has another repository, issue or kind, or it is verify-only. It will not be linked to the delivered run and does not take its branch.</Sentence>
            )}
          </div>
        )}

        <form onSubmit={submit} onKeyDown={enterWhileBlocked} noValidate className="relative grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-10">
          <div className="min-w-0 space-y-8">
            <Step n={1} title="Kind of run">
              <ToggleGroup
                type="single"
                aria-label="Kind of run"
                value={kind}
                onValueChange={(value) => {
                  if (value === "ticket" || value === "prompt") setKind(value);
                }}
                variant="outline"
              >
                {(
                  [
                    { id: "ticket", label: "Ticket" },
                    { id: "prompt", label: "Prompt" },
                  ] as const
                ).map((k) => (
                  <ToggleGroupItem
                    key={k.id}
                    value={k.id}
                    {...(k.id === "ticket" && !ticketMachines ? { "aria-describedby": "ticket-kind-note" } : {})}
                    className="px-3.5"
                  >
                    {k.label}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              <p className="mt-2 text-body text-muted">{KIND_TEXT[kind]}</p>
              {!ticketMachines && (
                <p id="ticket-kind-note" className="mt-1 text-body text-muted">
                  {NO_TICKET_MACHINE}
                </p>
              )}
            </Step>

            <Step n={2} title={kind === "ticket" && workspaces.length > 0 ? "Repository or workspace" : "Repository"}>
              <NativeSelect
                id="new-run-repo"
                aria-label="Repository"
                wrapperClassName="w-full"
                className="font-mono"
                value={wsTarget !== undefined ? `${WORKSPACE_VALUE}${wsTarget}` : chosenRepo}
                onChange={(e) => {
                  if (e.target.value.startsWith(WORKSPACE_VALUE)) {
                    setWorkspace(e.target.value.slice(WORKSPACE_VALUE.length));
                    return;
                  }
                  setWorkspace("");
                  setRepo(e.target.value);
                }}
                disabled={noRepos}
                aria-invalid={repoMissing}
                required
              >
                {repos.length === 0 && <NativeSelectOption value="">No repository available</NativeSelectOption>}
                {repos.length > 0 && chosenRepo === "" && <NativeSelectOption value="">Choose a repository</NativeSelectOption>}
                {repoMissing && (
                  <NativeSelectOption value={repo}>
                    {repo} (not reported by any machine)
                  </NativeSelectOption>
                )}
                {focused !== null && (focusRepos.first.length > 0 || (kind === "ticket" && focusWorkspaces.first.length > 0)) ? (
                  <>
                    <NativeSelectOptGroup label={`In ${cleanText(focused.name)}`}>
                      {focusRepos.first.map((r) => (
                        <NativeSelectOption key={r} value={r}>
                          {r}
                        </NativeSelectOption>
                      ))}
                      {kind === "ticket" &&
                        focusWorkspaces.first.map((w) => (
                          <NativeSelectOption key={w} value={`${WORKSPACE_VALUE}${w}`}>
                            workspace {w}
                          </NativeSelectOption>
                        ))}
                    </NativeSelectOptGroup>
                    {focusRepos.rest.length > 0 && (
                      <NativeSelectOptGroup label="Other repositories">
                        {focusRepos.rest.map((r) => (
                          <NativeSelectOption key={r} value={r}>
                            {r}
                          </NativeSelectOption>
                        ))}
                      </NativeSelectOptGroup>
                    )}
                    {kind === "ticket" && (focusWorkspaces.rest.length > 0 || (wsTarget !== undefined && !workspaces.includes(wsTarget))) && (
                      <NativeSelectOptGroup label="Other workspaces">
                        {[...new Set([...focusWorkspaces.rest, ...(wsTarget !== undefined && !workspaces.includes(wsTarget) ? [wsTarget] : [])])].map((w) => (
                          <NativeSelectOption key={w} value={`${WORKSPACE_VALUE}${w}`}>
                            workspace {w}
                          </NativeSelectOption>
                        ))}
                      </NativeSelectOptGroup>
                    )}
                  </>
                ) : kind === "ticket" && (workspaces.length > 0 || wsTarget !== undefined) ? (
                  <>
                    <NativeSelectOptGroup label="Repositories">
                      {repos.map((r) => (
                        <NativeSelectOption key={r} value={r}>
                          {r}
                        </NativeSelectOption>
                      ))}
                    </NativeSelectOptGroup>
                    <NativeSelectOptGroup label="Whole workspace">
                      {[...new Set([...workspaces, ...(wsTarget !== undefined ? [wsTarget] : [])])].map((w) => (
                        <NativeSelectOption key={w} value={`${WORKSPACE_VALUE}${w}`}>
                          workspace {w}
                        </NativeSelectOption>
                      ))}
                    </NativeSelectOptGroup>
                  </>
                ) : (
                  repos.map((r) => (
                    <NativeSelectOption key={r} value={r}>
                      {r}
                    </NativeSelectOption>
                  ))
                )}
              </NativeSelect>
              <NewApplication />
              {projectAsk.ask && (
                <div className="mt-4" data-testid="project-choice">
                  <Label htmlFor="new-run-project" className={fieldLabel}>
                    Project
                  </Label>
                  <NativeSelect
                    id="new-run-project"
                    aria-label="Project"
                    wrapperClassName="w-full"
                    value={projectAsk.value ?? projectAsk.stale ?? NO_PROJECT}
                    onChange={(e) => setChosenProject(e.target.value)}
                    disabled={noRepos}
                    aria-invalid={projectWrong}
                    aria-describedby="project-hint"
                  >
                    {projectAsk.stale !== null && (
                      <NativeSelectOption value={projectAsk.stale}>
                        {staleProject !== null ? `${cleanText(staleProject.name)} (does not hold ${where})` : "a deleted project"}
                      </NativeSelectOption>
                    )}
                    {projectAsk.holders.map((p) => (
                      <NativeSelectOption key={p.id} value={p.id}>
                        {cleanText(p.name)}
                      </NativeSelectOption>
                    ))}
                    {projectAsk.offersNone && <NativeSelectOption value={NO_PROJECT}>No project (Other)</NativeSelectOption>}
                  </NativeSelect>
                  <FieldHint id="project-hint" error={projectWrong} className={projectWrong ? "break-words" : "break-words text-muted"}>
                    {projectWrong ? (
                      <>
                        {staleProject !== null ? (
                          <>
                            <UntrustedText value={staleProject.name} max={60} /> does not hold <span className="font-mono">{where}</span>.
                          </>
                        ) : (
                          "The chosen project was deleted."
                        )}{" "}
                        Pick the project of this run.
                      </>
                    ) : projectAsk.offersNone && projectAsk.holders.length > 0 ? (
                      <>
                        <span className="font-mono">{where}</span> is in no project, but a picked repo is. Pick a project, or leave the run in Other.
                      </>
                    ) : projectAsk.holders.length > 1 ? (
                      <>
                        <span className="font-mono">{where}</span> is in {projectAsk.holders.length} projects. The run belongs to the one you pick.
                      </>
                    ) : projectAsk.holders.length === 1 ? (
                      "The run belongs to this project."
                    ) : (
                      <>
                        No project holds <span className="font-mono">{where}</span>: the run is in Other.
                      </>
                    )}
                  </FieldHint>
                </div>
              )}
              {wsTarget !== undefined && (
                <span className={cn(helper, "break-words text-muted")} data-testid="workspace-note">
                  {picked === undefined
                    ? `The run may change every repo of the workspace${wsRepos.length > 0 ? ` (${wsRepos.join(", ")})` : ""}.`
                    : `The run clones and may change only the picked repos${picked.length > 0 ? ` (${picked.join(", ")})` : ""}.`}{" "}
                  You approve all changes at once, and each changed repo gets its own pull or merge request.
                </span>
              )}
              {repoMissing && (
                <MarkedLine className="mt-1.5" data-testid="repo-missing">
                  No machine reports {repo}. Pick another repository, or start the run when a machine reports it.
                </MarkedLine>
              )}

              {kind === "ticket" && wsTarget !== undefined && issueKey === undefined && !keysOnly && (
                <div className="mt-4">
                  <Label htmlFor="new-run-issue-repo" className={fieldLabel}>
                    Repo with the issue
                  </Label>
                  <NativeSelect
                    id="new-run-issue-repo"
                    aria-label="Repo with the issue"
                    wrapperClassName="w-full"
                    className="font-mono"
                    value={chosenIssueRepo}
                    onChange={(e) => setIssueRepo(e.target.value)}
                    disabled={noRepos}
                    aria-describedby="issue-repo-hint"
                  >
                    {chosenIssueRepo !== "" && !wsRepos.includes(chosenIssueRepo) && <NativeSelectOption value={chosenIssueRepo}>{chosenIssueRepo} (not reported by any machine)</NativeSelectOption>}
                    {wsRepos.map((r) => (
                      <NativeSelectOption key={r} value={r}>
                        {r}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldHint id="issue-repo-hint" className="text-muted">
                    The repo whose tracker has the issue number. Only this repo&apos;s pull request closes the issue.
                  </FieldHint>
                </div>
              )}
              {kind === "ticket" && wsTarget !== undefined && wsRepos.length > 0 && (
                <fieldset className="mt-4 block" data-testid="picked-repos">
                  <legend className="mb-2 flex w-full items-center justify-between text-body font-medium text-muted">
                    <span>Repos of the run</span>
                    {leftOut.length > 0 && (
                      <Button type="button" variant="link" className="h-auto p-0 text-body font-normal" onClick={() => setLeftOut([])}>
                        Take all repos
                      </Button>
                    )}
                  </legend>
                  <div className="flex flex-wrap gap-x-5 gap-y-2">
                    {wsRepos.map((r, i) => (
                      <Label key={r} className="min-w-0 font-mono text-body font-normal break-all text-fg">
                        <Checkbox
                          {...(i === 0 ? { id: "picked-repos-first" } : {})}
                          checked={!leftOut.includes(r)}
                          onCheckedChange={(checked) => setLeftOut(checked === true ? leftOut.filter((x) => x !== r) : [...leftOut, r])}
                          disabled={noRepos}
                          aria-invalid={nonePicked || undefined}
                        />
                        {r}
                      </Label>
                    ))}
                  </div>
                  <span className={cn(helper, nonePicked ? "text-failed" : "text-muted")}>
                    {nonePicked ? "Pick at least one repo." : "Only the ticked repos are cloned, checked and delivered. All repos are ticked by default."}
                  </span>
                  {issueKey === undefined && Number.isSafeInteger(issueNumber) && issueNumber > 0 && leftOut.includes(chosenIssueRepo) && (
                    <MarkedLine className="mt-1.5" data-testid="issue-not-picked">
                      {issueNotPicked(chosenIssueRepo, issueNumber)}
                    </MarkedLine>
                  )}
                </fieldset>
              )}
              {agents.shown && (
                <AgentField
                  choice={agents}
                  chosen={chosenAgent}
                  onChange={setChosenAgent}
                  onTypeTask={
                    kind === "ticket" && !isTyped && noTyped === null
                      ? () => {
                          setChosenSource("typed");
                          // The button goes away with its reason.
                          requestAnimationFrame(() => document.getElementById("new-run-agent")?.focus());
                        }
                      : undefined
                  }
                  disabled={noRepos}
                />
              )}
            </Step>

            {kind === "ticket" ? (
              <Step n={3} title="Task">
                <TaskSourceTabs
                  value={source}
                  refusal={noTyped}
                  issueLabel={keysOnly ? "Ticket key" : "Issue number"}
                  onChange={setChosenSource}
                  typed={<TypedTaskFields repo={chosenRepo} title={taskTitle} text={taskText} tried={tried} disabled={noRepos} onTitle={setTaskTitle} onText={setTaskText} />}
                  issue={
                    <>
                    <Label htmlFor="new-run-issue" className={fieldLabel}>
                      {keysOnly ? "Ticket key" : "Issue number or key"}
                    </Label>
                    <Input
                      id="new-run-issue"
                      className="max-w-64 font-mono"
                      value={issue}
                      onChange={(e) => setIssue(e.target.value)}
                      aria-label={keysOnly ? "Ticket key" : "Issue number or key"}
                      placeholder={keysOnly ? "PROJ-123" : "12 or PROJ-123"}
                      disabled={noRepos}
                      aria-invalid={issueWrong}
                      aria-describedby="issue-hint"
                      required
                      autoFocus={followable === null && targetChosen}
                    />
                    <span id="issue-hint" className={cn(helper, issueWrong ? "text-failed" : "text-muted")}>
                      {issue.trim() !== "" && !issueValid
                        ? keysOnly
                          ? `Write the key of the ticket, such as PROJ-123. ${chosenMachine === "" ? "The workers of this target read" : "The picked machine reads"} no issue numbers.`
                          : "Write a whole number above 0, or a key such as PROJ-123."
                        : issueEmptyShown
                          ? `Write the ${ticketName}.`
                          : keysOnly
                            ? "The key of the ticket in Jira, such as PROJ-123."
                            : wsTarget !== undefined
                              ? "The issue number in the tracker of the repo with the issue, or a key such as PROJ-123 when the tracker uses keys."
                              : "The issue number in the tracker of this repo, or a key such as PROJ-123 when the tracker uses keys."}
                    </span>
                    <TicketLookupLine
                      request={lookupRequest}
                      onResult={(answer) => {
                        setLookup(answer);
                        if (answer === null) setAskUnread(false);
                      }}
                    />
                    </>
                  }
                />

                <div className="mt-5">
                  <Label htmlFor="new-run-instructions" className={fieldLabel}>
                    Instructions {followUpId === undefined && optional}
                  </Label>
                  <Textarea
                    id="new-run-instructions"
                    className="min-h-24 resize-y"
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    aria-label="Instructions"
                    placeholder={followUpId === undefined ? "Extra guidance for the agent, for example what to keep or which approach to take…" : "What the run must do, for example what a reviewer asked for or which check to fix…"}
                    disabled={noRepos}
                    required={followUpId !== undefined}
                    autoFocus={followable !== null}
                    aria-invalid={!instructionsValid || (tried && instructionsMissing)}
                    aria-describedby="instructions-hint"
                  />
                  <span id="instructions-hint" className={cn(helper, instructionsValid ? "text-muted" : "text-failed")}>
                    {instructionsValid
                      ? "Given to the implement session with the issue, and to the reviewer as context. Not copied into the PR or MR."
                      : `Too long: ${instructions.trim().length} of at most ${MAX_INSTRUCTIONS_LENGTH} characters.`}
                  </span>
                </div>
                <PresetField
                  pick={presetPick}
                  otherAgent={otherTitle}
                  project={runProject?.name}
                  saved={presets}
                  chosen={chosenPreset}
                  onChange={setChosenPreset}
                  disabled={noRepos}
                  gates={wsTarget === undefined ? { checked: verifyGates, onChange: setVerifyGates } : null}
                />
                <PlanOption checked={planBox} onChange={setPlanChoice} fromPreset={presetPlan && planChoice === null} presetAsks={presetPlan} ticket={answered?.status === "found" ? answered : undefined} unavailable={noPlan} machines={machinesForRepo} workspace={wsTarget !== undefined} disabled={noRepos} />
              </Step>
            ) : (
              <Step n={3} title="Prompt" headingId="new-run-prompt-heading">
                <Textarea
                  id="new-run-prompt"
                  aria-labelledby="new-run-prompt-heading"
                  className="min-h-40 resize-y"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit();
                  }}
                  placeholder="Describe the task for the agent…"
                  disabled={noRepos}
                  aria-invalid={promptEmptyShown}
                  {...(promptEmptyShown ? { "aria-describedby": "prompt-hint" } : {})}
                  required
                />
                {promptEmptyShown && (
                  <span id="prompt-hint" className={cn(helper, "text-failed")}>
                    Write a prompt.
                  </span>
                )}
              </Step>
            )}

            <Disclosure
              label="Options"
              open={optionsOpen}
              onOpenChange={setOptionsOpen}
              testId="more-options"
              className="border-t border-line pt-5"
              summary={<OptionsSummary otherAgent={otherTitle} set={optionsSet} problems={optionsProblems} noCostLimit={!costPending && maxCost.trim() === ""} defaultCost={costSource === "default" ? maxCost : undefined} />}
            >
              <div className="space-y-5">
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="min-w-0">
                    <Label htmlFor="new-run-machine" className={fieldLabel}>
                      Machine {optional}
                    </Label>
                    <NativeSelect id="new-run-machine" wrapperClassName="w-full" value={chosenMachine} onChange={(e) => setMachineId(e.target.value)} disabled={noRepos}>
                      <NativeSelectOption value="">Any machine</NativeSelectOption>
                      {machinesForRepo.map((m) => (
                        <NativeSelectOption key={m.id} value={m.id} disabled={!m.enabled}>
                          {machineOption(m, runsHolding(m, runs).length)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {pinnedNote && (
                      <p className="text-body text-fg [overflow-wrap:anywhere] mt-1.5" data-testid="machine-note">
                        {pinnedNote}
                      </p>
                    )}
                  </div>
                  <div className="min-w-0">
                    <Label htmlFor="new-run-model" className={fieldLabel}>
                      Model {optional}
                    </Label>
                    <Input id="new-run-model" className="font-mono" value={model} onChange={(e) => setModelText({ text: e.target.value, agent })} placeholder={otherTitle !== null ? `default of ${otherTitle}` : presetModel === undefined ? "runner default" : `${presetModel} (preset)`} disabled={noRepos} spellCheck={false} {...(otherTitle === null ? {} : { "aria-describedby": "model-hint" })} />
                    {otherTitle !== null && <FieldHint id="model-hint">The name of a model of {otherTitle}. Empty: its own default.</FieldHint>}
                  </div>
                </div>
                <LabelsInput
                  label="Machine labels (optional)"
                  labels={labels}
                  onChange={setLabels}
                  disabled={noRepos}
                  suggestions={allLabels}
                  onDraftChange={setLabelDraft}
                  hint="The run goes only to a machine that has every label."
                />
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {kind === "ticket" && (
                    <div className="min-w-0">
                      <Label htmlFor="new-run-change-type" className={fieldLabel}>
                        Change type
                      </Label>
                      <NativeSelect
                        id="new-run-change-type"
                        aria-label="Change type"
                        wrapperClassName="w-full"
                        value={changeType}
                        onChange={(e) => setChangeType(e.target.value as ChangeType | "")}
                        disabled={noRepos}
                        aria-describedby="change-type-hint"
                      >
                        <NativeSelectOption value="">auto (from the issue)</NativeSelectOption>
                        {ChangeType.options.map((t) => (
                          <NativeSelectOption key={t} value={t}>
                            {t}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <FieldHint id="change-type-hint" className="text-muted">
                        Sets the branch prefix and the commit type.
                      </FieldHint>
                    </div>
                  )}
                  <MaxCostField
                    value={maxCost}
                    source={costSource}
                    onChange={setMaxCost}
                    onRestore={() => {
                      setMaxCost(null);
                      setNoDefault(false);
                    }}
                    valid={costValid}
                    disabled={noRepos}
                    restore={presetCost ?? defaultCost}
                    otherAgent={otherTitle}
                    noDefault={takesDefault ? null : kind === "prompt" ? "a prompt run" : "a run on a whole workspace"}
                  />
                  <PriorityField value={priority} onChange={setPriority} valid={priorityValid} disabled={noRepos} />
                </div>
                {kind === "ticket" && (
                  <Label className="items-start gap-2.5 text-body font-normal text-fg">
                    <Checkbox className="mt-0.5" checked={allowUnfetched} onCheckedChange={(checked) => setAllowUnfetched(checked === true)} disabled={noRepos} />
                    <span className="leading-snug">
                      <span className="font-medium">Use the local copy if origin cannot be fetched</span>
                      <span className="mt-1 block text-body text-muted">
                        Without this, the run stops in prepare when the default branch cannot be fetched. With it, the run starts from the machine&apos;s local copy, which may be far behind origin.
                      </span>
                    </span>
                  </Label>
                )}
                {kind === "prompt" && <fieldset data-testid="run-mode">
                  <Label className="items-start gap-2.5 text-body font-normal text-fg">
                    <Checkbox className="mt-0.5" checked={verifyPrompt} onCheckedChange={(checked) => setVerifyPrompt(checked === true)} disabled={noRepos} aria-describedby="verify-only-hint" />
                    <span className="leading-snug">
                      <span className="font-medium">Verify only</span>
                      <span id="verify-only-hint" className="mt-1 block text-body text-muted">
                        The session is read-only: it can read and search the repo, but not change a file.
                      </span>
                    </span>
                  </Label>
                </fieldset>}
              </div>
            </Disclosure>
          </div>

          <aside aria-label="Start the run" className="min-w-0 space-y-4 border-line max-lg:border-t max-lg:pt-6 lg:sticky lg:top-24 lg:border-l lg:pl-8">
            <div className="min-w-0">
              <h2 id="new-run-summary" tabIndex={-1} className="text-title font-semibold">
                Summary
              </h2>
              <p className="mt-1 text-body break-words text-muted">
                {kind === "ticket" ? "Ticket run" : "Prompt run"}
                {where && (
                  <>
                    {" "}
                    on <span className="font-mono text-fg">{where}</span>
                  </>
                )}
                {kind === "ticket" && issueValid && <span className="font-mono text-fg">{` · ${issueKey ?? `#${issueNumber}`}`}</span>}
                {verifyOnly && " · verify only"}
              </p>
              <dl className="mt-3 grid grid-cols-[6.5rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-body" data-testid="run-facts">
                <dt className="text-body text-muted">Cost limit</dt>
                <dd className={cn("min-w-0 break-words", costValid || maxCost.trim() === "" ? "text-fg" : "text-failed")}>
                  {costPending ? "Not known yet" : maxCost.trim() === "" ? "No cost limit" : !costValid ? "not valid, see Options" : costSource === "preset" ? `$${maxCost}, from the preset` : costSource === "default" ? `$${maxCost}, the default` : `$${maxCost.trim()}`}
                  {maxCost.trim() === "" && !takesDefault && <span className="block text-muted">No default: this run cannot raise a limit.</span>}
                </dd>
                {kind === "ticket" && !presetWrong && !verifyOnly && preset.id !== FULL_PRESET.id && (
                  <>
                    <dt className="text-body text-muted">Preset</dt>
                    <dd className="min-w-0 text-fg" data-testid="run-preset">
                      <UntrustedText value={preset.name} max={60} />
                    </dd>
                  </>
                )}
                {planFirst && (
                  <>
                    <dt className="text-body text-muted">Plan</dt>
                    <dd className="min-w-0 text-fg">You approve it first</dd>
                  </>
                )}
                {projects.length > 0 && !projectWrong && chosenRepo !== "" && (
                  <>
                    <dt className="text-body text-muted">Project</dt>
                    <dd className="flex min-w-0 items-start gap-1.5 text-fg" data-testid="run-project">
                      {runProject !== undefined ? (
                        <>
                          <ProjectMark project={runProject} className="mt-1.5" />
                          <UntrustedText value={runProject.name} max={60} />
                        </>
                      ) : (
                        <span className="text-muted">Other (in no project)</span>
                      )}
                    </dd>
                  </>
                )}
                {pinned && (
                  <>
                    <dt className="text-body text-muted">Machine</dt>
                    <dd className="min-w-0 break-words text-fg">
                      {machineName(pinned)}
                      {pinnedNote && <span className="block text-body">{pinnedNote}</span>}
                    </dd>
                  </>
                )}
                {otherTitle !== null && !agentWrong && (
                  <>
                    <dt className="text-body text-muted">Agent</dt>
                    <dd className="min-w-0 text-fg" data-testid="run-agent">
                      {otherTitle}
                    </dd>
                  </>
                )}
                {(model.trim() || presetModel) && (
                  <>
                    <dt className="text-body text-muted">Model</dt>
                    <dd className="min-w-0 font-mono break-all text-fg">{model.trim() || presetModel}</dd>
                  </>
                )}
              </dl>
            </div>

            {kind === "ticket" && chosenRepo !== "" && <AutoDeliveryLine levels={wsTarget !== undefined ? [{ scope: "workspace", name: wsTarget }, ...pickedRepos.map((name) => ({ scope: "repo" as const, name }))] : chosenRepo ? [{ scope: "repo", name: chosenRepo }] : []} project={projectAsk.send} verify={verifyOnly} preset={preset} plan={planFirst} />}

            {placement && placement.kind !== "wait" && <PlacementLine placement={placement} concerns={concerns} />}

            {machines.length > 0 && !machines.some((m) => m.online) && <MarkedLine data-testid="all-offline">No machine is online. A run waits in the queue until one connects.</MarkedLine>}

            {usesGates && gatesRepos.length > 0 && !repoMissing && (
              <div className="min-w-0">
                <GatesNotice machines={gatesMachines} repos={gatesRepos} />
                <DoctorNotice machines={gatesMachines} repos={gatesRepos} />
              </div>
            )}

            {safety.length > 0 && (
              <ul className="space-y-1.5" data-testid="safety-warnings" aria-label="Warnings about the machines">
                {safety.map((w) => (
                  <li key={w} className="flex items-start gap-2 text-body break-words text-fg">
                    <Mark kind="need" className="mt-[3px]" />
                    <span className="min-w-0">{w}</span>
                  </li>
                ))}
              </ul>
            )}

            {mutation.error && <Notice>{mutation.error.message}</Notice>}

            <div className="space-y-2">
              <Button type="submit" className="w-full" disabled={!canSubmit} {...(blocked && !mutation.isPending ? { "aria-describedby": "start-blocked" } : {})}>
                {mutation.isPending && <SpinnerIcon size={15} />}
                Start run
              </Button>
              {blocked && !mutation.isPending ? (
                <p id="start-blocked" className="text-body text-muted" data-testid="start-blocked">
                  {blocked}
                </p>
              ) : (
                <p className="text-body text-muted">
                  {kind === "prompt" && (
                    <>
                      <kbd className="rounded-sm border border-line px-1 font-mono">Ctrl</kbd> +{" "}
                    </>
                  )}
                  <kbd className="rounded-sm border border-line px-1 font-mono">Enter</kbd> to start
                </p>
              )}
              {placement?.kind === "wait" && <PlacementLine placement={placement} concerns={concerns} />}
            </div>

            <div className="space-y-1.5 border-t border-line pt-4">
              <Button type="button" variant="outline" size="sm" onClick={() => setNaming(true)} disabled={saveOff} {...(saveOff ? { "aria-describedby": "template-off" } : {})}>
                Save as template
              </Button>
              {templateProblem && settings ? (
                <MarkedLine id="template-off" data-testid="template-problem">
                  {templateProblem}
                </MarkedLine>
              ) : !settings ? (
                <p id="template-off" className="text-body text-muted">
                  The settings are not loaded yet.
                </p>
              ) : noRepos ? (
                <p id="template-off" className="text-body text-muted">
                  No repository to save.
                </p>
              ) : (
                <p className="text-body text-muted">
                  Keeps every field except the {isTyped ? "task" : keysOnly ? "ticket key" : "issue number"}.
                </p>
              )}
              {savedName && (
                <p className="flex flex-wrap items-center gap-x-1.5 text-body text-ink" role="status">
                  Saved as the template “{savedName}”.
                  <a href={SETTINGS_HREF} className="link">
                    Rename or delete templates in Settings
                  </a>
                </p>
              )}
            </div>

            {advice && (
              <Suggestion
                key={`${advice.rule} ${advice.subject}`}
                className="border-t border-line pt-4"
                advice={advice}
                dismissing={dismissing}
                error={dismissError?.message}
                href={advice.action.kind === "open_run" ? runTabHref(advice.action.run_id, advice.action.tab) : undefined}
                onUse={() => {
                  accept(advice);
                  applyAdvice(advice.action);
                }}
                onDismiss={() => dismiss(advice, () => document.getElementById("new-run-summary")?.focus())}
              />
            )}
          </aside>
        </form>
      </PageBody>
      <LeaveGuard when={typed} page="new" released={started} title="Drop the text you typed?" stayLabel="Stay on New run" leaveLabel="Drop the text">
        <p>This form has text that no run has yet. It is lost when you leave this page.</p>
      </LeaveGuard>
      {naming && settings && (
        <TemplateDialog
          omitted={isTyped ? "task" : keysOnly ? "ticket key" : "issue number"}
          onClose={() => setNaming(false)}
          onSave={async (name) => {
            const t = asTemplate(name);
            const withTemplate = (s: Settings) => saveSettings({ ...s, templates: [...s.templates, t] });
            let saved: Settings;
            try {
              saved = await withTemplate(settings);
            } catch (err) {
              if (!(err instanceof HttpError && err.status === 409)) throw err;
              // Another save came first: add the template to the settings as they are now.
              try {
                saved = await withTemplate(await fetchSettings());
              } catch (again) {
                if (again instanceof HttpError && again.status === 409) throw new Error("Another save of the settings came at the same time. Try again.", { cause: again });
                throw again;
              }
            }
            store.setSettings(saved);
            // What the template holds now is not lost on leaving.
            setFilled((before) => ({
              prompt: kind === "prompt" ? prompt : before.prompt,
              instructions: kind === "ticket" ? instructions : before.instructions,
              model: modelText.text,
              maxCost: costValid ? costText : before.maxCost,
              priority: priorityValid ? priority : before.priority,
              labels,
            }));
            setTemplateId(t.id);
            setSavedName(name);
            setNaming(false);
          }}
        />
      )}
      {askUnread && unread !== null && (
        <UnreadTicketDialog
          message={unread}
          action={"Start run anyway"}
          onClose={() => setAskUnread(false)}
          onConfirm={() => {
            setAskUnread(false);
            submit(undefined, true);
          }}
        />
      )}
    </Page>
  );
}

// One line from the automatic delivery levels of the target; absent while nothing is on anywhere.
function AutoDeliveryLine({ levels, project, verify, preset, plan }: { levels: readonly Target[]; project: string | undefined; verify: boolean; preset: Preset; plan: boolean }) {
  const settings = useFeed((s) => s.settings?.auto_delivery);
  const projects = useFeed((s) => s.settings?.projects);
  const mode = useFeed((s) => s.autoDeliveryMode);
  const { required } = useAuth();
  const text = runSummary(settings, required, verify ? [] : levels, mode, projects, project);
  if (text === null && !plan) return null;
  const hold = presetHoldText(preset);
  return (
    <p className="text-body break-words text-muted" data-testid="auto-delivery-line">
      {plan ? "The run waits for you two times: for the plan, and for the change. It is not delivered automatically." : verify ? "A verify-only run delivers nothing. A person approves this run." : hold !== null ? `The preset ${cleanText(preset.name)} ${hold}. A person approves this run.` : text}
    </p>
  );
}

// The one control of how much checking a ticket run gets, "Verify only" too.
function PresetField({
  pick,
  otherAgent,
  project,
  saved,
  chosen,
  onChange,
  disabled,
  gates,
}: {
  pick: PresetChoice;
  // The title of the agent when it is not Claude: the models of a preset are for Claude.
  otherAgent: string | null;
  project: string | undefined;
  saved: readonly Preset[];
  chosen: string | null;
  onChange: (id: string | null) => void;
  disabled: boolean;
  // null for a workspace run, which takes no baseline.
  gates: { checked: boolean; onChange: (on: boolean) => void } | null;
}) {
  const { preset, fallback, stale, lostDefault, notReadOnly } = pick;
  const extras = presetExtras(otherAgent === null ? preset : { ...preset, model: undefined, review_model: undefined });
  const modelLeftOut = otherAgent !== null && (preset.model !== undefined || preset.review_model !== undefined);
  const hold = presetHoldText(preset);
  const ofProject = project !== undefined && fallback.id !== FULL_PRESET.id;
  return (
    <div className="mt-5" data-testid="preset-field">
      <Label htmlFor="new-run-preset" className={fieldLabel}>
        Preset
      </Label>
      <NativeSelect id="new-run-preset" wrapperClassName="w-full" value={chosen ?? ""} onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)} disabled={disabled} aria-invalid={stale} aria-describedby="preset-hint">
        <NativeSelectOption value="">{ofProject ? `Default of ${cleanText(project)}: ${cleanText(fallback.name)}` : `Default: ${fallback.name}`}</NativeSelectOption>
        {stale && chosen !== null && <NativeSelectOption value={chosen}>a deleted preset</NativeSelectOption>}
        <NativeSelectOptGroup label="Built in">
          {BUILTIN_PRESETS.map((p) => (
            <NativeSelectOption key={p.id} value={p.id}>
              {p.name}
            </NativeSelectOption>
          ))}
        </NativeSelectOptGroup>
        {saved.length > 0 && (
          <NativeSelectOptGroup label="Saved, shared with everybody">
            {saved.map((p) => (
              <NativeSelectOption key={p.id} value={p.id}>
                {cleanText(p.name)}
              </NativeSelectOption>
            ))}
          </NativeSelectOptGroup>
        )}
      </NativeSelect>
      <FieldHint id="preset-hint" error={stale} className={stale ? "" : "break-words text-muted"}>
        {stale ? (
          "The chosen preset was deleted. Pick the preset of this run."
        ) : preset.id === VERIFY_PRESET.id ? (
          "The session is read-only and answers with a report: no fix round, no review, no delivery. You read the report and close the run."
        ) : (
          <>
            {presetText(preset)}
            {extras.length > 0 && ` With ${cleanText(extras.join(", "))}.`}
            {modelLeftOut && ` Its model is for Claude, so ${otherAgent} does not use it.`}
            {hold !== null && preset.review && ` It ${hold}: a person must approve.`}
          </>
        )}
      </FieldHint>
      {lostDefault && chosen === null && <Sentence className="mt-1.5 text-body text-fg">The default preset of the project cannot be found, so “Full” is used.</Sentence>}
      {notReadOnly && chosen === null && <Sentence className="mt-1.5 text-body text-muted">The default preset of the project is “Verify only”. A follow-up run changes code, so “Full” is used.</Sentence>}
      {preset.id === VERIFY_PRESET.id && !stale && gates !== null && (
        <Label className="mt-3 items-start gap-2.5 text-body font-normal text-fg">
          <Checkbox className="mt-0.5" checked={gates.checked} onCheckedChange={(checked) => gates.onChange(checked === true)} disabled={disabled} />
          <span className="leading-snug">
            <span className="font-medium">Run the gates on the base</span>
            <span className="mt-1 block text-body text-muted">Runs the gates of gates.json once on the base branch, to see whether it builds and passes. Off by default: it takes longer.</span>
          </span>
        </Label>
      )}
    </div>
  );
}

function Step({ n, title, headingId, children }: { n: number; title: string; headingId?: string; children: ReactNode }) {
  const ownId = useId();
  const id = headingId ?? ownId;
  return (
    <section className="min-w-0 border-line not-first:border-t not-first:pt-6">
      <div className="mb-3 flex items-baseline gap-2">
        <span aria-hidden="true" className="min-w-4 text-title text-muted tabular-nums">
          {n}
        </span>
        <h2 id={id} className="text-title font-semibold">
          {title}
        </h2>
      </div>
      {children}
    </section>
  );
}

function OptionsSummary({ set, otherAgent, problems, noCostLimit, defaultCost }: { set: readonly string[]; otherAgent: string | null; problems: readonly string[]; noCostLimit: boolean; defaultCost: string | undefined }) {
  return (
    <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 break-words" data-testid="options-summary">
      {problems.length > 0 && <Mark kind="need" className="self-center" />}
      {problems.map((p) => (
        <span key={p} className="text-fg">
          {p}
        </span>
      ))}
      {set.length > 0 ? <span className="text-fg">{set.join(" · ")}</span> : <span>Any machine, {otherAgent === null ? "the runner's model" : `the default model of ${otherAgent}`}, priority 0.</span>}
      {defaultCost !== undefined && <span>Cost limit ${defaultCost}.</span>}
      {noCostLimit && <span className="text-fg">No cost limit.</span>}
    </p>
  );
}

// Whether the gates.json of the machines that may take the run gives each repo gates. A runner that does not report
// it is unknown, never "no gates".
function GatesNotice({ machines, repos }: { machines: readonly Machine[]; repos: readonly string[] }) {
  const setup = useGatesSetup(() => document.getElementById("new-run-repo"));
  const lines = repos.flatMap((r) => {
    const reported = machines.filter((m) => m.repos.includes(r));
    const found = gatesProblems(reported, r);
    const on = (list: readonly Machine[]) => (list.length === reported.length ? "" : ` on ${names(list)}`);
    const out: { repo: string; tone: "warn" | "unknown"; text: string; none?: readonly Machine[] }[] = [];
    const problem = gatesNameProblem(r);
    const noGates = `No gates defined for ${r}${on(found.none)}: runs will not be verified.`;
    if (found.none.length > 0) out.push({ repo: r, tone: "warn", ...(problem === null ? { text: noGates, none: found.none } : { text: `${noGates} ${problem}` }) });
    if (found.invalid.length > 0) out.push({ repo: r, tone: "warn", text: `agent-docs/gates.json is refused for ${r}${on(found.invalid)}: a run stops in prepare. The Fleet page shows why.` });
    for (const text of missingContent(reported, r)) out.push({ repo: r, tone: "warn", text: `${r}: ${text}.` });
    return out;
  });
  // Not a problem but not fine either: one line for all such repos, so a big workspace does not bury the warnings.
  const unknown = repos.filter((r) => gatesProblems(machines.filter((m) => m.repos.includes(r)), r).unknown);
  if (unknown.length > 0) {
    lines.push({
      repo: unknown.join(","),
      tone: "unknown",
      text:
        unknown.length === 1
          ? `Whether ${unknown[0]} has gates is unknown: the runner did not report it.`
          : `Whether ${unknown.length} repos have gates is unknown: the runner did not report it (${unknown.join(", ")}).`,
    });
  }
  return (
    <>
      {lines.length > 0 && (
        <div className="mt-2 space-y-2" data-testid="gates-notice">
          {lines.map((line) => (
            <div key={`${line.repo}-${line.text}`} className="min-w-0" data-gates={line.tone === "warn" ? "problem" : "unknown"}>
              {line.tone === "warn" ? (
                <MarkedLine data-testid="gates-line">
                  {line.text}
                  {line.none && " On the worker, run this: it looks for the checks of the repo, tries them and asks what to keep:"}
                </MarkedLine>
              ) : (
                <p className="text-body break-words text-muted" data-testid="gates-line">
                  {line.text}
                </p>
              )}
              {line.none && (
                <>
                  <CommandLine command={gatesInitCommand(line.repo, isCompose(line.none)) ?? ""} label={`Copy the gates-init command for ${line.repo}`} />
                  <div className="mt-2 ml-5 flex flex-wrap items-center gap-2 text-body text-muted">
                    Or write the gates here and copy the text:
                    {setup.button(line.repo, line.none)}
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {setup.dialog}
    </>
  );
}

// A command on one line: it scrolls sideways instead of breaking, so it can be copied as it is.
function CommandLine({ command, label }: { command: string; label: string }) {
  return (
    <div className="mt-1.5 ml-5 flex min-w-0 items-center gap-2 rounded-md border border-line bg-canvas py-1 pr-1 pl-3">
      <code tabIndex={0} aria-label={command} className="min-w-0 flex-1 overflow-x-auto py-1 font-mono text-body whitespace-pre text-fg" data-testid="gates-command">
        {command}
      </code>
      <CopyButton text={command} label={label} />
    </div>
  );
}

function TemplateDialog({ omitted, onClose, onSave }: { omitted: string; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const saving = useRef(false);
  const empty = name.trim() === "";
  return (
    <Dialog title="Save as template" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          if (empty || saving.current) return;
          saving.current = true;
          setBusy(true);
          setError(null);
          onSave(name.trim())
            .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
            .finally(() => {
              saving.current = false;
              setBusy(false);
            });
        }}
      >
        <div>
          <Label htmlFor="template-name" className={fieldLabel}>
            Name
          </Label>
          <Input
            id="template-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            placeholder="Name of the template"
            aria-invalid={tried && empty}
            aria-describedby="template-name-hint"
            data-autofocus
          />
          <FieldHint id="template-name-hint" error={tried && empty} className={tried && empty ? "" : "text-muted"}>
            {tried && empty ? "A template needs a name." : `The template keeps every field except the ${omitted}.`}
          </FieldHint>
        </div>
        {error && <Notice>{error}</Notice>}
        <div className={DIALOG_ACTIONS}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy && <SpinnerIcon size={14} />}
            Save template
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function UnreadTicketDialog({ message, action, onClose, onConfirm }: { message: string; action: string; onClose: () => void; onConfirm: () => void }) {
  const returnFocus = useReturnFocus();
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent aria-modal="true" onCloseAutoFocus={returnFocus} className="gap-0 rounded-lg border-line-strong bg-pop p-0 shadow-pop sm:max-w-md" data-testid="unread-ticket">
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-title leading-snug">Start without a readable ticket?</AlertDialogTitle>
        </AlertDialogHeader>
        <div className="px-5 py-4">
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-body text-muted">
              <p className="text-fg">
                <UntrustedText value={message} max={300} />
              </p>
              <p>A ticket run reads its ticket first. If the machine still cannot read it then, the run fails.</p>
            </div>
          </AlertDialogDescription>
          <AlertDialogFooter className="static mt-5 mb-0 py-0">
            <AlertDialogCancel variant="ghost">Go back</AlertDialogCancel>
            <Button type="button" onClick={onConfirm}>
              {action}
            </Button>
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function PriorityField({ value, onChange, valid, disabled }: { value: string; onChange: (v: string) => void; valid: boolean; disabled: boolean }) {
  return (
    <div className="min-w-0">
      <Label htmlFor="new-run-priority" className={fieldLabel}>
        Priority
      </Label>
      <Input
        id="new-run-priority"
        className="font-mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode="numeric"
        aria-label="Priority"
        disabled={disabled}
        aria-invalid={!valid}
        aria-describedby="priority-hint"
      />
      <span id="priority-hint" className={cn(helper, valid ? "text-muted" : "text-failed")}>
        {valid ? "Higher runs first in the queue. Default 0." : `Write a whole number from ${MIN_PRIORITY} to ${MAX_PRIORITY}.`}
      </span>
    </div>
  );
}

// Where the text of the cost field comes from. "own": a person or a template wrote or removed it.
type CostSource = "own" | "preset" | "default" | "none";

// `restore`: what the field fills in by itself. `noDefault`: the sort of run that gets no default limit.
function MaxCostField({ value, source, onChange, onRestore, valid, disabled, restore, noDefault, otherAgent }: { value: string; source: CostSource; onChange: (v: string) => void; onRestore: () => void; valid: boolean; disabled: boolean; restore: number | undefined; noDefault: string | null; otherAgent: string | null }) {
  const empty = value.trim() === "";
  const atLimit =
    otherAgent !== null
      ? `The limit is checked after each turn of ${otherAgent}, so a turn can go above it. Then the run stops and asks you.`
      : noDefault === null
      ? "At the limit the run stops and asks you; its last model call can go above it."
      : `At the limit the run stops; ${noDefault} cannot raise its limit and go on. Its last model call can go above it.`;
  return (
    <div className="min-w-0">
      <Label htmlFor="new-run-max-cost" className={fieldLabel}>
        Max cost in USD {optional}
      </Label>
      <span className="relative block">
        <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 font-mono text-body text-muted">
          $
        </span>
        <Input
          id="new-run-max-cost"
          className="pl-7 font-mono"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          inputMode="decimal"
          aria-label="Max cost in USD"
          disabled={disabled}
          aria-invalid={!valid}
          aria-describedby="cost-hint"
        />
      </span>
      <span id="cost-hint" className={cn(helper, !valid ? "text-failed" : empty ? "text-fg" : "text-muted")}>
        {!valid
          ? `Write a number above 0 and at most ${MAX_COST_LIMIT_USD}, for example 5 or 2.50.`
          : empty
            ? `No limit: the run is not stopped by its cost. Summed over all sessions, from the estimate.${noDefault === null ? "" : ` No default limit: ${noDefault} could not raise it after a stop.`}`
            : source === "default"
              ? `The default limit, from Settings. ${atLimit}`
              : source === "preset"
                ? `From the preset. ${atLimit}`
                : `Summed over all sessions of the run, from the estimate. ${atLimit}`}
        {valid && Number(value.trim() || NaN) < 1 && ` ${LOW_COST_LIMIT_NOTE}`}
      </span>
      {!empty && (
        <Button type="button" variant="link" size="xs" className="mt-1 px-0" onClick={() => onChange("")} disabled={disabled}>
          Remove limit
        </Button>
      )}
      {empty && restore !== undefined && (
        <Button type="button" variant="link" size="xs" className="mt-1 px-0" onClick={onRestore} disabled={disabled}>
          Use ${restore}
        </Button>
      )}
    </div>
  );
}

const PLACEMENT_MARK = {
  start: null,
  unsafe: <Mark kind="need" className="mt-[3px]" />,
  wait: null,
  refused: <Mark kind="failed" className="mt-[3px]" />,
} as const;

export function placementText(p: Placement): string {
  if (p.kind === "start") return `Will start on ${machineName(p.machine)}`;
  if (p.kind === "wait") return `It will wait: ${sentence(p.reason)}`;
  return `The server will refuse it: ${p.reason}`;
}

// A start on a machine that does not confine the run, or whose preflight failed, takes the mark of "needs you" and says why.
function PlacementLine({ placement, concerns }: { placement: Placement; concerns: readonly string[] }) {
  const look = placement.kind === "start" && concerns.length > 0 ? "unsafe" : placement.kind;
  return (
    <div className="flex items-start gap-2 border-y border-line py-3" role="status" data-testid="placement" data-look={look}>
      {PLACEMENT_MARK[look]}
      <div className="min-w-0 text-body break-words">
        <p className="font-semibold text-ink">{placementText(placement)}</p>
        {concerns.length > 0 && (
          <p className="mt-1 text-fg" data-testid="placement-concerns">
            Not a safe start here: {concerns.join(", ")}. The warnings below say why.
          </p>
        )}
        <p className="mt-1 text-body text-muted">
          {placement.kind === "wait"
            ? placement.fits || placement.then !== undefined
              ? (placement.then ?? "The run joins the queue and starts by itself when a machine is free. ")
              : "No machine fits this run now: it stays in the queue until a machine with the repo, the labels and the needed run kind is there. "
            : ""}
          A guess from what this page knows now; the server decides when the run is created.
        </p>
      </div>
    </div>
  );
}
