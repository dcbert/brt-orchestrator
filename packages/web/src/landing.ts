export const LANDING_KEY = "brt.landing";

export type Landing = "board" | "scene";

// The board is the landing page: it names every run that needs you with its reason. The scene is a choice
// the person makes with the switch, and it needs WebGL. `reducedMotion` stays for callers; it no longer changes the default.
export function chooseLanding({ stored, webgl }: { stored: string | null; webgl: boolean; reducedMotion?: boolean }): Landing {
  if (!webgl) return "board";
  return stored === "scene" ? "scene" : "board";
}

export function storedLanding(): string | null {
  try {
    return localStorage.getItem(LANDING_KEY);
  } catch {
    return null;
  }
}

export function rememberLanding(choice: Landing) {
  try {
    localStorage.setItem(LANDING_KEY, choice);
  } catch {
    // Storage can be blocked; the choice then lasts for this page only.
  }
}
