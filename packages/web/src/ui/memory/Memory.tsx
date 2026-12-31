import { MEMORY_LIMITS, OTHER_PROJECT, RepoAlias, WorkspaceName, reviewIsDue, type MemoryHiddenNode, type MemoryKind, type MemoryNode, type Project, type Settings } from "@brt/protocol";
import { copyText } from "../shared/use-copied.ts";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { SearchIcon, Trash2Icon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isolate } from "../../auto-delivery/text.ts";
import { createMemoryNode, deleteMemoryNode, fetchMemoryNodes, fetchMemoryScopes, fetchSettings, HttpError, saveSettings, type MemoryNodeView, type MemoryScopeRef } from "../../api.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { EmptyState, ListSkeleton } from "../../components/app/empty-state.tsx";
import { Page, PageBody, PageHeader } from "../../components/app/page.tsx";
import { Section } from "../../components/app/section.tsx";
import { FilterChip, Toolbar } from "../../components/app/toolbar.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from "../../components/ui/native-select.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group.tsx";
import { reposWithMemory } from "../../fleet/queue.ts";
import { useFeed, useFeedStore, useNow } from "../../feed/react.tsx";
import { relativeTime } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { forgetMemoryNode } from "../../memory/cache.ts";
import {
  KIND_LABEL,
  KIND_ORDER,
  SWITCH_OFF_TEXT,
  SWITCH_ON_TEXT,
  noteGroups,
  memoryHref,
  nodesAsMarkdown,
  parseMemoryParams,
  rememberScope,
  sameScope,
  scopeFromKey,
  scopesInFocus,
  scopeKey,
  scopeName,
  scopeNoun,
  storedScope,
  switchedOn,
  withSwitch,
  type MemoryParams,
  type MemoryStatusFilter,
} from "../../memory/model.ts";
import { draftCheck } from "../../memory/check.ts";
import { ALL_PROJECTS, projectParam, withProject } from "../../projects/focus.ts";
import { FLEET_HREF, MEMORY_SETTINGS_HREF, navigate, replaceHash } from "../../route.ts";
import { Dialog } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { LogView } from "./LogView.tsx";
import { DeleteDialog, NodePanel } from "./NodePanel.tsx";
import { CheckBadge } from "./CheckEditor.tsx";
import { AnchorList, EMPTY_DRAFT, NodeForm, OriginBadge, RetiredBadge, StalenessLine, draftAnchors, draftOf, refusalText, useFlash, type NodeDraft } from "./parts.tsx";
import { SuggestionsView } from "./SuggestionsView.tsx";
import { UseView } from "./UseView.tsx";
import { UnsavedGuard, useDirty, useUnsaved } from "./unsaved.tsx";
import { Notice } from "../shared/Notice.tsx";
import { switchFocus, useFocusScope } from "../shell/useProjectFocus.ts";

const SEARCH_DELAY_MS = 300;

