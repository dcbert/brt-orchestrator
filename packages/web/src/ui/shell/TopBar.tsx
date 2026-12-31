import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { UserIcon } from "lucide-react";
import { cleanText } from "../../auto-delivery/text.ts";
import { countNeedsYou } from "../../board/model.ts";
import { Logo, LogoSymbol } from "../../components/app/logo.tsx";
import { MarkCount } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { useFeed } from "../../feed/react.tsx";
import { machineHealth } from "../../fleet/health.ts";
import { queuedOnlyFor, reposWithMemory } from "../../fleet/queue.ts";
import { count } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { BOARD_HREF, FLEET_HREF, MEMORY_HREF, NEEDS_YOU_HREF, NEW_RUN_HREF, SCENE_HREF, SETTINGS_HREF, type Route } from "../../route.ts";
import { useAuth } from "../shared/useAuth.ts";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import { RunsPanel } from "./RunsPanel.tsx";
import { clock, useStaleSince } from "./StatusLine.tsx";
import { useFocusScope } from "./useProjectFocus.ts";

type PageId = "board" | "scene" | "fleet" | "memory" | "settings";

const PAGES: { id: PageId; href: string; label: string }[] = [
  { id: "board", href: BOARD_HREF, label: "Board" },
  { id: "scene", href: SCENE_HREF, label: "Scene" },
  { id: "fleet", href: FLEET_HREF, label: "Fleet" },
  { id: "memory", href: MEMORY_HREF, label: "Memory" },
  { id: "settings", href: SETTINGS_HREF, label: "Settings" },
];

// What the page links say next to their name: runs of the project in focus that wait for a person, and machines online
// and machines to look at, of the whole fleet.
function useShellCounts() {
  const runsById = useFeed((s) => s.runs);
  const machinesById = useFeed((s) => s.machines);
  const known = useFeed((s) => s.knownRepos);
  const scope = useFocusScope();
  return useMemo(() => {
    const runs = Object.values(runsById);
    const machines = Object.values(machinesById);
    const reposOf = reposWithMemory(known);
    const look = machines.filter((m) => machineHealth(m, reposOf(m), queuedOnlyFor(m, machines, runs, reposOf)).needsLook).length;
    return { needs: countNeedsYou(scope.runs), online: machines.filter((m) => m.online).length, machines: machines.length, look };
  }, [runsById, machinesById, known, scope.runs]);
}

