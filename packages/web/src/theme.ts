import { useSyncExternalStore } from "react";

export const THEME_KEY = "brt.theme";
export const DARK_SYSTEM = "(prefers-color-scheme: dark)";

export type ThemeChoice = "light" | "dark" | "system";
export type Theme = "light" | "dark";

const listeners = new Set<() => void>();

// "system" is not stored: a browser without a choice follows its system.
export function themeChoice(): ThemeChoice {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

let choice = themeChoice();

const systemIsDark = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(DARK_SYSTEM).matches;

export const themeOf = (c: ThemeChoice): Theme => (c === "system" ? (systemIsDark() ? "dark" : "light") : c);

// The class `dark` on <html> holds all colours (styles.css). public/theme.js sets it first, before this file loads.
export function applyTheme() {
  if (typeof document !== "undefined") document.documentElement.classList.toggle("dark", themeOf(choice) === "dark");
  for (const l of listeners) l();
}

export function setTheme(next: ThemeChoice) {
  try {
    if (next === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, next);
  } catch {
    // Storage can be blocked; the choice then lasts for this page only.
  }
  choice = next;
  applyTheme();
}

// Applies the theme and follows the system and the other tabs of this browser.
export function watchTheme(): () => void {
  applyTheme();
  const media = typeof window.matchMedia === "function" ? window.matchMedia(DARK_SYSTEM) : null;
  const onStorage = (e: StorageEvent) => {
    if (e.key !== THEME_KEY && e.key !== null) return;
    choice = themeChoice();
    applyTheme();
  };
  media?.addEventListener("change", applyTheme);
  window.addEventListener("storage", onStorage);
  return () => {
    media?.removeEventListener("change", applyTheme);
    window.removeEventListener("storage", onStorage);
  };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, () => choice);
}

