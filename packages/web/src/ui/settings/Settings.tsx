import { costLimitValueError, DEFAULT_COST_LIMIT_USD, defaultPresetOf, findPreset, LOW_COST_LIMIT_NOTE, MAX_COST_LIMIT_USD, newRunCostLimit, projectIdOf, projectLoads, takesDefaultCostLimit, withoutDeletedDefaults, DEFAULT_AGENT, type AdviceSettings, type AgentName, type MemorySettings, type Preset, type Project, type RunTemplate, type Settings } from "@brt/protocol";
import { lazy, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { agentTitle } from "../../agents/title.ts";
import { fetchSettings, HttpError, saveSettings } from "../../api.ts";
import { repoLoads, reposWithMemory } from "../../fleet/queue.ts";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { browserPermission, notifyEnabled, NOTIFY_LOOK_KEY, NOTIFY_MINE_KEY, setNotifyEnabled, type Permission } from "../../notify.ts";
import { setCalm, useCalm } from "../../motion.ts";
import { FLEET_HREF, hashParam, NEW_RUN_HREF, parseRoute, SETTINGS_HREF } from "../../route.ts";
import { memoryHref, switchedOn, SWITCH_OFF_TEXT } from "../../memory/model.ts";
import { adviceChanges } from "../../advice/settings.ts";
import { costsByProject, windowStart } from "../../projects/cost.ts";
import { looseningRemovals, withoutGuarded, type GuardedChange } from "../../auto-delivery/projects.ts";
import { presetChanges, samePresets } from "../../presets/model.ts";
import { projectChanges } from "../../projects/model.ts";
import { setTheme, useThemeChoice, type ThemeChoice } from "../../theme.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { LeaveGuard } from "../../components/app/leave-guard.tsx";
import { Page, PageBody, PageHeader } from "../../components/app/page.tsx";
import { Section } from "../../components/app/section.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { cn } from "../../lib/utils.ts";
import { AdviceSection } from "./AdviceSection.tsx";
import { McpSection } from "./McpSection.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { LazyBoundary } from "../shared/LazyBoundary.tsx";
import { useAuth } from "../shared/useAuth.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { FieldHint, Notice } from "../shared/Notice.tsx";
import { DefaultAgentSection } from "./DefaultAgentSection.tsx";
import { PresetsSection } from "./PresetsSection.tsx";
import { SchedulesSection } from "./SchedulesSection.tsx";
import { ProjectsSection } from "./ProjectsSection.tsx";
import { clock, useStaleSince } from "../shell/StatusLine.tsx";

const AutoDeliverySection = lazy(() => import("../auto-delivery/Section.tsx"));

const EMPTY: Settings = { repo_limits: {}, templates: [] };

interface Draft {
  // The version of the settings the form started from. The server refuses a save from an older one.
  version?: number;
  limits: Record<string, string>;
  webhook: string;
  publicUrl: string;
  changeNotice: boolean | undefined;
  templates: RunTemplate[];
  memory: MemorySettings | undefined;
  projects: Project[];
  advice: AdviceSettings | undefined;
  presets: Preset[];
  // The text of the default cost limit while it is on. null: switched off. undefined: the built-in value.
  newRunCost: string | null | undefined;
  // undefined: nobody chose, so it is Claude.
  defaultAgent: AgentName | undefined;
}

const toDraft = (s: Settings): Draft => ({
  ...(s.version !== undefined ? { version: s.version } : {}),
  limits: Object.fromEntries(Object.entries(s.repo_limits).map(([k, v]) => [k, String(v)])),
  webhook: s.webhook_url ?? "",
  publicUrl: s.public_url ?? "",
  changeNotice: s.change_request_notice,
  templates: s.templates,
  memory: s.memory,
  projects: s.projects ?? [],
  advice: s.advice,
  presets: s.presets ?? [],
  newRunCost: s.new_run_cost_limit_usd === undefined || s.new_run_cost_limit_usd === null ? s.new_run_cost_limit_usd : String(s.new_run_cost_limit_usd),
  defaultAgent: s.default_agent,
});

export function limitError(text: string): string | null {
  const t = text.trim();
  if (t === "") return null;
  return /^\d+$/.test(t) && Number(t) >= 1 && Number(t) <= 1000 ? null : "Write a whole number from 1, or leave it empty for no limit.";
}

export function urlError(text: string): string | null {
  const t = text.trim();
  if (t === "") return null;
  if (!/^https?:\/\//i.test(t)) return "The address must start with http:// or https://.";
  try {
    new URL(t);
    return null;
  } catch {
    return "This is not a valid address.";
  }
}

export const templateCostError = (text: string, stored: number | undefined): string | null => {
  const t = text.trim();
  return t === "" ? null : costLimitValueError(0, Number(t), stored);
};

export const newRunCostError = (text: string | null | undefined): string | null =>
  text === null || text === undefined ? null : text.trim() === "" ? "Write the limit, or switch the default off." : costLimitValueError(0, Number(text.trim()));

const templateNameError = (name: string) => (name.trim() === "" ? "A template needs a name." : name.trim().length > 80 ? "Use at most 80 characters." : null);

export function draftToSettings(d: Draft): Settings {
  const repo_limits: Record<string, number> = {};
  for (const [repo, text] of Object.entries(d.limits)) if (text.trim() !== "") repo_limits[repo] = Number(text.trim());
  return {
    ...(d.version !== undefined ? { version: d.version } : {}),
    repo_limits,
    templates: d.templates.map((t) => ({ ...t, name: t.name.trim() })),
    ...(d.webhook.trim() ? { webhook_url: d.webhook.trim() } : {}),
    ...(d.publicUrl.trim() ? { public_url: d.publicUrl.trim() } : {}),
    ...(d.changeNotice !== undefined ? { change_request_notice: d.changeNotice } : {}),
    ...(d.memory !== undefined ? { memory: d.memory } : {}),
    ...(d.projects.length > 0 ? { projects: d.projects } : {}),
    ...(d.advice !== undefined ? { advice: d.advice } : {}),
    ...(d.presets.length > 0 ? { presets: d.presets } : {}),
    ...(d.newRunCost !== undefined ? { new_run_cost_limit_usd: d.newRunCost === null ? null : Number(d.newRunCost.trim()) } : {}),
    ...(d.defaultAgent !== undefined ? { default_agent: d.defaultAgent } : {}),
  };
}

type MemoryTarget = { repo: string } | { workspace: string };
const targetName = (t: MemoryTarget) => ("repo" in t ? t.repo : t.workspace);

// Back to the stored value when a switch returns to it, so switching on and off again is no change.
export function toggleMemory(draft: MemorySettings | undefined, base: MemorySettings | undefined, target: MemoryTarget, enabled: boolean): MemorySettings | undefined {
  const next: MemorySettings = { repos: { ...(draft?.repos ?? {}) }, workspaces: { ...(draft?.workspaces ?? {}) } };
  const [list, baseList, name] = "repo" in target ? [next.repos, base?.repos, target.repo] : [next.workspaces, base?.workspaces, target.workspace];
  const stored = baseList?.[name];
  const value = switchedOn(base, target) === enabled ? stored : { enabled };
  const rest = Object.fromEntries(Object.entries(list).filter(([key]) => key !== name));
  const nextList = value === undefined ? rest : { ...rest, [name]: value };
  if ("repo" in target) next.repos = nextList;
  else next.workspaces = nextList;
  if (base === undefined && Object.keys(next.repos).length === 0 && Object.keys(next.workspaces).length === 0) return undefined;
  return next;
}

// The server may send the keys in another order than the form builds them.
const stable = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(stable).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
          .join(",")}}`
      : JSON.stringify(value);
// No project and an empty list of projects are the same settings. The same for presets.
const content = (s: Settings): Settings => ({ ...s, version: undefined, presets: s.presets?.length ? s.presets : undefined, projects: s.projects?.length ? s.projects : undefined });
const same = (a: Settings, b: Settings) => stable(content(a)) === stable(content(b));

// What the form changes against the settings it started from, in words. The one place that decides whether there is
// something to save: the save bar, its list, the Save button and the question before leaving all follow it. Values are
// compared as they would be sent, so "5.0" or " 5 " for a stored 5 is no change. A cost text that does not parse is a
// change (and an error), since the form cannot send it.
export function changesOf(d: Draft, base: Settings, costText: Record<string, string>): string[] {
  const now = draftToSettings(d);
  const out: string[] = [];
  const repos = [...new Set([...Object.keys(now.repo_limits), ...Object.keys(d.limits), ...Object.keys(base.repo_limits)])].sort();
  for (const repo of repos) if (stable(now.repo_limits[repo]) !== stable(base.repo_limits[repo])) out.push(`limit of ${repo}`);
  if (stable(now.webhook_url) !== stable(base.webhook_url)) out.push("webhook URL");
  if (stable(now.public_url) !== stable(base.public_url)) out.push("public URL");
  if (stable(now.new_run_cost_limit_usd) !== stable(base.new_run_cost_limit_usd) || newRunCostError(d.newRunCost) !== null) out.push("default cost limit");
  if (now.default_agent !== base.default_agent) out.push(`default agent ${agentTitle(now.default_agent ?? DEFAULT_AGENT)}`);
  const notice = now.change_request_notice ?? false;
  if (notice !== (base.change_request_notice ?? false)) out.push(`webhook for change requests ${notice ? "on" : "off"}`);
  const scopes: MemoryTarget[] = [
    ...[...new Set([...Object.keys(now.memory?.repos ?? {}), ...Object.keys(base.memory?.repos ?? {})])].sort().map((repo) => ({ repo })),
    ...[...new Set([...Object.keys(now.memory?.workspaces ?? {}), ...Object.keys(base.memory?.workspaces ?? {})])].sort().map((workspace) => ({ workspace })),
  ];
  for (const t of scopes) {
    const on = switchedOn(now.memory, t);
    if (on !== switchedOn(base.memory, t)) out.push(`memory of ${targetName(t)} ${on ? "on" : "off"}`);
  }
  out.push(...adviceChanges(base.advice, now.advice));
  out.push(...projectChanges(base.projects ?? [], d.projects));
  out.push(...presetChanges(base.presets ?? [], d.presets));
  for (const t of base.templates) {
    const after = now.templates.find((x) => x.id === t.id);
    const text = costText[t.id]?.trim();
    const unsent = text !== undefined && text !== "" && !Number.isFinite(Number(text));
    if (!after) out.push(`template “${t.name}” deleted`);
    else if (stable(after) !== stable(t) || unsent) out.push(`template “${after.name || t.name}”`);
  }
  return out;
}

export function SettingsPage() {
  const auth = useAuth();
  const store = useFeedStore();
  const fromFeed = useFeed((s) => s.settings);
  const ready = useFeed((s) => s.ready);
  const machinesById = useFeed((s) => s.machines);
  const known = useFeed((s) => s.knownRepos);
  const runsById = useFeed((s) => s.runs);
  const [loadError, setLoadError] = useState<string | null>(null);

  // An older server sends no settings frame: then the page asks once.
  useEffect(() => {
    if (fromFeed || !ready) return;
    fetchSettings().then(store.setSettings, (err: unknown) => setLoadError(err instanceof Error ? err.message : String(err)));
  }, [fromFeed, ready, store]);

  const base = fromFeed ?? EMPTY;
  const [draft, setDraft] = useState<Draft>(() => toDraft(base));
  const [saving, setSaving] = useState(false);
  // Set before the request, so a second activation in the same moment sends nothing.
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [costText, setCostText] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const current = useMemo(() => draftToSettings(draft), [draft]);
  const dirty = !same(current, base);

  // A change from another tab replaces the form while the user has not edited it.
  const [shownBase, setShownBase] = useState(base);
  if (shownBase !== base) {
    setShownBase(base);
    if (same(draftToSettings(toDraft(shownBase)), current)) {
      setDraft(toDraft(base));
      setCostText({});
    }
  }

  const reposOf = useMemo(() => reposWithMemory(known), [known]);
  const repos = useMemo(() => {
    const set = new Set<string>([...Object.values(machinesById).flatMap((m) => reposOf(m)), ...Object.values(known).flat(), ...Object.keys(base.repo_limits)]);
    return [...set].sort();
  }, [machinesById, reposOf, known, base.repo_limits]);
  const runs = useMemo(() => Object.values(runsById), [runsById]);
  const machines = useMemo(() => Object.values(machinesById), [machinesById]);
  const workspaces = useMemo(() => {
    const set = new Set<string>([
      ...Object.values(machinesById).flatMap((m) => (m.workspace !== undefined && m.capabilities.includes("workspace") ? [m.workspace] : [])),
      ...Object.keys(base.memory?.workspaces ?? {}),
    ]);
    return [...set].sort();
  }, [machinesById, base.memory]);
  const reportedRepos = useMemo(() => [...new Set([...Object.values(machinesById).flatMap((m) => reposOf(m)), ...Object.values(known).flat()])].sort(), [machinesById, reposOf, known]);
  const reportedWorkspaces = useMemo(
    () => [...new Set(Object.values(machinesById).flatMap((m) => (m.workspace !== undefined && m.capabilities.includes("workspace") ? [m.workspace] : [])))].sort(),
    [machinesById],
  );
  const memoryRepos = useMemo(() => [...new Set([...repos, ...Object.keys(base.memory?.repos ?? {})])].sort(), [repos, base.memory]);

  const section = useSection();
  const top = useRef<HTMLDivElement>(null);
  const firstSection = useRef(section);
  useEffect(() => {
    if (firstSection.current !== section) top.current?.scrollIntoView?.({ block: "start" });
    firstSection.current = section;
  }, [section]);
  const loads = useMemo(() => repoLoads(runs, Object.values(machinesById), base.repo_limits, reposOf), [runs, machinesById, base.repo_limits, reposOf]);
  const projectWorking = useMemo(() => projectLoads(runs, base.projects), [runs, base.projects]);
  // Only after a complete snapshot: before the first one, runs of the window can be missing. While the feed reconnects
  // the lines stay, marked as of the last frame. By the saved projects, as the other pages count.
  const hasSnapshot = useFeed((s) => s.snapshots > 0);
  const fresh = useFeed((s) => s.status === "live" && s.ready);
  const staleSince = useStaleSince(fresh);
  const today = windowStart(useNow(60_000), 1);
  const projectCosts = useMemo(
    () => (hasSnapshot && (base.projects?.length ?? 0) > 0 ? costsByProject(runs, base.projects, today) : undefined),
    [hasSnapshot, runs, base.projects, today],
  );

  const limitErrors = Object.values(draft.limits).map(limitError).filter(Boolean);
  const webhookError = urlError(draft.webhook);
  const publicError = urlError(draft.publicUrl);
  const newRunError = newRunCostError(draft.newRunCost);
  const nameErrors = draft.templates.map((t) => templateNameError(t.name));
  const costErrors = draft.templates.map((t) =>
    templateCostError(costText[t.id] ?? String(t.limits.max_cost_usd ?? ""), base.templates.find((b) => b.id === t.id)?.limits.max_cost_usd),
  );
  const invalid = newRunError !== null || limitErrors.length > 0 || webhookError !== null || publicError !== null || nameErrors.some(Boolean) || costErrors.some(Boolean);

  // Another tab or user saved while this form has changes: saving them would be refused. During a save of this form
  // the feed frame of that save can come before the answer, so it is decided after the answer.
  const outdated = conflict || (!saving && dirty && draft.version !== undefined && base.version !== undefined && draft.version !== base.version);
  const unconfirmed = looseningRemovals(base.auto_delivery, base.projects ?? [], draft.projects).length > 0;
  const changes = useMemo(() => changesOf(draft, base, costText), [draft, base, costText]);
  // Typed text of the automatic delivery section is not part of the save bar, but leaving still asks.
  const [autoTyped, setAutoTyped] = useState(false);
  const unsaved = changes.length > 0;
  const leaveAsks = unsaved || autoTyped;
  const barShown = unsaved || outdated || error !== null;

  const show = (result: Settings) => {
    store.setSettings(result);
    setShownBase(result);
    setDraft(toDraft(result));
    setCostText({});
  };

  // The server stored one confirmed change and nothing else since the version of this form, so the form goes on from there.
  const guardedDone = (change: GuardedChange, result: Settings) => {
    store.setSettings(result);
    setShownBase(result);
    setError(null);
    setDraft((d) => ({ ...d, ...(result.version !== undefined ? { version: result.version } : {}), projects: withoutGuarded(d.projects, change) }));
  };

  const save = async () => {
    if (sending.current) return;
    sending.current = true;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      // An empty field must reach the server as "": a missing webhook_url keeps the stored one. The same for projects:
      // a missing list keeps the stored projects, so deleting the last one sends []. A missing slot_limit keeps the
      // stored limit, so a removed one is sent as null; the same for default_preset. Presets are sent only when they
      // changed: a missing list keeps the stored ones.
      const { presets, ...rest } = current;
      show(await saveSettings({ ...rest, ...(samePresets(base.presets ?? [], presets ?? []) ? {} : { presets: (presets ?? []).map((p) => (p.plan === undefined && base.presets?.some((b) => b.id === p.id && b.plan) ? { ...p, plan: null } : p)) }), webhook_url: draft.webhook.trim(), ...(draft.projects.length > 0 || base.projects !== undefined ? { projects: draft.projects.map((p) => ({ ...p, slot_limit: p.slot_limit ?? null, default_preset: p.default_preset ?? null })) } : {}) }));
      setSaved(true);
    } catch (err) {
      if (err instanceof HttpError && err.status === 409 && err.code !== "project_guard") setConflict(true);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  const reload = async () => {
    if (sending.current) return;
    sending.current = true;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      show(await fetchSettings());
      setConflict(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  const loading = !fromFeed && !loadError;
  // A link to the limit of a repo opens at its field once the fields are there.
  const limitAsked = useRef(hashParam(window.location.hash, "limit_of"));
  useEffect(() => {
    const field = limitAsked.current === null || loading ? null : document.getElementById(`limit-of-${limitAsked.current}`);
    if (field === null) return;
    limitAsked.current = null;
    // A page that starts in the middle of its list of sections looks broken: it scrolls only to a field out of sight.
    if (field.getBoundingClientRect().bottom > window.innerHeight) {
      document.getElementById("settings-repo-limits")?.scrollIntoView?.({ block: "start" });
      field.scrollIntoView?.({ block: "nearest" });
    }
    field.focus({ preventScroll: true });
  }, [loading, repos]);
  const edit = (change: (d: Draft) => Draft) => {
    setSaved(false);
    setDraft(change);
  };

  // Every section stays mounted, so that typed values are kept while another one is open.
  const panel = (id: SectionId) => ({ id: `settings-${id}`, hidden: id !== section });
  // Loaded when it is first opened; after that it stays, so a token that was just made is not lost.
  const [mcpOpened, setMcpOpened] = useState(false);
  if (section === "claude-code" && !mcpOpened) setMcpOpened(true);
  const invalidIn: SectionId | null = newRunError !== null ? "cost-limit" : limitErrors.length > 0 ? "repo-limits" : webhookError !== null || publicError !== null ? "webhook" : nameErrors.some(Boolean) || costErrors.some(Boolean) ? "templates" : null;

  return (
    <Page>
      <div ref={top} />
      <PageHeader
        title="Settings"
        actions={
          saved && !barShown ? (
            <p role="status" className="text-body font-semibold text-ink">
              Saved.
            </p>
          ) : loading ? (
            <p className="flex items-center gap-2 text-body text-muted">
              <SpinnerIcon size={14} />
              Loading the settings…
            </p>
          ) : undefined
        }
      />
      <PageBody className="lg:grid lg:grid-cols-[13rem_minmax(0,1fr)] lg:items-start lg:gap-12 lg:space-y-0">
        <SettingsNav open={section} />
        <div className="max-w-3xl min-w-0 space-y-4 [&>*>section>div>div>h2]:text-lead [&>*>div>section>div>div>h2]:text-lead">
          {loadError && <Notice>Could not load the settings: {loadError}</Notice>}

          <div {...panel("projects")}>
          <ProjectsSection
            projects={draft.projects}
            repos={reportedRepos}
            workspaces={reportedWorkspaces}
            loading={loading}
            placeholder={<LoadingRows />}
            working={projectWorking}
            costs={projectCosts}
            costsAsOf={fresh ? null : clock(staleSince ?? Date.now())}
            onChange={(projects) => edit((d) => ({ ...d, projects }))}
            auto={base.auto_delivery}
            stored={base.projects ?? []}
            version={draft.version ?? 0}
            onGuarded={guardedDone}
            presets={draft.presets}
          />
          </div>

          <div {...panel("presets")}>
          <PresetsSection
            presets={draft.presets}
            projects={draft.projects}
            templates={draft.templates}
            loading={loading}
            placeholder={<LoadingRows />}
            version={base.version ?? 0}
            onChange={(presets) => edit((d) => ({ ...d, presets, projects: withoutDeletedDefaults(d.projects, d.presets, presets) }))}
          />
          </div>

          <div hidden={section !== "auto-delivery"}>
            <LazyBoundary what="The automatic delivery settings" fallback={<LoadingRows />}>
              <AutoDeliverySection onDirtyChange={setAutoTyped} />
            </LazyBoundary>
          </div>

          {/* Only while it is open: it asks the server again from time to time. */}
          <div {...panel("schedules")}>{section === "schedules" && <SchedulesSection settings={base} repos={reportedRepos} />}</div>

          <div {...panel("cost-limit")}>
            <Section title="Cost limit" description="The limit that the New run form fills in. A person can change or remove it for each run.">
              <div className="space-y-4">
                <div className="flex items-center gap-3 text-body">
                  <Switch
                    id="new-run-cost-on"
                    checked={draft.newRunCost !== null}
                    disabled={loading}
                    onCheckedChange={(on) =>
                      edit((d) => {
                        const stored = toDraft(base).newRunCost;
                        return { ...d, newRunCost: !on ? null : stored === null ? String(DEFAULT_COST_LIMIT_USD) : stored };
                      })
                    }
                  />
                  <Label htmlFor="new-run-cost-on" className="text-body font-normal text-fg">
                    Fill in a cost limit for new runs
                  </Label>
                </div>
                {draft.newRunCost !== null && (
                  <div>
                    <Label htmlFor="new-run-cost" className="mb-2 text-body text-muted">
                      Default limit in USD
                    </Label>
                    <Input
                      id="new-run-cost"
                      className="w-32 font-mono"
                      inputMode="decimal"
                      value={draft.newRunCost ?? String(newRunCostLimit(base) ?? DEFAULT_COST_LIMIT_USD)}
                      disabled={loading}
                      aria-invalid={newRunError !== null}
                      aria-describedby="new-run-cost-help"
                      onChange={(e) => edit((d) => ({ ...d, newRunCost: e.target.value }))}
                    />
                    {newRunError !== null && (
                      <FieldHint id="new-run-cost-error" error className="mt-1">
                        {newRunError}
                      </FieldHint>
                    )}
                    {newRunError === null && Number(draft.newRunCost) < 1 && <p className="mt-1 text-body text-fg">{LOW_COST_LIMIT_NOTE}</p>}
                  </div>
                )}
                <p id="new-run-cost-help" className="text-body text-muted">
                  For ticket runs on one repo, typed tasks included. Prompt runs and runs on a whole workspace get none, because they cannot raise a limit
                  after a stop. A preset, template or schedule with its own limit wins. The API and MCP do not use this value. At most ${MAX_COST_LIMIT_USD}.
                </p>
              </div>
            </Section>
          </div>

          <div {...panel("default-agent")}>
            <DefaultAgentSection
              value={draft.defaultAgent}
              machines={machines}
              disabled={loading}
              // Back to Claude is no change when nobody chose before.
              onChange={(agent) => edit((d) => ({ ...d, defaultAgent: agent === DEFAULT_AGENT ? (base.default_agent && DEFAULT_AGENT) : agent }))}
            />
          </div>

          <div {...panel("repo-limits")}>
          <Section
            title="Runs per repo"
            description="At most this many runs of a repo work at the same time, over all machines."
          >
            <More label="How the limit counts">
              A queued run waits when its repo is at the limit. A workspace run counts for every repo of its workspace. An empty field means no limit.
            </More>
            {loading ? (
              <LoadingRows />
            ) : repos.length === 0 ? (
              <EmptyNote>
                No machine has reported a repo yet. Repos appear here when a runner connects; see{" "}
                <a className="link" href={FLEET_HREF}>
                  Fleet
                </a>
                .
              </EmptyNote>
            ) : (
              <div className="border-y border-line">
                <Table className="text-body" aria-label="Runs per repo">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="h-9 pl-0 text-body font-medium text-muted">Repo</TableHead>
                      <TableHead className="h-9 text-body sm:w-56 font-medium text-muted">Limit</TableHead>
                      <TableHead className="h-9 pr-0 text-body sm:w-44 font-medium text-muted">Working now</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {repos.map((repo) => {
                      const text = draft.limits[repo] ?? "";
                      const problem = limitError(text);
                      const load = loads.get(repo) ?? 0;
                      const limit = problem || text.trim() === "" ? null : Number(text);
                      const errorId = `limit-error-${repo}`;
                      const noLimitId = `limit-none-${repo}`;
                      return (
                        <TableRow key={repo} className="align-top hover:bg-transparent">
                          <TableCell className="py-3 pl-0 font-mono [overflow-wrap:anywhere] whitespace-normal text-fg">{repo}</TableCell>
                          <TableCell className="py-2 whitespace-normal">
                            <div className="flex items-center gap-2">
                              <Input
                                id={`limit-of-${repo}`}
                                aria-label={`Limit for ${repo}`}
                                className="h-8 w-20 font-mono text-body"
                                value={text}
                                inputMode="numeric"
                                aria-invalid={problem !== null}
                                {...(problem ? { "aria-describedby": errorId } : text.trim() === "" ? { "aria-describedby": noLimitId } : {})}
                                onChange={(e) => edit((d) => ({ ...d, limits: { ...d.limits, [repo]: e.target.value } }))}
                              />
                              {text.trim() === "" && (
                                <span id={noLimitId} className="text-body text-muted">
                                  No limit
                                </span>
                              )}
                            </div>
                            {problem && (
                              <FieldHint id={errorId} error className="mt-1">
                                {problem}
                              </FieldHint>
                            )}
                          </TableCell>
                          <TableCell className={cn("py-3 pr-0 text-body whitespace-normal", limit !== null && load >= limit ? "text-fg" : "text-muted")}>
                            {limit === null ? `${load} run${load === 1 ? "" : "s"}` : `${load} of ${limit}${load >= limit ? ", at the limit" : ""}`}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </Section>

          </div>

          <div {...panel("memory")}>
          <Section
            title="Memory"
            description="Short notes that people keep per repo or workspace, for later runs. Off by default. Only a person writes them."
          >
            <More label="What a switch does">
              On: later runs of the repo or workspace may get a small slice of its notes in their prompt. {SWITCH_OFF_TEXT} Each change of a switch is written to the memory log.
            </More>
            {loading ? (
              <LoadingRows />
            ) : memoryRepos.length + workspaces.length === 0 ? (
              <EmptyNote>No repo or workspace is known yet. They appear here when a runner connects.</EmptyNote>
            ) : (
              <div className="border-y border-line">
                <Table className="text-body" aria-label="Memory per repo and workspace">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="h-9 pl-0 text-body font-medium text-muted">Repo or workspace</TableHead>
                      <TableHead className="h-9 text-body sm:w-56 font-medium text-muted">Memory</TableHead>
                      <TableHead className="h-9 pr-0 text-body sm:w-44 font-medium text-muted">Notes</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...memoryRepos.map((repo): MemoryTarget => ({ repo })), ...workspaces.map((workspace): MemoryTarget => ({ workspace }))].map((t) => {
                      const name = targetName(t);
                      const on = switchedOn(draft.memory, t);
                      const id = `memory-${"repo" in t ? "repo" : "workspace"}-${name}`;
                      return (
                        <TableRow key={id} className="hover:bg-transparent">
                          <TableCell className="py-3 pl-0 whitespace-normal">
                            <span className="font-mono break-all text-fg">{name}</span>
                            {"workspace" in t && <span className="ml-1 text-body text-muted"> workspace</span>}
                          </TableCell>
                          <TableCell className="py-2 whitespace-normal">
                            <div className="flex items-center gap-2">
                              <Switch
                                id={id}
                                checked={on}
                                aria-label={`Memory for ${name}`}
                                onCheckedChange={(next) => edit((d) => ({ ...d, memory: toggleMemory(d.memory, base.memory, t, next) }))}
                              />
                              <span className={on ? "text-fg" : "text-muted"}>{on ? "On" : "Off"}</span>
                            </div>
                          </TableCell>
                          <TableCell className="py-3 pr-0 whitespace-normal">
                            <a className="link" href={memoryHref({ scope: t })}>
                              Open its memory
                            </a>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </Section>
          </div>

          <div {...panel("webhook")}>
          <Section title="Webhook" description="The server posts a small JSON document to this address when a run starts to wait for you or ends.">
            <More label="When and how it is sent">
              When a run starts to wait for you (to evaluate, needs attention) or ends (delivered, failed), the server sends a small JSON document with POST to this
              address, once per change. It waits at most 5 seconds and does not try again; a failure never stops the run.
            </More>
            <div className="space-y-5">
              <div>
                <UrlField
                  id="webhook-url"
                  label="Webhook URL"
                  value={draft.webhook}
                  error={webhookError}
                  placeholder="https://hooks.example.org/brt"
                  onChange={(v) => edit((d) => ({ ...d, webhook: v }))}
                />
                <Sentence className="mt-1.5 text-body text-muted" data-testid="webhook-masked">
                  The page shows only the start of the saved address. Keep it as it is to keep the address, write a new one to replace it, or clear the field to remove
                  it.
                </Sentence>
                {!auth.required && (
                  <MarkedLine className="mt-3" role="note">
                    This server has no login. Anyone who can open this page can change the address, and the server then sends the document to it.
                  </MarkedLine>
                )}
              </div>
              <UrlField
                id="public-url"
                label="Public URL of this page"
                value={draft.publicUrl}
                error={publicError}
                placeholder="http://orchestrator:7400"
                hint="Used for the link to the run in the webhook document. Without it the document has no link."
                onChange={(v) => edit((d) => ({ ...d, publicUrl: v }))}
              />
              <div>
                <div className="flex items-center gap-3 text-body">
                  <Switch
                    id="change-notice"
                    checked={draft.changeNotice ?? false}
                    disabled={loading}
                    onCheckedChange={(on) => edit((d) => ({ ...d, changeNotice: on }))}
                    aria-describedby="change-notice-help"
                  />
                  <Label htmlFor="change-notice" className="text-body font-normal text-fg">
                    Also when a delivered change needs a look
                  </Label>
                </div>
                <Sentence id="change-notice-help" className="mt-1.5 text-body text-muted">
                  Sent once when the open pull request or merge request of a delivered run gets failing checks, a conflict or a review that asks for changes, and
                  again only after that was gone.
                </Sentence>
              </div>
            </div>
          </Section>

          </div>

          <div {...panel("templates")}>
          <Section
            title="Templates"
            description={
              <>
                Saved values for the new-run form. Add one in the{" "}
                <a className="link" href={NEW_RUN_HREF}>
                  New run
                </a>{" "}
                form with “Save as template”.
              </>
            }
          >
            {loading ? (
              <LoadingRows />
            ) : draft.templates.length === 0 ? (
              <EmptyNote>
                No template yet.{" "}
                <a className="link" href={NEW_RUN_HREF}>
                  Fill in a new run
                </a>{" "}
                and use “Save as template” to keep its values.
              </EmptyNote>
            ) : (
              <ul className="divide-y divide-line border-y border-line" aria-label="Templates">
                {draft.templates.map((t, i) => {
                  const problem = nameErrors[i];
                  const costProblem = costErrors[i];
                  const costValue = costText[t.id] ?? (t.limits.max_cost_usd === undefined ? "" : String(t.limits.max_cost_usd));
                  return (
                    <li key={t.id} className="flex items-start gap-4 py-3">
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
                          <div className="min-w-48 flex-1">
                            <Input
                              aria-label="Template name"
                              className="h-8 text-body font-medium"
                              value={t.name}
                              maxLength={80}
                              aria-invalid={Boolean(problem)}
                              {...(problem ? { "aria-describedby": `template-name-error-${t.id}` } : {})}
                              onChange={(e) => edit((d) => ({ ...d, templates: d.templates.map((x) => (x.id === t.id ? { ...x, name: e.target.value } : x)) }))}
                            />
                            {problem && (
                              <FieldHint id={`template-name-error-${t.id}`} error className="mt-1">
                                {problem}
                              </FieldHint>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <Label htmlFor={`template-cost-${t.id}`} className="text-body font-normal text-muted">
                              Max cost in USD
                            </Label>
                            <Input
                              id={`template-cost-${t.id}`}
                              aria-label={`Max cost of template ${t.name}`}
                              className="h-8 w-24 font-mono text-body"
                              inputMode="decimal"
                              aria-invalid={Boolean(costProblem)}
                              {...(costProblem ? { "aria-describedby": `template-cost-error-${t.id}` } : costValue.trim() === "" ? { "aria-describedby": `template-cost-none-${t.id}` } : {})}
                              value={costValue}
                              onChange={(e) => {
                                const text = e.target.value;
                                setSaved(false);
                                setCostText((c) => ({ ...c, [t.id]: text }));
                                const n = Number(text.trim());
                                const empty = text.trim() === "";
                                if (!empty && !Number.isFinite(n)) return;
                                setDraft((d) => ({
                                  ...d,
                                  templates: d.templates.map((x) => {
                                    if (x.id !== t.id) return x;
                                    const limits = { ...x.limits };
                                    delete limits.max_cost_usd;
                                    const rest = { ...x };
                                    delete rest.cost_limit;
                                    // Emptied again: the template says what it said before.
                                    const stored = empty ? base.templates.find((b) => b.id === t.id)?.cost_limit : undefined;
                                    return { ...rest, ...(stored === undefined ? {} : { cost_limit: stored }), limits: empty ? limits : { ...limits, max_cost_usd: n } };
                                  }),
                                }));
                              }}
                            />
                            {costValue.trim() === "" && (
                              <span id={`template-cost-none-${t.id}`} className="text-body text-muted">
                                {templateCostLabel(t, draft.presets, draft.projects, newRunCostLimit(current))}
                              </span>
                            )}
                          </div>
                        </div>
                        {costProblem && (
                          <FieldHint id={`template-cost-error-${t.id}`} error className="mt-0">
                            {costProblem}
                          </FieldHint>
                        )}
                        <p className="text-body break-words text-muted">{templateSummary(t, draft.presets)}</p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 text-body hover:text-failed"
                        onClick={() => edit((d) => ({ ...d, templates: d.templates.filter((x) => x.id !== t.id) }))}
                        aria-label={`Delete template ${t.name}`}
                      >
                        Delete
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          </div>

          <div {...panel("suggestions")}>
            <AdviceSection draft={draft.advice} base={base.advice} disabled={loading} onChange={(advice) => edit((d) => ({ ...d, advice }))} />
          </div>

          <div {...panel("claude-code")}>{mcpOpened && <McpSection />}</div>

          <div {...panel("notifications")}>
            <NotifySection />
          </div>
          <div {...panel("theme")}>
            <AppearanceSection />
          </div>
          <div {...panel("motion")}>
            <CalmSection />
          </div>
        </div>
      </PageBody>

      {barShown && (
        <footer data-testid="save-bar" className="sticky bottom-0 z-10 mt-auto border-t border-line bg-surface">
          <div className="mx-auto w-full max-w-6xl px-6 py-3 max-sm:px-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 lg:pl-64">
              <div className="min-w-0 flex-1 text-body">
                {error ? (
                  <MarkedLine kind="failed" role="alert">
                    The server did not save the settings: {error}
                  </MarkedLine>
                ) : outdated ? (
                  <MarkedLine role="alert">Someone saved the settings in another tab, so the server does not accept a save of this form. Reload to see the new settings; your changes here are lost.</MarkedLine>
                ) : invalid ? (
                  <MarkedLine kind="failed">
                    Fix the fields marked in red before you save.{" "}
                    {invalidIn !== null && invalidIn !== section && (
                      <a className="link" href={sectionHref(invalidIn)}>
                        Open {SECTION_LABEL[invalidIn]}
                      </a>
                    )}
                  </MarkedLine>
                ) : unconfirmed ? (
                  <MarkedLine>
                    Confirm or take back the changes marked in Projects before you save.{" "}
                    {section !== "projects" && (
                      <a className="link" href={sectionHref("projects")}>
                        Open Projects
                      </a>
                    )}
                  </MarkedLine>
                ) : (
                  <Sentence className="font-semibold text-ink">You have changes that are not saved.</Sentence>
                )}
                {changes.length > 0 && !outdated && (
                  <p className="mt-0.5 text-body break-words text-muted" data-testid="changes">
                    Changed: {changes.join(", ")}. Save sends all settings at once.
                  </p>
                )}
              </div>
              {outdated ? (
                <Button type="button" disabled={saving} onClick={() => void reload()}>
                  {saving && <SpinnerIcon size={14} />}
                  Reload settings
                </Button>
              ) : (
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={!unsaved || saving}
                    onClick={() => {
                      setDraft(toDraft(base));
                      setCostText({});
                      setError(null);
                    }}
                  >
                    Undo changes
                  </Button>
                  <Button type="button" disabled={!unsaved || invalid || unconfirmed || saving || !fromFeed} onClick={() => void save()}>
                    {saving && <SpinnerIcon size={14} />}
                    Save settings
                  </Button>
                </div>
              )}
            </div>
          </div>
        </footer>
      )}

      <LeaveGuard when={leaveAsks} page="settings" title="Leave without saving?" stayLabel="Stay on Settings" leaveLabel="Leave without saving">
        <p>The settings have changes that are not saved. They are lost when you leave this page.</p>
        {changes.length > 0 && <p className="break-words text-fg">Changed: {changes.join(", ")}.</p>}
        {autoTyped && <p className="break-words text-fg">Typed and not saved: a value of automatic delivery.</p>}
      </LeaveGuard>
    </Page>
  );
}

const SECTIONS = [
  {
    heading: "For every user",
    items: [
      ["projects", "Projects"],
      ["presets", "Presets"],
      ["auto-delivery", "Automatic delivery"],
      ["schedules", "Schedules"],
      ["cost-limit", "Cost limit"],
      ["default-agent", "Default agent"],
      ["repo-limits", "Runs per repo"],
      ["memory", "Memory"],
      ["webhook", "Webhook"],
      ["templates", "Templates"],
      ["suggestions", "Suggestions"],
    ],
  },
  {
    heading: "Your account",
    items: [["claude-code", "Claude Code"]],
  },
  {
    heading: "This browser",
    items: [
      ["notifications", "Notifications"],
      ["theme", "Theme"],
      ["motion", "Motion"],
    ],
  },
] as const;

type SectionId = (typeof SECTIONS)[number]["items"][number][0];
const SECTION_LABEL = Object.fromEntries(SECTIONS.flatMap((g) => g.items as readonly (readonly [SectionId, string])[])) as Record<SectionId, string>;
const sectionHref = (id: SectionId): string => `${SETTINGS_HREF}?section=${id}`;

const sectionOf = (hash: string): SectionId => {
  const asked = hashParam(hash, "section");
  return asked !== null && Object.hasOwn(SECTION_LABEL, asked) ? (asked as SectionId) : "projects";
};

function useSection(): SectionId {
  const [section, setSection] = useState(() => sectionOf(window.location.hash));
  useEffect(() => {
    const onChange = () => {
      // A change to another page leaves the open section as it is.
      if (parseRoute(window.location.hash).page === "settings") setSection(sectionOf(window.location.hash));
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return section;
}

function SettingsNav({ open }: { open: SectionId }) {
  return (
    <nav aria-label="Sections of the settings" className="min-w-0 space-y-4 max-lg:mb-8 lg:sticky lg:top-24">
      {SECTIONS.map((group) => (
        <div key={group.heading}>
          <p className="text-body text-muted">{group.heading}</p>
          <ul className="mt-1 flex flex-wrap gap-x-1 gap-y-1 lg:block">
            {group.items.map(([id, label]) => (
              <li key={id}>
                <a
                  href={sectionHref(id)}
                  aria-current={id === open ? "page" : undefined}
                  className={cn("-mx-2 flex h-8 items-center rounded-md px-2 text-body hover:bg-hover max-lg:mx-0", id === open ? "bg-raised font-bold text-ink" : "font-medium text-fg")}
                >
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

// The one disclosure style of this page: longer explanations stay one click away.
function More({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure label={label} open={open} onOpenChange={setOpen} className="-mt-1">
      <p className="max-w-prose text-body text-muted">{children}</p>
    </Disclosure>
  );
}

function LoadingRows() {
  return (
    <div className="space-y-2" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-2/3" />
    </div>
  );
}

function EmptyNote({ children }: { children: ReactNode }) {
  return <p className="text-body text-muted">{children}</p>;
}

// What a template without a limit of its own gives a run, as the New run form applies it.
function templateCostLabel(t: RunTemplate, presets: readonly Preset[], projects: readonly Project[], defaultUsd: number | null): string {
  if (t.cost_limit === "none") return "No limit";
  const project = projects.find((p) => p.id === projectIdOf(t, projects));
  const preset = t.kind !== "ticket" ? undefined : t.preset !== undefined ? findPreset(t.preset, presets) : defaultPresetOf(project, presets);
  if (preset?.max_cost_usd !== undefined) return `$${preset.max_cost_usd}, from the preset`;
  return t.cost_limit === "default" && takesDefaultCostLimit(t) && defaultUsd !== null ? `Default, $${defaultUsd}` : "No limit";
}

export function templateSummary(t: RunTemplate, presets: readonly Preset[] = []): string {
  const parts: string[] = [t.kind === "ticket" ? "ticket run" : "prompt run", t.repo];
  if (t.change_type) parts.push(t.change_type);
  if (t.preset !== undefined) parts.push(`preset ${findPreset(t.preset, presets)?.name ?? "that was deleted"}`);
  if (t.plan !== undefined) parts.push(t.plan ? "plan first" : "no plan step");
  if (t.priority) parts.push(`priority ${t.priority > 0 ? "+" : ""}${t.priority}`);
  if (t.agent !== undefined) parts.push(agentTitle(t.agent));
  if (t.model) parts.push(t.model);
  if (t.labels.length > 0) parts.push(`labels ${t.labels.join(", ")}`);
  if (t.limits.max_cost_usd !== undefined) parts.push(`max $${t.limits.max_cost_usd}`);
  if (t.instructions) parts.push("with instructions");
  if (t.prompt) parts.push(`“${t.prompt.split("\n", 1)[0]}”`);
  return parts.join(" · ");
}

function UrlField({
  id,
  label,
  value,
  error,
  placeholder,
  hint,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  error: string | null;
  placeholder: string;
  hint?: string;
  onChange: (v: string) => void;
}) {
  const note = error ?? hint;
  return (
    <div>
      <Label htmlFor={id} className="mb-2 text-body text-muted">
        {label} <span className="font-normal text-muted">(optional)</span>
      </Label>
      <Input
        id={id}
        className="font-mono"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        aria-invalid={error !== null}
        {...(note ? { "aria-describedby": `${id}-note` } : {})}
        onChange={(e) => onChange(e.target.value)}
      />
      {note && (
        <FieldHint id={`${id}-note`} error={error !== null} className={error !== null ? "" : "text-muted"}>
          {note}
        </FieldHint>
      )}
    </div>
  );
}
const PERMISSION_TEXT: Record<Permission, string> = {
  default: "The browser will ask you to allow notifications for this page.",
  granted: "The browser allows notifications for this page.",
  denied: "The browser blocks notifications for this page. Allow them in the site settings of the browser, then turn this on again.",
  unsupported: "This browser cannot show notifications.",
};

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: "system", label: "Follow the system" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

function AppearanceSection() {
  const choice = useThemeChoice();
  return (
    <Section title="Theme">
      <ToggleGroup type="single" value={choice} onValueChange={(next) => next !== "" && setTheme(next as ThemeChoice)} aria-label="Theme" variant="outline" data-testid="theme-choice">
        {THEMES.map((t) => (
          <ToggleGroupItem key={t.id} value={t.id}>
            {t.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </Section>
  );
}

function CalmSection() {
  const calm = useCalm();
  return (
    <Section title="Motion" description="The browser setting for reduced motion has the same effect.">
      <div>
        <div className="flex items-center gap-3 text-body">
          <Switch id="calm-toggle" checked={calm} onCheckedChange={setCalm} aria-describedby="calm-help" />
          <Label htmlFor="calm-toggle" className="text-body font-normal text-fg">
            Calm mode: no moving effects
          </Label>
        </div>
        <Sentence id="calm-help" className="mt-2 text-body text-muted">
          Stops the light on the current stage, the counting figures, the pulse of a running run and the movement in the scenes and the graph. The stage names, the figures and the last activity stay the same.
        </Sentence>
      </div>
    </Section>
  );
}

function NotifySection() {
  const [on, setOn] = useState(notifyEnabled);
  const [looks, setLooks] = useState(() => notifyEnabled(NOTIFY_LOOK_KEY));
  const [mine, setMine] = useState(() => notifyEnabled(NOTIFY_MINE_KEY));
  const { user } = useAuth();
  const [permission, setPermission] = useState<Permission>(browserPermission);
  const [asking, setAsking] = useState(false);
  const active = on && permission === "granted";

  const toggle = async () => {
    if (active) {
      setNotifyEnabled(false);
      setOn(false);
      return;
    }
    if (permission === "unsupported") return;
    let next: Permission = permission;
    if (permission !== "granted") {
      setAsking(true);
      try {
        next = await Notification.requestPermission();
      } finally {
        setAsking(false);
      }
      setPermission(next);
    }
    if (next === "granted") {
      setNotifyEnabled(true);
      setOn(true);
    }
  };

  return (
    <Section
      title="Browser notifications"
      description="A note appears when a run waits for you (to evaluate, needs attention) or ends (delivered, failed), while this page is open."
    >
      <div>
        <div className="flex items-center gap-3 text-body">
          <Switch
            id="notify-toggle"
            checked={active}
            disabled={asking || permission === "unsupported"}
            onCheckedChange={() => void toggle()}
            aria-describedby="notify-permission"
          />
          <Label htmlFor="notify-toggle" className="text-body font-normal text-fg">
            Notify me in this browser
          </Label>
          {asking && <SpinnerIcon size={13} />}
        </div>
        {permission === "denied" || permission === "unsupported" ? (
          <MarkedLine id="notify-permission" className="mt-2" data-testid="notify-permission">
            {PERMISSION_TEXT[permission]}
          </MarkedLine>
        ) : (
          <p id="notify-permission" className="mt-2 text-body text-muted" data-testid="notify-permission">
            {PERMISSION_TEXT[permission]}
          </p>
        )}
        <div className="mt-4 flex items-center gap-3 text-body">
          <Switch
            id="notify-look-toggle"
            checked={active && looks}
            disabled={!active}
            onCheckedChange={(next) => {
              setNotifyEnabled(next, NOTIFY_LOOK_KEY);
              setLooks(next);
            }}
            aria-describedby="notify-look-help"
          />
          <Label htmlFor="notify-look-toggle" className="text-body font-normal text-fg">
            Also when a delivered change needs a look
          </Label>
        </div>
        <Sentence id="notify-look-help" className="mt-2 text-body text-muted">
          Failing checks, a conflict or a review that asks for changes, on the open pull request or merge request of a delivered run.
        </Sentence>
        {user !== undefined && (
          <>
            <div className="mt-4 flex items-center gap-3 text-body">
              <Switch
                id="notify-mine-toggle"
                checked={active && mine}
                disabled={!active}
                onCheckedChange={(next) => {
                  setNotifyEnabled(next, NOTIFY_MINE_KEY);
                  setMine(next);
                }}
                aria-describedby="notify-mine-help"
              />
              <Label htmlFor="notify-mine-toggle" className="text-body font-normal text-fg">
                Only for the runs that I started or claimed
              </Label>
            </div>
            <Sentence id="notify-mine-help" className="mt-2 text-body text-muted">
              Off: a note for the runs of everybody. The counts of the runs that wait stay the same for every user.
            </Sentence>
          </>
        )}
      </div>
    </Section>
  );
}
