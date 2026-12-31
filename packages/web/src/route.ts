import type { Run } from "@brt/protocol";
import { useEffect, useState, useSyncExternalStore } from "react";
import { holdNavigation } from "./navigation-guard.ts";

// evaluate, gates and review exist only for ticket runs, and prepare not for a session of a terminal.
export const RUN_TABS = ["evaluate", "transcript", "gates", "denials", "stats", "graph", "scene", "prepare", "review"] as const;
export type RunTab = (typeof RUN_TABS)[number];

export type RunViewState = { tab: RunTab; node: string | null };

// "home" is the landing page: the fleet scene or the board, see landing.ts.
export type Route =
  | { page: "home" }
  | { page: "new" }
  | { page: "fleet" }
  | { page: "board" }
  | { page: "scene" }
  | { page: "settings" }
  | { page: "memory" }
  | { page: "needs-you" }
  | ({ page: "run"; runId: string } & RunViewState);

const isTab = (v: string | null): v is RunTab => (RUN_TABS as readonly string[]).includes(v ?? "");

export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, "");
  const bare = path.split("?", 1)[0];
  if (bare === "/new") return { page: "new" };
  if (bare === "/fleet") return { page: "fleet" };
  if (bare === "/board") return { page: "board" };
  if (bare === "/scene") return { page: "scene" };
  if (bare === "/settings") return { page: "settings" };
  if (bare === "/memory" || bare?.startsWith("/memory/")) return { page: "memory" };
  if (bare === "/needs-you") return { page: "needs-you" };
  const match = /^\/runs\/([^/?]+)(?:\?(.*))?$/.exec(path);
  if (match?.[1]) {
    const params = new URLSearchParams(match[2] ?? "");
    const tab = params.get("tab");
    const node = params.get("node");
    let runId: string;
    try {
      runId = decodeURIComponent(match[1]);
    } catch {
      return { page: "home" };
    }
    return { page: "run", runId, tab: isTab(tab) ? tab : "transcript", node: node || null };
  }
  return { page: "home" };
}

export function runHref(runId: string, view: Partial<RunViewState> = {}): string {
  const params = new URLSearchParams();
  if (view.tab && view.tab !== "transcript") params.set("tab", view.tab);
  if (view.node) params.set("node", view.node);
  const query = params.toString();
  return `#/runs/${encodeURIComponent(runId)}${query ? `?${query}` : ""}`;
}

// Always names the tab, also the transcript: a ticket run without a tab opens on its default tab.
export function runTabHref(runId: string, tab: RunTab, node: string | null = null): string {
  const params = new URLSearchParams({ tab });
  if (node) params.set("node", node);
  return `#/runs/${encodeURIComponent(runId)}?${params.toString()}`;
}

export const hasTabParam = (hash: string): boolean => /[?&]tab=/.test(hash);

// The same run with another tab or node, keeping what is not given.
export function runViewHref(hash: string, change: Partial<RunViewState>): string | null {
  const route = parseRoute(hash);
  if (route.page !== "run") return null;
  return runHref(route.runId, { tab: change.tab ?? route.tab, node: change.node === undefined ? route.node : change.node });
}

export const NEW_RUN_HREF = "#/new";

// New run with the ticket of a run filled in, and with `of`, the id of that run, as its follow-up run. The names differ
// from the ones of the run filter, which shares the hash.
export const followUpHref = (run: Pick<Run, "repo" | "ticket" | "project">, of?: string): string =>
  `${NEW_RUN_HREF}?${new URLSearchParams({ ...(run.ticket === undefined ? {} : { ticket: run.ticket.key ?? String(run.ticket.number) }), ticket_repo: run.repo, ...(run.project === undefined ? {} : { ticket_project: run.project }), ...(of === undefined ? {} : { follow_up: of }) }).toString()}`;

export function followUpOf(hash: string): { repo: string; issue: string; project: string | null; run: string | null } | null {
  if (parseRoute(hash).page !== "new" || !hash.includes("?")) return null;
  const params = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
  const repo = params.get("ticket_repo");
  return repo === null || repo === "" ? null : { repo, issue: params.get("ticket") ?? "", project: params.get("ticket_project"), run: params.get("follow_up") };
}

export const FLEET_HREF = "#/fleet";
export const BOARD_HREF = "#/board";
export const SCENE_HREF = "#/scene";
export const SETTINGS_HREF = "#/settings";
export const MEMORY_HREF = "#/memory";
// Every run that waits for a person, in every project.
export const NEEDS_YOU_HREF = "#/needs-you";
// The memory switches of Settings: the page scrolls to them.
export const MEMORY_SETTINGS_HREF = "#/settings?section=memory";
export const AUTO_DELIVERY_SETTINGS_HREF = "#/settings?section=auto-delivery";
// The limit field of one repo.
export const repoLimitHref = (repo: string): string => `#/settings?${new URLSearchParams({ section: "repo-limits", limit_of: repo }).toString()}`;
// The Fleet page with the slot limit of one machine open. "machine" is a name of the run filter, which shares the hash.
export const slotLimitHref = (machineId: string): string => `${FLEET_HREF}?${new URLSearchParams({ slot_limit: machineId }).toString()}`;

// The Fleet page with only the machines that have the repo, or the workspace, of a run that waits for one of them.
export const machinesOfHref = (run: Pick<Run, "repo" | "workspace">): string => `${FLEET_HREF}?${new URLSearchParams(run.workspace === undefined ? { with_repo: run.repo } : { with_workspace: run.workspace }).toString()}`;
// The Fleet page with the panel of a draining machine open, at the button that resumes it.
export const resumeHref = (machineId: string): string => `${FLEET_HREF}?${new URLSearchParams({ resume: machineId }).toString()}`;

const onHash = (changed: () => void) => {
  window.addEventListener("hashchange", changed);
  return () => window.removeEventListener("hashchange", changed);
};
// The address, for a page whose links change only its own query.
export const useHash = (): string => useSyncExternalStore(onHash, () => window.location.hash);

export const hashParam = (hash: string, name: string): string | null => (hash.includes("?") ? new URLSearchParams(hash.slice(hash.indexOf("?") + 1)).get(name) : null);

export function navigate(href: string) {
  if (holdNavigation(href)) return;
  window.location.hash = href;
}

// For a change that should not fill the back history, such as selecting another node.
export function replaceHash(href: string) {
  href ||= "#/";
  if (window.location.hash === href) return;
  window.history.replaceState(window.history.state, "", href);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
