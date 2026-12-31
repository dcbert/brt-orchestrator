// Holds a hash change while a page has typed text that is not saved, without rewriting the history. Each history
// entry carries its index in `history.state`, so Back, Forward and a typed hash can be undone with `history.go` and
// done again later. The listeners are added when this module loads, before any of the app's: a held change stops
// there, so no page reads the hash it would have moved to. A link of the app and `navigate` ask before the hash
// changes, so a refused one leaves the history as it was.
//
// The rule above all: this may fail to hold a change, but it never leaves the app unable to route. Whenever the
// history does not do what was expected (several Backs at once, an entry of unknown position, an undo that does not
// arrive), it gives up holding and lets the app show the hash in the address bar.

// true: the change is held; `go` makes it happen later.
export type NavigationGuard = (from: string, to: string, go: () => void) => boolean;

export interface NavigationEnv {
  history: Pick<History, "state" | "go" | "replaceState">;
  location: Pick<Location, "hash">;
  addEventListener: (type: "popstate" | "hashchange", listener: (event: Event) => void) => void;
  dispatchHashChange: () => void;
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
}

// How long an undo or an allowed change may take to arrive before the module gives up on it.
export const SETTLE_MS = 1_500;

const KEY = "brtIndex";

export function createNavigationGuard(env: NavigationEnv) {
  let guard: NavigationGuard | null = null;
  let onGiveUp: (() => void) | null = null;
  let index = 0;
  let shown = "";
  // An undo in flight: the entry it goes back to, and the held entry whose own late events change nothing. then: the
  // person already chose to go on. A `history.go` before the undo arrives would count from the held entry.
  let undo: { to: number; held: number; heldHash: string; timer: unknown; then?: () => void } | null = null;
  // A change the person chose to make after all: only this one passes the guard.
  let allowed: { at: number; hash: string; timer: unknown } | null = null;
  let resyncing = false;

  const indexOf = (state: unknown): number | undefined => {
    const value = typeof state === "object" && state !== null ? (state as Record<string, unknown>)[KEY] : undefined;
    return typeof value === "number" ? value : undefined;
  };
  const stamp = (at: number) => {
    const state: unknown = env.history.state;
    env.history.replaceState({ ...(typeof state === "object" && state !== null ? state : {}), [KEY]: at }, "");
  };
  // The hash of the app's first entry can be empty: going to it means the home page.
  const hashOf = (hash: string) => hash || "#/";

  const clearUndo = () => {
    if (undo) env.clearTimeout(undo.timer);
    undo = null;
  };
  const clearAllowed = () => {
    if (allowed) env.clearTimeout(allowed.timer);
    allowed = null;
  };
  const accept = (at: number, hash: string) => {
    index = at;
    shown = hash;
  };

  // Lets the app show the entry it is on, whatever happened before.
  const giveUp = () => {
    clearUndo();
    clearAllowed();
    onGiveUp?.();
    const at = indexOf(env.history.state) ?? index;
    const hash = env.location.hash;
    if (at === index && hash === shown) return;
    accept(at, hash);
    resyncing = true;
    try {
      env.dispatchHashChange();
    } finally {
      resyncing = false;
    }
  };

  const replaceHashTo = (href: string) => {
    env.history.replaceState(env.history.state, "", href);
    env.dispatchHashChange();
  };

  function onNavigation(event: Event): void {
    if (resyncing) return;
    if (indexOf(env.history.state) === undefined) {
      // An entry the browser made (a typed hash, `location.hash =`) is new, also when it dropped the entries ahead and
      // the length stayed the same. The app's replaceHash keeps the stamp, or sends its own untrusted event: same
      // position. A `location.replace` (the app has none) is taken as a new entry, and its undo gives up.
      stamp(event.isTrusted ? index + 1 : index);
    }
    const at = indexOf(env.history.state) ?? index;
    const hash = env.location.hash;

    if (undo) {
      if (at === undo.to && hash === shown) {
        const { then } = undo;
        clearUndo();
        event.stopImmediatePropagation();
        then?.();
        return;
      }
      if (at === undo.held && hash === undo.heldHash) {
        event.stopImmediatePropagation();
        return;
      }
      // The history moved somewhere else as well: the app follows it.
      clearUndo();
      onGiveUp?.();
      accept(at, hash);
      return;
    }
    if (hash === shown && at === index) return;

    if (allowed) {
      const expected = allowed.at === at && allowed.hash === hash;
      clearAllowed();
      if (expected) {
        accept(at, hash);
        return;
      }
    }
    if (guard) {
      const delta = at - index;
      const from = shown;
      const go = () => {
        if (undo) {
          undo.then = go;
          return;
        }
        clearAllowed();
        allowed = { at: index + delta, hash, timer: env.setTimeout(clearAllowed, SETTLE_MS) };
        if (delta !== 0) env.history.go(delta);
        else replaceHashTo(hashOf(hash));
      };
      if (guard(from, hash, go)) {
        event.stopImmediatePropagation();
        if (delta !== 0) {
          undo = { to: index, held: at, heldHash: hash, timer: env.setTimeout(giveUp, SETTLE_MS) };
          env.history.go(-delta);
        } else {
          env.history.replaceState(env.history.state, "", hashOf(from));
        }
        return;
      }
    }
    accept(at, hash);
  }

  index = indexOf(env.history.state) ?? 0;
  if (indexOf(env.history.state) === undefined) stamp(0);
  shown = env.location.hash;
  env.addEventListener("popstate", onNavigation);
  env.addEventListener("hashchange", onNavigation);

  return {
    // One guard at a time. It starts from the entry shown now. `giveUpListener` hears when a held change could not be
    // held, so a question about it can close.
    set(next: NavigationGuard | null, giveUpListener: (() => void) | null = null): void {
      guard = next;
      onGiveUp = next ? giveUpListener : null;
      clearUndo();
      clearAllowed();
      if (next) {
        if (indexOf(env.history.state) === undefined) stamp(index);
        accept(indexOf(env.history.state) ?? index, env.location.hash);
      }
    },
    // A change to `to` that the app is about to make with `start`, which adds one entry. true: held, and `start` runs
    // only if the person goes on.
    hold(to: string, start: () => void): boolean {
      if (!guard || undo || to === env.location.hash) return false;
      const go = () => {
        clearAllowed();
        allowed = { at: index + 1, hash: to, timer: env.setTimeout(clearAllowed, SETTLE_MS) };
        start();
      };
      return guard(shown, to, go);
    },
  };
}

const browserGuard =
  typeof window === "undefined"
    ? null
    : createNavigationGuard({
        history: window.history,
        location: window.location,
        addEventListener: (type, listener) => window.addEventListener(type, listener),
        dispatchHashChange: () => window.dispatchEvent(new HashChangeEvent("hashchange")),
        setTimeout: (run, ms) => window.setTimeout(run, ms),
        clearTimeout: (timer) => window.clearTimeout(timer as number),
      });

export function setNavigationGuard(next: NavigationGuard | null, giveUp: (() => void) | null = null): void {
  browserGuard?.set(next, giveUp);
}

// true: a guard holds the change to `href`, and the caller must not make it.
export function holdNavigation(href: string): boolean {
  if (!browserGuard) return false;
  const to = new URL(href || "#/", window.location.href).hash;
  return browserGuard.hold(to, () => {
    window.location.hash = to;
  });
}

// After the app's own handlers: a link they already handled is left alone.
if (typeof window !== "undefined") {
  window.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!(link instanceof HTMLAnchorElement) || (link.target !== "" && link.target !== "_self") || link.hasAttribute("download")) return;
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#") && holdNavigation(href)) e.preventDefault();
  });
}
