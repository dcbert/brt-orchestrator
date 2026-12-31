import type { Project } from "@brt/protocol";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useFeed } from "../../feed/react.tsx";
import {
  ALL_PROJECTS,
  focusScope,
  forgetFocus,
  knownFocus,
  projectParam,
  rememberFocus,
  storedFocus,
  syncFocus,
  withoutProject,
  withProject,
  type FocusScope,
} from "../../projects/focus.ts";
import { navigate, replaceHash } from "../../route.ts";

const NONE: readonly Project[] = [];

// The focus of this page. Another tab can change the stored one; a link that drops `project=` keeps this one.
let current: string | null = storedFocus();
let missing: string | null = null;
// The names of the projects this page has seen, so a project deleted while the page is open is named by its name.
const lastNames = new Map<string, string>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("hashchange", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("hashchange", listener);
  };
}

export interface ProjectFocus {
  // Empty: no project in Settings, and nothing of the focus shows.
  projects: readonly Project[];
  focus: string;
  // The project in focus; null for "All projects" and "Other".
  project: Project | null;
  // The id of a deep link or a remembered focus that names no project now.
  missing: string | null;
  // Its name when this page saw the project before it was deleted.
  missingName: string | null;
}

export function useProjectFocus(): ProjectFocus {
  const projects = useFeed((s) => s.settings?.projects) ?? NONE;
  const hash = useSyncExternalStore(subscribe, () => window.location.hash);
  const gone = useSyncExternalStore(subscribe, () => missing);
  return useMemo(() => {
    if (projects.length === 0) return { projects, focus: ALL_PROJECTS, project: null, missing: null, missingName: null };
    const named = projectParam(hash);
    const focus = named !== null && knownFocus(named, projects) ? named : current !== null && knownFocus(current, projects) ? current : ALL_PROJECTS;
    return { projects, focus, project: projects.find((p) => p.id === focus) ?? null, missing: gone, missingName: gone === null ? null : (lastNames.get(gone) ?? null) };
  }, [projects, hash, gone]);
}

// The runs inside the focus and the counts of the switcher, from one selector.
export function useFocusScope(): FocusScope & ProjectFocus {
  const focus = useProjectFocus();
  const runs = useFeed((s) => s.runs);
  return useMemo(() => ({ ...focus, ...focusScope(Object.values(runs), focus.projects, focus.focus) }), [focus, runs]);
}

// Once, in the shell: keeps `project=` in every history entry and remembers the focus in this browser.
export function useProjectFocusSync() {
  const loaded = useFeed((s) => s.settings !== null);
  const projects = useFeed((s) => s.settings?.projects) ?? NONE;
  useEffect(() => {
    if (!loaded) return;
    if (projects.length === 0) {
      // The last project was deleted: nothing of the focus is left behind for projects made later.
      const clean = () => {
        if (projectParam(window.location.hash) !== null) replaceHash(withoutProject(window.location.hash));
      };
      if (current !== null || storedFocus() !== null) forgetFocus();
      current = null;
      if (missing !== null) {
        missing = null;
        emit();
      }
      clean();
      window.addEventListener("hashchange", clean);
      return () => window.removeEventListener("hashchange", clean);
    }
    for (const p of projects) lastNames.set(p.id, p.name);
    const sync = () => {
      const next = syncFocus(window.location.hash, projects, current);
      const wasMissing = missing;
      if (next.missing !== null) missing = next.missing;
      else if (next.focus !== ALL_PROJECTS) missing = null;
      if (current !== next.focus) {
        current = next.focus;
        // A link with an unknown id does not replace the remembered focus; a remembered project that is gone does.
        if (next.missing === null || next.missing === storedFocus()) rememberFocus(next.focus);
      }
      if (next.replace !== null) replaceHash(next.replace);
      if (wasMissing !== missing) emit();
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [loaded, projects]);
}

// A change of focus is a navigation: Back returns to the focus before. An entry without `project=` first gets the
// current focus, so Back finds it also after the first switch.
export function switchFocus(next: string, href?: string) {
  const here = window.location.hash;
  if (projectParam(here) === null) replaceHash(withProject(here, current ?? ALL_PROJECTS));
  if (missing !== null) {
    missing = null;
    emit();
  }
  navigate(withProject(href ?? window.location.hash, next));
}

export function dismissMissingFocus() {
  missing = null;
  emit();
}

// For tests: the module keeps the focus of the page.
export function resetProjectFocus(stored: string | null = null) {
  current = stored;
  missing = null;
}