// The top of every page: where you are, what needs you, and a new run. The page links keep their words at every
// width; on a narrow window they take a second row.
export function TopBar({ route, current }: { route: Route; current: Route["page"] }) {
  const counts = useShellCounts();
  const scope = useFocusScope();
  const [runsOpen, setRunsOpen] = useState(false);
  const runsButton = useRef<HTMLButtonElement>(null);
  const openChange = useCallback((open: boolean) => setRunsOpen(open), []);
  const hasProjects = scope.projects.length > 0;

  return (
    <header data-slot="topbar" className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 bg-floor px-6 py-2 max-sm:gap-x-2 max-sm:px-4">
      <a href="#/" className="flex shrink-0 rounded-sm" aria-label="BRT Orchestrator, home">
        <Logo className={cn("h-[30px] max-sm:h-[26px]", hasProjects && "max-md:hidden")} />
        {hasProjects && <LogoSymbol className="h-[30px] md:hidden" />}
      </a>
      {hasProjects && (
        <div className="flex min-w-0 items-center gap-1 max-sm:flex-1">
          <ProjectSwitcher />
          {scope.needsElsewhere > 0 && (
            <a href={NEEDS_YOU_HREF} className="shrink-0 rounded-sm px-1 text-body text-muted hover:text-ink hover:underline max-md:hidden">
              +{count(scope.needsElsewhere)} elsewhere
              <span className="sr-only">: {scope.needsElsewhere === 1 ? "needs" : "need"} you in other projects</span>
            </a>
          )}
        </div>
      )}
      {/* The connection state stands beside the links and takes its own row on a phone, so it pushes nothing away. */}
      <div className={cn("flex min-w-0 flex-1 flex-wrap items-center", hasProjects ? "max-xl:order-last max-xl:basis-full" : "max-lg:order-last max-lg:basis-full")}>
        <nav aria-label="Pages">
          <ul className={cn("flex flex-wrap items-center gap-x-1", hasProjects ? "max-xl:-mx-3" : "max-lg:-mx-3", "max-sm:-mx-1.5 max-sm:gap-x-0")}>
            {PAGES.map((p) => (
              <li key={p.id}>
                <a
                  href={p.href}
                  aria-current={current === p.id ? "page" : undefined}
                  className={cn("flex h-9 items-center gap-2 rounded-md px-3 text-body hover:bg-hover max-sm:gap-1.5 max-sm:px-1.5", current === p.id ? "font-extrabold text-ink" : "font-medium text-fg")}
                >
                  {p.label}
                  <PageMeta id={p.id} counts={counts} />
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <ConnectionState />
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2 max-sm:gap-1">
        <Button ref={runsButton} type="button" variant="ghost" className="max-sm:px-2" aria-expanded={runsOpen} aria-haspopup="dialog" onClick={() => setRunsOpen(true)}>
          Runs
        </Button>
        <Button asChild variant="outline" className="max-sm:px-3">
          <a href={NEW_RUN_HREF} aria-current={route.page === "new" ? "page" : undefined}>
            New run
          </a>
        </Button>
        <Account />
      </div>
      <RunsPanel route={route} open={runsOpen} onOpenChange={openChange} opener={runsButton} />
    </header>
  );
}

function PageMeta({ id, counts }: { id: PageId; counts: ReturnType<typeof useShellCounts> }): ReactNode {
  if (id === "board") return counts.needs > 0 ? <MarkCount kind="need" n={count(counts.needs)} words={counts.needs === 1 ? "needs you" : "need you"} /> : null;
  if (id !== "fleet" || counts.machines === 0) return null;
  return (
    <>
      {counts.look > 0 && <MarkCount kind="need" n={count(counts.look)} words={counts.look === 1 ? "machine needs a look," : "machines need a look,"} />}
      <span className="sr-only">
        {counts.online} of {counts.machines} online
      </span>
    </>
  );
}

// Live is the normal state, so only a screen reader hears it. Everything on the page is as of the last frame while the
// feed is down, so that is said on every page.
function ConnectionState() {
  const status = useFeed((s) => s.status);
  const fresh = useFeed((s) => s.status === "live" && s.ready);
  const hasSnapshot = useFeed((s) => s.snapshots > 0);
  const since = useStaleSince(fresh);
  const text = status === "live" ? "Live" : status === "connecting" ? "Connecting" : hasSnapshot && since !== null ? `Reconnecting, as of ${clock(since)}` : "Reconnecting";
  return (
    <span role="status" className={cn("text-body text-fg tabular-nums", status === "live" ? "sr-only" : "ml-auto px-1 max-sm:ml-0 max-sm:px-0 max-sm:pb-1")} data-testid="connection">
      {text}
    </span>
  );
}

function Account() {
  const auth = useAuth();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!auth.required) return null;
  const logOut = () => {
    setPending(true);
    setError(null);
    auth.logout().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
    });
  };
  const name = auth.user ? cleanText(auth.user.name) : null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" className="px-2" aria-label={name ? `Account: ${name}` : "Account"}>
          <UserIcon aria-hidden="true" />
          {name && <bdi className="max-w-32 truncate max-xl:hidden">{name}</bdi>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 space-y-3 p-4">
        {auth.user && (
          <p className="text-body break-words text-muted">
            {/* The id too: two names can look the same. */}
            Logged in as <span className="text-fg">{`${auth.user.name} (${auth.user.id})`}</span>
          </p>
        )}
        <Button type="button" variant="outline" className="w-full" onClick={logOut} disabled={pending}>
          Log out
        </Button>
        {error && (
          <MarkedLine kind="failed" role="alert">
            {error}
          </MarkedLine>
        )}
      </PopoverContent>
    </Popover>
  );
}
