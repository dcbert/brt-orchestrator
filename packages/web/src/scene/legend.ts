// A scene legend covers part of the picture, so it is closed until the person opens it.
export function readLegendOpen(key: string): boolean {
  try {
    return localStorage.getItem(key) === "open";
  } catch {
    return false;
  }
}

export function storeLegendOpen(key: string, open: boolean) {
  try {
    localStorage.setItem(key, open ? "open" : "closed");
  } catch {
    // Storage can be blocked; the legend then starts closed on the next visit.
  }
}
