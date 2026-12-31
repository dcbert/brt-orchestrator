import { useSyncExternalStore } from "react";
import { useMediaQuery } from "./ui/shared/useMediaQuery.ts";

export const CALM_KEY = "brt.calm";
export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

const listeners = new Set<() => void>();

export function calmEnabled(): boolean {
  try {
    return localStorage.getItem(CALM_KEY) === "1";
  } catch {
    return false;
  }
}

let calm = calmEnabled();

// Calm mode is a choice of this browser. `data-calm` on <html> turns the same animations off as reduced motion.
export function applyCalm(on = calmEnabled()) {
  if (typeof document === "undefined") return;
  if (on) document.documentElement.setAttribute("data-calm", "");
  else document.documentElement.removeAttribute("data-calm");
}

export function setCalm(on: boolean) {
  try {
    if (on) localStorage.setItem(CALM_KEY, "1");
    else localStorage.removeItem(CALM_KEY);
  } catch {
    // Storage can be blocked; the choice then lasts for this page only.
  }
  calm = on;
  applyCalm(on);
  for (const l of listeners) l();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useCalm(): boolean {
  return useSyncExternalStore(subscribe, () => calm);
}

// True when nothing may move: calm mode is on or the browser asks for reduced motion.
export function useQuiet(): boolean {
  const reduced = useMediaQuery(REDUCED_MOTION, false);
  return useCalm() || reduced;
}

// The stage light: one pass of LIGHT_MS per reported activity, at most one per LIGHT_EVERY_MS on one element
// (0.4 per second, far below the three flashes per second of WCAG 2.3.1), and at most MAX_LIGHTS at once on the page.
export const LIGHT_MS = 1200;
export const LIGHT_EVERY_MS = 2500;
export const MAX_LIGHTS = 6;

let lit = 0;

export function takeLight(): boolean {
  if (lit >= MAX_LIGHTS) return false;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
  lit += 1;
  return true;
}

export function giveLight() {
  lit = Math.max(0, lit - 1);
}

export function litCount(): number {
  return lit;
}
