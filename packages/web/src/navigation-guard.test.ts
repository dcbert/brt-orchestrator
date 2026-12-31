import { describe, expect, it, vi } from "vitest";
import { SETTLE_MS, createNavigationGuard } from "./navigation-guard.ts";

// A history with entries, traversals as later tasks and an "app" listener added after the module's, like a browser.
// It shows what jsdom cannot: several traversals queued in one task, an undo that never arrives, a replace.
function fakeBrowser(start: string) {
  const entries: { hash: string; state: unknown }[] = [{ hash: start, state: null }];
  let pos = 0;
  const tasks: (() => void)[] = [];
  const timers: { at: number; run: () => void; id: number }[] = [];
  let now = 0;
  let nextTimer = 1;
  const listeners: ((event: Event) => void)[] = [];
  const current = () => {
    const entry = entries[pos];
    if (!entry) throw new Error("no entry");
    return entry;
  };
  const app = { shown: start, routed: 0 };
  const fire = (type: string, trusted: boolean) => {
    let stopped = false;
    const event = { type, isTrusted: trusted, stopImmediatePropagation: () => (stopped = true) } as unknown as Event;
    for (const listener of listeners) {
      listener(event);
      if (stopped) return;
    }
    if (type === "hashchange" && app.shown !== current().hash) {
      app.shown = current().hash;
      app.routed++;
    }
  };
  const navigated = () => {
    fire("popstate", true);
    fire("hashchange", true);
  };
  const history = {
    get state() {
      return current().state;
    },
    get length() {
      return entries.length;
    },
    go: vi.fn((delta: number) => {
      tasks.push(() => {
        const to = Math.max(0, Math.min(entries.length - 1, pos + delta));
        if (to === pos) return;
        pos = to;
        navigated();
      });
    }),
    replaceState: (state: unknown, _title: string, url?: string | URL | null) => {
      entries[pos] = { hash: url == null ? current().hash : String(url), state };
    },
  };
  const guard = createNavigationGuard({
    history: history as unknown as History,
    location: {
      get hash() {
        return current().hash;
      },
    } as Location,
    addEventListener: (_type, listener) => {
      if (!listeners.includes(listener)) listeners.push(listener);
    },
    dispatchHashChange: () => fire("hashchange", false),
    setTimeout: (run, ms) => {
      const id = nextTimer++;
      timers.push({ at: now + ms, run, id });
      return id;
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  return {
    guard,
    history,
    app,
    hash: () => current().hash,
    entries: () => entries.map((e) => e.hash),
    // A link or `location.hash =`: a new entry, forward entries dropped.
    push(hash: string) {
      entries.splice(pos + 1);
      entries.push({ hash, state: null });
      pos++;
      navigated();
    },
    // `location.replace`: the same entry, without its stamp.
    replace(hash: string) {
      entries[pos] = { hash, state: null };
      navigated();
    },
    back: () => history.go(-1),
    forward: () => history.go(1),
    // Runs the queued traversals, as the browser does after the current task.
    settle() {
      for (let task = tasks.shift(); task; task = tasks.shift()) task();
    },
    advance(ms: number) {
      now += ms;
      for (const t of [...timers].sort((a, b) => a.at - b.at)) {
        if (t.at <= now && timers.includes(t)) {
          timers.splice(timers.indexOf(t), 1);
          t.run();
        }
      }
    },
  };
}

// The question the page would ask: holds every change, and keeps the last go to run on "Drop the text".
function holdAll(b: ReturnType<typeof fakeBrowser>) {
  const asked: (() => void)[] = [];
  const gaveUp = vi.fn();
  b.guard.set((_from, _to, go) => {
    asked.push(go);
    return true;
  }, gaveUp);
  return { asked, gaveUp };
}

const agree = (b: ReturnType<typeof fakeBrowser>) => expect(b.app.shown).toBe(b.hash());

describe("navigation guard", () => {
  it("holds a Back with a step forward, never shows the target, and goes there on Drop", () => {
    const b = fakeBrowser("#/settings");
    b.push("#/memory");
    const { asked } = holdAll(b);
    b.back();
    b.settle();
    expect(b.hash()).toBe("#/memory");
    expect(b.app.routed).toBe(1);
    expect(b.history.go).toHaveBeenLastCalledWith(1);
    expect(b.entries()).toEqual(["#/settings", "#/memory"]);
    asked.at(-1)?.();
    b.settle();
    expect(b.hash()).toBe("#/settings");
    agree(b);
  });

  it("gives up and lets the app follow when two Backs come in one task", () => {
    const b = fakeBrowser("#/board");
    b.push("#/fleet");
    b.push("#/settings");
    b.push("#/memory");
    const { gaveUp } = holdAll(b);
    b.back();
    b.back();
    b.settle();
    expect(gaveUp).toHaveBeenCalled();
    b.settle();
    b.advance(SETTLE_MS);
    agree(b);
    b.guard.set(null);
    b.push("#/new");
    expect(b.app.shown).toBe("#/new");
  });

  it("gives up after a timeout when the undo never arrives, and the app shows the real entry", () => {
    const b = fakeBrowser("#/settings");
    b.push("#/memory");
    const { gaveUp } = holdAll(b);
    b.back();
    b.history.go.mockImplementationOnce(() => undefined);
    b.settle();
    expect(b.hash()).toBe("#/settings");
    expect(b.app.shown).toBe("#/memory");
    b.advance(SETTLE_MS);
    expect(gaveUp).toHaveBeenCalled();
    agree(b);
  });

  it("shows the target when the person chose to go on and the undo never arrives", () => {
    const b = fakeBrowser("#/settings");
    b.push("#/memory");
    const { asked, gaveUp } = holdAll(b);
    b.back();
    b.history.go.mockImplementationOnce(() => undefined);
    b.settle();
    b.history.go.mockClear();
    asked[0]?.();
    expect(b.history.go).not.toHaveBeenCalled();
    b.advance(SETTLE_MS);
    b.settle();
    expect(b.hash()).toBe("#/settings");
    agree(b);
    expect(gaveUp).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(1);
  });

  it("forgets an undo in flight when the guard goes away", () => {
    const b = fakeBrowser("#/settings");
    b.push("#/memory");
    holdAll(b);
    b.back();
    b.history.go.mockImplementationOnce(() => undefined);
    b.settle();
    b.guard.set(null);
    b.push("#/fleet");
    agree(b);
    expect(b.app.shown).toBe("#/fleet");
  });

  it("takes a location.replace as a new entry: its undo does not land, so it gives up and the app follows", () => {
    const b = fakeBrowser("#/fleet");
    b.push("#/memory");
    const { gaveUp } = holdAll(b);
    b.replace("#/settings");
    b.settle();
    expect(gaveUp).toHaveBeenCalled();
    agree(b);
    b.advance(SETTLE_MS);
    agree(b);
  });

  it("holds a hash typed with entries ahead as a new entry, so Back and Forward still move and ask", () => {
    const b = fakeBrowser("#/fleet");
    b.push("#/settings");
    b.push("#/board");
    b.back();
    b.settle();
    const { asked } = holdAll(b);
    b.push("#/memory");
    // The browser dropped #/board: the length stays 3.
    expect(b.entries()).toEqual(["#/fleet", "#/settings", "#/memory"]);
    b.settle();
    expect(b.hash()).toBe("#/settings");
    expect(asked).toHaveLength(1);
    b.back();
    b.settle();
    expect(asked).toHaveLength(2);
    expect(b.hash()).toBe("#/settings");
    b.forward();
    b.settle();
    expect(asked).toHaveLength(3);
    expect(b.hash()).toBe("#/settings");
    agree(b);
    asked.at(-1)?.();
    b.settle();
    expect(b.hash()).toBe("#/memory");
    agree(b);
  });

  it("asks before a change the app starts, leaves the history untouched when held, and starts it on Drop", () => {
    const b = fakeBrowser("#/fleet");
    b.push("#/settings");
    b.push("#/board");
    b.back();
    b.settle();
    const { asked } = holdAll(b);
    const start = vi.fn(() => b.push("#/memory"));
    expect(b.guard.hold("#/memory", start)).toBe(true);
    expect(start).not.toHaveBeenCalled();
    expect(b.entries()).toEqual(["#/fleet", "#/settings", "#/board"]);
    expect(b.guard.hold("#/settings", start)).toBe(false);
    asked.at(-1)?.();
    expect(start).toHaveBeenCalledTimes(1);
    b.settle();
    expect(asked).toHaveLength(1);
    expect(b.hash()).toBe("#/memory");
    agree(b);
    b.back();
    b.settle();
    expect(asked).toHaveLength(2);
    expect(b.hash()).toBe("#/memory");
  });

  it("does not ask about a change the app starts while an undo is in flight", () => {
    const b = fakeBrowser("#/settings");
    b.push("#/memory");
    const { asked } = holdAll(b);
    b.back();
    b.history.go.mockImplementationOnce(() => undefined);
    b.settle();
    expect(asked).toHaveLength(1);
    expect(b.guard.hold("#/fleet", () => undefined)).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it("does not hold a change the app starts when no guard is set", () => {
    const b = fakeBrowser("#/fleet");
    expect(b.guard.hold("#/board", () => undefined)).toBe(false);
  });

  it("lets only the chosen change pass, and not after a timeout or another change", () => {
    const b = fakeBrowser("#/settings");
    b.push("#/memory");
    const { asked } = holdAll(b);
    b.back();
    b.settle();
    b.history.go.mockImplementationOnce(() => undefined);
    asked.at(-1)?.();
    b.advance(SETTLE_MS);
    b.push("#/fleet");
    expect(b.hash()).toBe("#/fleet");
    b.settle();
    // Held: the allowed Back did not happen and timed out.
    expect(b.hash()).toBe("#/memory");
    agree(b);
    asked.at(-1)?.();
    b.push("#/board");
    // The allowed change was to #/fleet; another one is held.
    b.settle();
    expect(b.hash()).toBe("#/memory");
    agree(b);
  });

  it("routes as before when no guard is set", () => {
    const b = fakeBrowser("#/board");
    b.push("#/fleet");
    b.back();
    b.forward();
    b.settle();
    b.replace("#/settings");
    agree(b);
    expect(b.hash()).toBe("#/settings");
  });
});