function useMemoryParams(): [MemoryParams, (change: Partial<MemoryParams>, push?: boolean) => void] {
  const [params, setParams] = useState(() => parseMemoryParams(window.location.hash));
  useEffect(() => {
    const onChange = () => setParams(parseMemoryParams(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  // Another scope or view is a new history entry; a filter, a search or the open note replaces the current one.
  const change = useCallback((next: Partial<MemoryParams>, push = false) => {
    const focus = projectParam(window.location.hash);
    const plain = memoryHref({ ...parseMemoryParams(window.location.hash), ...next });
    const href = focus === null ? plain : withProject(plain, focus);
    if (push) navigate(href);
    else replaceHash(href);
  }, []);
  return [params, change];
}

const workspacesOf = (machines: readonly { workspace?: string | undefined; capabilities: readonly string[] }[]): string[] =>
  machines.flatMap((m) => (m.workspace !== undefined && m.capabilities.includes("workspace") ? [m.workspace] : []));

const validName = (scope: MemoryScopeRef): boolean => ("repo" in scope ? RepoAlias.safeParse(scope.repo).success : WorkspaceName.safeParse(scope.workspace).success);

// A name from the URL can be long: the page shows its start only.
const shownName = (scope: MemoryScopeRef): string => {
  const name = scopeName(scope);
  return name.length > 60 ? `${name.slice(0, 60)}…` : name;
};

// The repos and workspaces of the runners connected now, and those the server holds memory data for (a switch, a note
// or a log line), so the memory of a repo stays reachable while its runner is offline. `checked`: both lists are in.
function useScopes(settings: Settings | null): { scopes: MemoryScopeRef[]; checked: boolean; failed: boolean } {
  const machinesById = useFeed((s) => s.machines);
  const known = useFeed((s) => s.knownRepos);
  const stored = useQuery({ queryKey: ["memory", "scopes"], queryFn: fetchMemoryScopes, staleTime: 30_000 });
  const scopes = useMemo(() => {
    const machines = Object.values(machinesById);
    const reposOf = reposWithMemory(known);
    const repos = new Set<string>([...machines.flatMap((m) => reposOf(m)), ...Object.values(known).flat(), ...Object.keys(settings?.memory?.repos ?? {}), ...(stored.data?.repos ?? [])]);
    const workspaces = new Set<string>([...workspacesOf(machines), ...Object.keys(settings?.memory?.workspaces ?? {}), ...(stored.data?.workspaces ?? [])]);
    return [...[...repos].sort().map((repo) => ({ repo })), ...[...workspaces].sort().map((workspace) => ({ workspace }))];
  }, [machinesById, known, settings, stored.data]);
  // A server that cannot list them does not make a scope unknown: the page then trusts the link.
  return { scopes, checked: settings !== null && stored.isSuccess, failed: stored.isError };
}

export function MemoryPage() {
  return (
    <UnsavedGuard>
      <MemoryPageBody />
    </UnsavedGuard>
  );
}

function MemoryPageBody() {
  const store = useFeedStore();
  const settings = useFeed((s) => s.settings);
  const ready = useFeed((s) => s.ready);
  const [params, change] = useMemoryParams();
  const { scopes, checked, failed } = useScopes(settings);
  const { projects, focus, project, runsBy } = useFocusScope();
  const ordered = useMemo(() => scopesInFocus(scopes, projects, focus), [scopes, projects, focus]);
  const scope = params.scope;
  const invalid = scope !== null && !validName(scope);
  const known = scope !== null && !invalid && (failed || scopes.some((s) => sameScope(s, scope)));
  const checking = scope !== null && !invalid && !known && !checked;
  const [settingsError, setSettingsError] = useState<string | null>(null);

  useEffect(() => {
    if (settings || !ready) return;
    fetchSettings().then(store.setSettings, (err: unknown) => setSettingsError(err instanceof Error ? err.message : String(err)));
  }, [settings, ready, store]);

  // A link without a scope opens the last one chosen, else the first with memory on, else the first known; with a
  // focus, from the scopes of the focus when it has any. A scope the link or the picker names is remembered; an
  // automatic pick never is, or a pick inside a focus would overwrite the person's choice outside it.
  const autoPicked = useRef<string | null>(null);
  useEffect(() => {
    if (scope) {
      if (known && scopeKey(scope) !== autoPicked.current) rememberScope(scope);
      return;
    }
    const from = ordered.first.length > 0 ? ordered.first : scopes;
    if (from.length === 0) return;
    const stored = storedScope();
    const pick = (stored && from.find((s) => sameScope(s, stored))) ?? from.find((s) => switchedOn(settings?.memory, s)) ?? from[0];
    if (pick) {
      autoPicked.current = scopeKey(pick);
      change({ scope: pick });
    }
  }, [scope, known, scopes, ordered, settings, change]);

  const on = scope !== null && switchedOn(settings?.memory, scope);

  return (
    <Page>
      <PageHeader
        title="Memory"
        summary="Short notes that people keep for later runs of one repo or workspace. Only a person writes them."
        toolbar={
          scope && (
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
              <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2">
                {projects.length > 0 && <ProjectPicker projects={projects} focus={focus} showOther={(runsBy.get(OTHER_PROJECT) ?? 0) > 0 || focus === OTHER_PROJECT} />}
                <ScopePicker
                  scopes={scopes}
                  inFocus={focus === ALL_PROJECTS || projects.length === 0 ? null : { label: project ? `In ${isolate(project.name, 40)}` : "In no project", ...ordered }}
                  scope={known ? scope : null}
                  onChange={(next) => {
                    autoPicked.current = null;
                    rememberScope(next);
                    change({ scope: next, node: null, logNode: null, q: "", path: "", kinds: [], status: "active", review: false, mostTouched: false }, true);
                  }}
                />
                {known && <MemorySwitch scope={scope} settings={settings} on={on} />}
              </div>
              {known && <ViewSwitch value={params.view} onChange={(view) => change({ view, node: null }, true)} />}
              {known && (
                <p id="memory-switch-text" className="w-full text-body text-muted">
                  {on ? SWITCH_ON_TEXT(scope) : SWITCH_OFF_TEXT}{" "}
                  <a href={MEMORY_SETTINGS_HREF} className="link">
                    All memory switches
                  </a>
                </p>
              )}
            </div>
          )
        }
      />
      <PageBody>
        {settingsError && <Notice>Could not load the settings: {settingsError}</Notice>}
        {!scope ? (
          scopes.length === 0 && ready ? (
            <EmptyState
              title="No repo yet"
              body="Memory is kept per repo or per workspace. Repos appear here when a runner connects."
              action={
                <Button asChild variant="outline">
                  <a href={FLEET_HREF}>Open Fleet</a>
                </Button>
              }
            />
          ) : (
            <ListSkeleton rows={3} label="Loading" />
          )
        ) : checking ? (
          <ListSkeleton rows={3} label="Loading" />
        ) : !known ? (
          <NotKnown scope={scope} invalid={invalid} />
        ) : params.view === "log" ? (
          <LogView scope={scope} node={params.logNode} onNode={(id) => change({ logNode: id })} onClearNode={() => change({ logNode: null })} />
        ) : params.view === "use" ? (
          <UseView key={scopeKey(scope)} scope={scope} />
        ) : params.view === "suggestions" && on ? (
          <SuggestionsView key={scopeKey(scope)} scope={scope} openNode={(id) => change({ view: "notes", node: id }, true)} />
        ) : (
          <NotesView key={scopeKey(scope)} scope={scope} params={params} change={change} on={on} settingsKnown={settings !== null} />
        )}
      </PageBody>
    </Page>
  );
}

function NotKnown({ scope, invalid }: { scope: MemoryScopeRef; invalid: boolean }) {
  const noun = scopeNoun(scope);
  return (
    <EmptyState
      title={invalid ? `This is not a valid ${noun} name` : `No ${noun} called ${shownName(scope)} is known here`}
      body={
        <p className="[overflow-wrap:anywhere]">
          {invalid
            ? `A ${noun} name has letters, digits, _ . or -, at most 100 characters. Check the link, or choose a ${noun} above.`
            : `No runner has this ${noun}, and the server holds no memory switch, note or log line for it. Check the link, or choose a ${noun} above.`}
        </p>
      }
    />
  );
}

function ViewSwitch({ value, onChange }: { value: MemoryParams["view"]; onChange: (view: MemoryParams["view"]) => void }) {
  return (
    <ToggleGroup type="single" value={value} onValueChange={(v) => v && onChange(v as MemoryParams["view"])} aria-label="View" variant="outline" size="sm">
      {(
        [
          { id: "notes", label: "Notes" },
          { id: "suggestions", label: "Suggestions" },
          { id: "log", label: "Log" },
          { id: "use", label: "Use" },
        ] as const
      ).map((v) => (
        <ToggleGroupItem key={v.id} value={v.id}>
          {v.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

// The project select of the page changes the focus, as the switcher in the top bar does.
function ProjectPicker({ projects, focus, showOther }: { projects: readonly Project[]; focus: string; showOther: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Label htmlFor="memory-project" className="shrink-0 text-body text-muted">
        Project
      </Label>
      <NativeSelect id="memory-project" size="sm" className="h-8 max-w-56 text-body" value={focus} onChange={(e) => switchFocus(e.target.value)}>
        <NativeSelectOption value={ALL_PROJECTS}>All projects</NativeSelectOption>
        {projects.map((p) => (
          <NativeSelectOption key={p.id} value={p.id}>
            {isolate(p.name, 60)}
          </NativeSelectOption>
        ))}
        {showOther && <NativeSelectOption value={OTHER_PROJECT}>Other</NativeSelectOption>}
      </NativeSelect>
    </div>
  );
}

type FocusGroup = { label: string; first: MemoryScopeRef[]; rest: MemoryScopeRef[] };

const NONE_IN_FOCUS = "\u0001none";

function ScopeOption({ scope }: { scope: MemoryScopeRef }) {
  return <NativeSelectOption value={scopeKey(scope)}>{"repo" in scope ? scopeName(scope) : `${scopeName(scope)} (workspace)`}</NativeSelectOption>;
}

function ScopePicker({ scopes, inFocus, scope, onChange }: { scopes: readonly MemoryScopeRef[]; inFocus: FocusGroup | null; scope: MemoryScopeRef | null; onChange: (scope: MemoryScopeRef) => void }) {
  const repos = (inFocus?.rest ?? scopes).filter((s) => "repo" in s);
  const workspaces = (inFocus?.rest ?? scopes).filter((s) => "workspace" in s);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Label htmlFor="memory-scope" className="shrink-0 text-body text-muted">
        Memory of
      </Label>
      <NativeSelect
        id="memory-scope"
        size="sm"
        className="h-8 max-w-72 font-mono text-body"
        value={scope ? scopeKey(scope) : ""}
        onChange={(e) => {
          const next = scopeFromKey(e.target.value);
          if (next) onChange(next);
        }}
      >
        {!scope && (
          <NativeSelectOption value="" disabled>
            Choose one
          </NativeSelectOption>
        )}
        {inFocus && (
          <NativeSelectOptGroup label={inFocus.label}>
            {inFocus.first.length === 0 ? (
              <NativeSelectOption value={NONE_IN_FOCUS} disabled>
                None of its repos or workspaces is known here
              </NativeSelectOption>
            ) : (
              inFocus.first.map((s) => <ScopeOption key={scopeKey(s)} scope={s} />)
            )}
          </NativeSelectOptGroup>
        )}
        {(!inFocus || repos.length > 0) && (
          <NativeSelectOptGroup label={inFocus ? "Other repos" : "Repos"}>
            {repos.map((s) => (
              <NativeSelectOption key={scopeKey(s)} value={scopeKey(s)}>
                {scopeName(s)}
              </NativeSelectOption>
            ))}
          </NativeSelectOptGroup>
        )}
        {workspaces.length > 0 && (
          <NativeSelectOptGroup label={inFocus ? "Other workspaces" : "Workspaces"}>
            {workspaces.map((s) => (
              <NativeSelectOption key={scopeKey(s)} value={scopeKey(s)}>
                {`${scopeName(s)} (workspace)`}
              </NativeSelectOption>
            ))}
          </NativeSelectOptGroup>
        )}
      </NativeSelect>
    </div>
  );
}

// Saves at once: the whole settings document with this one switch changed. The server logs the change.
export function useMemorySwitch(scope: MemoryScopeRef, settings: Settings | null) {
  const store = useFeedStore();
  const client = useQueryClient();
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const set = async (enabled: boolean) => {
    if (sending.current || !settings) return;
    sending.current = true;
    setSaving(true);
    setError(null);
    try {
      store.setSettings(await saveSettings({ ...settings, memory: withSwitch(settings.memory, scope, enabled) }));
      void client.invalidateQueries({ queryKey: ["memory", scopeKey(scope)] });
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        setError("Someone saved the settings at the same time. The page loaded them again: look at the switch and try again.");
        await fetchSettings().then(store.setSettings, () => undefined);
      } else setError(err instanceof Error ? err.message : String(err));
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };
  return { saving, error, set };
}

function MemorySwitch({ scope, settings, on }: { scope: MemoryScopeRef; settings: Settings | null; on: boolean }) {
  const { saving, error, set } = useMemorySwitch(scope, settings);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Switch id="memory-switch" checked={on} disabled={saving || !settings} onCheckedChange={(next) => void set(next)} aria-describedby="memory-switch-text" />
      <Label htmlFor="memory-switch" className="shrink-0 text-body font-normal text-fg">
        {on ? "Memory on" : "Memory off"}
      </Label>
      {saving && <SpinnerIcon size={13} />}
      {error && (
        <p role="alert" className="min-w-0 text-body text-failed">
          {error}
        </p>
      )}
    </div>
  );
}

const isFilteredNotes = (p: MemoryParams) => p.kinds.length > 0 || p.status !== "active" || p.path !== "" || p.q !== "" || p.review;

function NotesView({
  scope,
  params,
  change,
  on,
  settingsKnown,
}: {
  scope: MemoryScopeRef;
  params: MemoryParams;
  change: (next: Partial<MemoryParams>, push?: boolean) => void;
  on: boolean;
  settingsKnown: boolean;
}) {
  const client = useQueryClient();
  const status = useFeed((s) => s.status);
  const now = useNow(30_000);
  const key = scopeKey(scope);
  const filters = { kinds: params.kinds, status: params.status, q: params.q, path: params.path, review: params.review, mostTouched: params.mostTouched };
  const query = useInfiniteQuery({
    queryKey: ["memory", key, "nodes", filters],
    queryFn: ({ pageParam, signal }) =>
      fetchMemoryNodes(
        scope,
        { kinds: params.kinds, ...(params.status !== "active" ? { status: params.status } : {}), ...(params.q !== "" ? { q: params.q } : {}), ...(params.path !== "" ? { path: params.path } : {}), needsReview: params.review, mostTouched: params.mostTouched, limit: MEMORY_LIMITS.pageMax, offset: pageParam },
        signal,
      ),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    // The last list of the same scope stays while a filter loads; another scope never shows it.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === key ? previous : undefined),
  });
  const pages = query.data?.pages ?? [];
  const first = pages[0];
  // Offsets shift when a note is added or deleted behind the list: a row can come twice, so it is kept once, and a
  // page whose total differs from the first one loads the list again from the start.
  const nodes = useMemo(() => {
    const seen = new Set<string>();
    return pages.flatMap((p) => p.nodes).filter((n) => !seen.has(n.id) && seen.add(n.id));
  }, [pages]);
  const moved = pages.some((p) => p.total !== first?.total);
  const total = first?.total ?? 0;
  const enabled = first?.enabled ?? on;
  const [creating, setCreating] = useState(false);
  const [superseding, setSuperseding] = useState<MemoryNode | null>(null);
  const groups = useMemo(() => noteGroups(nodes, params.mostTouched), [nodes, params.mostTouched]);
  const [created, setCreated] = useState<{ id: string; notice: string | undefined } | null>(null);
  const [flash, setFlash] = useFlash();
  const listKey = useRef<readonly unknown[]>([]);
  listKey.current = ["memory", key, "nodes", filters];
  useEffect(() => {
    if (!moved) return;
    setFlash("The notes changed on the server, so the list was loaded again from the start.");
    void client.resetQueries({ queryKey: listKey.current, exact: true });
  }, [moved, client, setFlash]);
  const [focusAfterDelete, setFocusAfterDelete] = useState<string | null>(null);
  const statusLine = useRef<HTMLParagraphElement>(null);
  const { confirm } = useUnsaved();

  // After a delete the row and the panel are gone: the focus goes to the next row, else to the status line.
  useEffect(() => {
    if (focusAfterDelete === null) return;
    const id = focusAfterDelete;
    // After the panel's own focus handling, which runs in a timer when it unmounts.
    const timer = setTimeout(() => {
      setFocusAfterDelete(null);
      const row = id === "" ? null : document.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"] a`);
      (row ?? statusLine.current)?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [focusAfterDelete]);

  const refresh = () => void client.invalidateQueries({ queryKey: ["memory", key] });
  const openNode = (id: string) => change({ node: id });

  const copy = async () => {
    const text = nodesAsMarkdown(scope, nodes, new Date().toISOString().slice(0, 10));
    const count = nodes.filter((n) => n.status === "active").length;
    if (await copyText(text)) {
      setFlash(query.hasNextPage ? `Copied the ${count} active notes shown. Show more to copy the rest.` : `Copied ${count} active ${count === 1 ? "note" : "notes"} as Markdown.`);
    } else {
      setFlash("The browser did not allow the copy.");
    }
  };

  if (first && !first.enabled) {
    return <MemoryOff scope={scope} />;
  }
  if (!first && !query.error && settingsKnown && !on && !query.isFetching) {
    return <MemoryOff scope={scope} />;
  }

  const activeShown = nodes.some((n) => n.status === "active");

  return (
    <>
      <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <NotesToolbar scope={scope} params={params} change={change} />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!activeShown} onClick={() => void copy()}>
            Copy as Markdown
          </Button>
          <Button type="button" size="sm" disabled={!enabled} onClick={() => setCreating(true)}>
            New note
          </Button>
        </div>
      </div>

      <p ref={statusLine} tabIndex={-1} role="status" className="text-body text-muted outline-none">
        {flash}
      </p>
      </div>
      {status !== "live" && first && <Sentence className="text-body text-fg [overflow-wrap:anywhere]">Reconnecting to the server. The list shows what was loaded last.</Sentence>}
      {query.error && (
        <Notice>
          Could not load the notes: {query.error.message}{" "}
          <Button type="button" variant="link" size="xs" className="h-auto px-0" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </Notice>
      )}

      {query.isPending ? (
        <ListSkeleton rows={4} label="Loading the notes" />
      ) : first?.no_search_terms ? (
        <EmptyState title="Type a word to search" body="The search looks for words made of letters or digits. This text has none, so nothing was searched." />
      ) : nodes.length === 0 && first ? (
        isFilteredNotes(params) ? (
          <EmptyState
            title="No note matches"
            body={params.status === "active" ? "Retired notes are not searched. Change the filter to see them." : "Change the search or the filter."}
            action={
              <Button type="button" variant="outline" onClick={() => change({ q: "", path: "", kinds: [], status: "active", review: false })}>
                Clear the search and the filter
              </Button>
            }
          />
        ) : (
          <EmptyState
            title={`No note in ${scopeName(scope)} yet`}
            body="Add one by hand, or use “Remember this” when you request changes or discard a run on its Evaluate page. The view Suggestions offers notes from finished runs."
            action={
              <Button type="button" onClick={() => setCreating(true)}>
                Add the first note
              </Button>
            }
          />
        )
      ) : (
        <>
          <p className="text-body text-muted" aria-live="polite">
            {total === nodes.length ? `${total} ${total === 1 ? "note" : "notes"}` : `${nodes.length} of ${total} notes shown`}
            {params.status === "active" ? ", retired notes hidden" : params.status === "retired" ? ", only retired notes" : ", active and retired"}
            {query.isFetching && !query.isFetchingNextPage ? " · loading…" : ""}
          </p>
          {groups.map((group) => (
            <Section key={group.key} title={<span>{group.title}</span>} actions={<span className="text-count text-muted tabular-nums">{group.nodes.length}</span>}>
              <ul className="divide-y divide-line border-y border-line" aria-label={group.title}>
                {group.nodes.map((n) => (
                  <NodeRow key={n.id} node={n} showKind={group.concept} scope={scope} now={now} onOpen={() => openNode(n.id)} />
                ))}
              </ul>
            </Section>
          ))}
          {query.hasNextPage && (
            <Button type="button" variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
              {query.isFetchingNextPage && <SpinnerIcon size={14} />}
              Show {Math.min(MEMORY_LIMITS.pageMax, total - nodes.length)} more
            </Button>
          )}
        </>
      )}

      {(creating || superseding !== null) && (
        <NewNoteDialog
          scope={scope}
          old={superseding}
          onClose={() =>
            confirm(() => {
              setCreating(false);
              setSuperseding(null);
            })
          }
          onCreated={(answer) => {
            setCreating(false);
            setSuperseding(null);
            setCreated({ id: answer.node.id, notice: answer.notice });
            refresh();
            openNode(answer.node.id);
          }}
        />
      )}
      {params.node && (
        <NodePanel
          key={params.node}
          scope={scope}
          nodeId={params.node}
          fromList={nodes.find((n) => n.id === params.node)}
          nodes={nodes}
          initialNotice={created?.id === params.node ? created.notice : undefined}
          onClose={() => change({ node: null })}
          onChanged={refresh}
          onDeleted={(deleted) => {
            const shown = groups.flatMap((g) => g.nodes);
            const at = shown.findIndex((n) => n.id === deleted.id);
            const next = shown[at + 1] ?? shown[at - 1];
            setFocusAfterDelete(next && next.id !== deleted.id ? next.id : "");
            change({ node: null });
            setFlash("The note was deleted. The log keeps its id and its actions.");
            refresh();
          }}
          openNode={openNode}
          onSupersede={setSuperseding}
          openLog={(id) => change({ view: "log", logNode: id, node: null }, true)}
        />
      )}
    </>
  );
}

function MemoryOff({ scope }: { scope: MemoryScopeRef }) {
  const settings = useFeed((s) => s.settings);
  const { saving, error, set } = useMemorySwitch(scope, settings);
  return (
    <>
      <EmptyState
        title={`Memory is off for ${scopeName(scope)}`}
        body={
          <>
            <p>
              Switch it on to keep notes for this {scopeNoun(scope)}. Later runs of {scopeName(scope)} may then get a small slice of them in their prompt.
            </p>
            <Sentence className="mt-2">Notes kept before it was switched off are not read while it is off, and come back when it is on again. You can delete them below without switching memory on. The log stays readable.</Sentence>
            {error && (
              <p role="alert" className="mt-2 text-failed">
                {error}
              </p>
            )}
          </>
        }
        action={
          <Button type="button" disabled={saving || !settings} onClick={() => void set(true)}>
            {saving && <SpinnerIcon size={14} />}
            Switch memory on for {scopeName(scope)}
          </Button>
        }
      />
      <HiddenNotes scope={scope} />
    </>
  );
}

// With memory off the server sends the notes without their words: a person can still delete one, for example a
// secret, without switching memory on, so no run can get it in that window.
function HiddenNotes({ scope }: { scope: MemoryScopeRef }) {
  const client = useQueryClient();
  const now = useNow(30_000);
  const key = scopeKey(scope);
  const query = useInfiniteQuery({
    queryKey: ["memory", key, "hidden"],
    queryFn: ({ pageParam, signal }) => fetchMemoryNodes(scope, { status: "all", hidden: true, limit: MEMORY_LIMITS.pageMax, offset: pageParam }, signal),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
  });
  const rows = useMemo(() => {
    const seen = new Set<string>();
    return (query.data?.pages ?? []).flatMap((p) => p.hidden ?? []).filter((n) => !seen.has(n.id) && seen.add(n.id));
  }, [query.data]);
  const total = query.data?.pages[0]?.total ?? 0;
  const [asking, setAsking] = useState<MemoryHiddenNode | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useFlash();
  const heading = useRef<HTMLHeadingElement>(null);

  const remove = async (node: MemoryHiddenNode) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    const at = rows.findIndex((n) => n.id === node.id);
    const next = rows[at + 1] ?? rows[at - 1];
    try {
      await deleteMemoryNode(scope, node.id, node.updated_at);
      forgetMemoryNode(client, node.id);
      setAsking(null);
      setFlash("The note was deleted. The log keeps its id and its actions.");
      void client.invalidateQueries({ queryKey: ["memory", key] });
      setTimeout(() => (next ? document.querySelector<HTMLElement>(`[data-hidden-id="${CSS.escape(next.id)}"] button`) : heading.current)?.focus(), 0);
    } catch (err) {
      setError(refusalText(err instanceof Error ? err.message : String(err)));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  if (query.isPending) return <ListSkeleton rows={2} label="Loading the notes kept" />;
  if (query.error) return <Notice>Could not load the notes kept: {refusalText(query.error.message)}</Notice>;
  return (
    <Section
      title={
        <span ref={heading} tabIndex={-1} className="outline-none">
          Notes kept while memory was on
        </span>
      }
      actions={<span className="text-count text-muted tabular-nums">{total}</span>}
    >
      <p role="status" className="mb-2 text-body text-muted">
        {flash ?? (rows.length === 0 ? `No note is kept for ${scopeName(scope)}.` : "Only the kind, the id and the time are shown while memory is off.")}
      </p>
      {rows.length > 0 && (
        <ul className="divide-y divide-line border-y border-line" aria-label="Notes kept while memory was on">
          {rows.map((n) => (
            <li key={n.id} data-hidden-id={n.id} className="flex min-w-0 items-center gap-3 py-2.5">
              <span className="shrink-0 text-body text-fg">{KIND_LABEL[n.kind].one}</span>
              {n.status === "retired" && <RetiredBadge />}
              <span className="min-w-0 truncate font-mono text-body text-muted">{n.id}</span>
              <time dateTime={n.updated_at} className="ml-auto shrink-0 text-count text-muted tabular-nums">
                {relativeTime(n.updated_at, now)}
              </time>
              <Button type="button" variant="ghost" size="sm" className="shrink-0 hover:text-failed" aria-label={`Delete the ${KIND_LABEL[n.kind].one.toLowerCase()} ${n.id}`} onClick={() => setAsking(n)}>
                <Trash2Icon size={14} />
                Delete…
              </Button>
            </li>
          ))}
        </ul>
      )}
      {query.hasNextPage && (
        <Button type="button" variant="outline" size="sm" className="mt-3" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {query.isFetchingNextPage && <SpinnerIcon size={14} />}
          Show more
        </Button>
      )}
      {asking && (
        <DeleteDialog
          name={
            <>
              The {KIND_LABEL[asking.kind].one.toLowerCase()} <span className="font-mono text-fg [overflow-wrap:anywhere]">{asking.id}</span>. Its words are not shown while memory is off.
            </>
          }
          active={false}
          busy={busy}
          error={error}
          conflict={null}
          onCancel={() => {
            setAsking(null);
            setError(null);
          }}
          onDelete={() => void remove(asking)}
        />
      )}
    </Section>
  );
}

const STATUS_LABEL: Record<MemoryStatusFilter, string> = { active: "Active", retired: "Retired", all: "Active and retired" };

function NotesToolbar({ scope, params, change }: { scope: MemoryScopeRef; params: MemoryParams; change: (next: Partial<MemoryParams>) => void }) {
  const [text, setText] = useState(params.q);
  const pushed = useRef(params.q);
  // Back and forward change q in the URL: the field follows.
  if (params.q !== pushed.current) {
    pushed.current = params.q;
    if (text !== params.q) setText(params.q);
  }
  useEffect(() => {
    if (text === pushed.current) return;
    const timer = setTimeout(() => {
      pushed.current = text;
      change({ q: text });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, change]);
  const toggleKind = (kind: MemoryKind) => change({ kinds: params.kinds.includes(kind) ? params.kinds.filter((k) => k !== kind) : [...params.kinds, kind] });
  const filtered = params.kinds.length > 0 || params.status !== "active" || params.path !== "" || params.review || params.mostTouched;

  return (
    <Toolbar label="Search and filter the notes" className="min-w-0 flex-1 basis-72">
      <div className="relative w-72 max-w-full min-w-40 max-sm:flex-1">
        <SearchIcon size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" aria-hidden="true" />
        <Input
          type="search"
          aria-label={`Search the notes of ${scopeName(scope)}`}
          placeholder="Search titles, text and paths"
          className="h-8 pl-8 text-body"
          value={text}
          maxLength={MEMORY_LIMITS.query}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              pushed.current = text;
              change({ q: text });
            }
          }}
        />
      </div>
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" size="sm" className={filtered ? "text-ink" : undefined}>
            Filter
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 border-line-strong p-3">
          <div role="group" aria-label="Filter the notes" className="space-y-4">
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-body text-muted">Kind</legend>
              {KIND_ORDER.map((k) => (
                <div key={k} className="flex items-center gap-2">
                  <Checkbox id={`kind-${k}`} checked={params.kinds.includes(k)} onCheckedChange={() => toggleKind(k)} />
                  <Label htmlFor={`kind-${k}`} className="text-body font-normal text-fg">
                    {KIND_LABEL[k].many}
                  </Label>
                </div>
              ))}
            </fieldset>
            <fieldset>
              <legend className="mb-1.5 text-body text-muted">Status</legend>
              <ToggleGroup type="single" value={params.status} onValueChange={(v) => v && change({ status: v as MemoryStatusFilter })} aria-label="Status" variant="outline" size="sm" className="w-full">
                {(["active", "retired", "all"] as const).map((s) => (
                  <ToggleGroupItem key={s} value={s} className="flex-1 px-2">
                    {s === "all" ? "Both" : STATUS_LABEL[s]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </fieldset>
            <StalenessFilter params={params} change={change} />
            <PathFilter value={params.path} onChange={(path) => change({ path })} />
          </div>
        </PopoverContent>
      </Popover>
      {params.kinds.map((k) => (
        <FilterChip key={k} label={`Remove the filter ${KIND_LABEL[k].many}`} onRemove={() => toggleKind(k)}>
          {KIND_LABEL[k].many}
        </FilterChip>
      ))}
      {params.status !== "active" && (
        <FilterChip label={`Remove the filter ${STATUS_LABEL[params.status]}`} onRemove={() => change({ status: "active" })}>
          {STATUS_LABEL[params.status]}
        </FilterChip>
      )}
      {params.review && (
        <FilterChip label="Remove the filter Needs review" onRemove={() => change({ review: false })}>
          Needs review
        </FilterChip>
      )}
      {params.mostTouched && (
        <FilterChip label="Remove the order Most touched first" onRemove={() => change({ mostTouched: false })}>
          Most touched first
        </FilterChip>
      )}
      {params.path !== "" && (
        <FilterChip label={`Remove the filter ${params.path}`} onRemove={() => change({ path: "" })}>
          <span className="font-mono">{params.path}</span>
        </FilterChip>
      )}
    </Toolbar>
  );
}

function StalenessFilter({ params, change }: { params: MemoryParams; change: (next: Partial<MemoryParams>) => void }) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="mb-1.5 text-body text-muted">Still true?</legend>
      <div className="flex items-center gap-2">
        <Checkbox id="filter-review" checked={params.review} onCheckedChange={(on) => change({ review: on === true })} />
        <Label htmlFor="filter-review" className="text-body font-normal text-fg">
          Needs review
        </Label>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="sort-touched" checked={params.mostTouched} onCheckedChange={(on) => change({ mostTouched: on === true })} />
        <Label htmlFor="sort-touched" className="text-body font-normal text-fg">
          Most touched first
        </Label>
      </div>
    </fieldset>
  );
}

function PathFilter({ value, onChange }: { value: string; onChange: (path: string) => void }) {
  const [text, setText] = useState(value);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onChange(text.trim());
      }}
    >
      <Label htmlFor="memory-path" className="mb-1.5 text-body text-muted">
        Path
      </Label>
      <div className="flex gap-2">
        <Input id="memory-path" className="h-8 font-mono text-body" placeholder="src/queue/" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} aria-describedby="memory-path-help" />
        <Button type="submit" variant="outline" size="sm">
          Apply
        </Button>
      </div>
      <Sentence id="memory-path-help" className="mt-1.5 text-body text-muted">
        Notes on this path, on a folder that holds it, or under it.
      </Sentence>
    </form>
  );
}

function NodeRow({ node, showKind, scope, now, onOpen }: { node: MemoryNode; showKind: boolean; scope: MemoryScopeRef; now: number; onOpen: () => void }) {
  return (
    <li className="relative isolate py-3 before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:transition-colors hover:before:bg-raised/60" data-node-id={node.id}>
      <div className="flex min-w-0 items-baseline gap-3">
        <h3 className={cn("min-w-0 flex-1 truncate text-body font-medium", node.status === "retired" ? "text-muted" : "text-fg")}>
          <a
            href={memoryHref({ scope, node: node.id })}
            onClick={(e) => {
              e.preventDefault();
              onOpen();
            }}
            aria-haspopup="dialog"
            className="rounded-sm after:absolute after:inset-0 after:content-[''] hover:text-ink focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ink"
          >
            {node.title}
          </a>
        </h3>
        <time dateTime={node.updated_at} className="shrink-0 text-count text-muted tabular-nums">
          {relativeTime(node.updated_at, now)}
        </time>
      </div>
      <div className="mt-1 flex min-w-0 items-center gap-2">
        {showKind && <span className="shrink-0 text-body text-muted">{KIND_LABEL[node.kind].one}</span>}
        {node.status === "retired" && <RetiredBadge />}
        {node.text_origin !== "person" && <OriginBadge node={node} />}
        {node.check && <CheckBadge check={node.check} />}
        {node.anchors.length > 0 ? <AnchorList anchors={node.anchors} max={3} /> : <span className="text-body text-muted">the whole {scopeNoun(scope)}</span>}
      </div>
      <StalenessLine node={node} className="mt-1" />
    </li>
  );
}

// `old`: the note that the new one supersedes. The form starts with its words and its check, and who wrote them stays the same.
function NewNoteDialog({ scope, old, onClose, onCreated }: { scope: MemoryScopeRef; old: MemoryNode | null; onClose: () => void; onCreated: (answer: MemoryNodeView) => void }) {
  // A review date that has passed is about the old note.
  const [start] = useState<NodeDraft>(() => (old ? { ...draftOf(old), reviewAfter: reviewIsDue(old) ? "" : (old.review_after ?? "") } : EMPTY_DRAFT));
  const [draft, setDraft] = useState<NodeDraft>(start);
  useDirty(JSON.stringify(draft) !== JSON.stringify(start));
  const { setDirty } = useUnsaved();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const concept = draft.concept.trim();
      const check = draftCheck(draft.kind, draft.check);
      const answer = await createMemoryNode({
          ...scope,
          kind: draft.kind,
          title: draft.title,
          body: draft.body,
          anchors: draftAnchors(draft),
          ...(concept ? { concept } : {}),
          ...(draft.reviewAfter ? { review_after: draft.reviewAfter } : {}),
          ...(old ? { supersedes: old.id, text_origin: old.text_origin } : {}),
          ...(check ? { check } : {}),
      }, old?.updated_at);
      setDirty(false);
      onCreated(answer);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <Dialog title={old ? "Supersede this note" : `New note for ${scopeName(scope)}`} onClose={onClose} wide dismissable={!busy}>
      {old && (
        <p className="mb-4 text-body text-muted">
          The new note takes the place of “<span className="text-fg [overflow-wrap:anywhere]">{old.title}</span>”. The old one is retired with the reason “superseded by” and the id of the new one, and each links to the other.{old.check && " The check of the old one is in the form below: it goes to the new note, and the old one checks nothing in later runs."}
        </p>
      )}
      <NodeForm draft={draft} onChange={setDraft} mode="create" busy={busy} error={error} onCancel={onClose} onSubmit={() => void submit()} workspace={"workspace" in scope} />
    </Dialog>
  );
}
