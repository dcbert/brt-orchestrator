import { OTHER_PROJECT, type Project } from "@brt/protocol";
import { useSyncExternalStore } from "react";

// The projects whose browser notifications this browser does not show. Their runs still count everywhere.
export const MUTE_KEY = "brt.mute";

const listeners = new Set<() => void>();

function storedIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(MUTE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

// The ids that name a project now. An id of a deleted project is ignored (ids are never used again) and dropped at
// the next change; "other" is never muted, so a repo that is in no project is never silent.
export function mutedProjects(projects: readonly Pick<Project, "id">[] | undefined): Set<string> {
  const known = new Set((projects ?? []).map((p) => p.id));
  return new Set(storedIds().filter((id) => id !== OTHER_PROJECT && known.has(id)));
}

// False when the browser's storage is blocked: nothing changed.
export function setProjectMuted(id: string, muted: boolean, projects: readonly Pick<Project, "id">[]): boolean {
  const next = mutedProjects(projects);
  if (muted && id !== OTHER_PROJECT) next.add(id);
  else next.delete(id);
  try {
    if (next.size === 0) localStorage.removeItem(MUTE_KEY);
    else localStorage.setItem(MUTE_KEY, JSON.stringify([...next]));
  } catch {
    return false;
  } finally {
    listeners.forEach((l) => l());
  }
  return true;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function snapshot(): string {
  try {
    return localStorage.getItem(MUTE_KEY) ?? "";
  } catch {
    return "";
  }
}

// Follows a change in this page and in another tab of the same browser.
export function useMutedProjects(projects: readonly Pick<Project, "id">[]): Set<string> {
  useSyncExternalStore(subscribe, snapshot);
  return mutedProjects(projects);
}
