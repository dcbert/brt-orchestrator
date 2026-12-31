// The repo of the last run that this browser started: New run opens on it.
const KEY = "brt.newRun.repo";

export function lastRepo(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function rememberRepo(repo: string): void {
  try {
    localStorage.setItem(KEY, repo);
  } catch {
    // Without storage the person picks the repo each time.
  }
}

export function forgetRepo(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Blocked storage holds nothing.
  }
}
