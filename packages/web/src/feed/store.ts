import { withKnownTitle } from "../ticket-title.ts";
import { ACTIVITY_RUN_STATES, FeedServerFrame, readFeedActivity, type AutoDeliveryMode, type FeedActivity, type FeedClientFrame, type Machine, type Run, type Settings } from "@brt/protocol";
import { decodeFeedEvent, readableEvent, type FeedEvent } from "./feed-event.ts";

const KNOWN_FRAME_TYPES = new Set(FeedServerFrame.options.map((o) => o.shape.type.value as string));

export type ConnectionStatus = "connecting" | "live" | "reconnecting";

export interface RunActivity {
  at: string;
  tool: string;
  target?: string;
  ended_at?: string;
  end_unknown?: true;
  // now() when a new call arrived on a complete, live connection. 0 for a frame of the snapshot after connect and for
  // a late call (a backlog of the runner). The end of a call keeps the value: only a call that starts is news.
  heard: number;
}

export interface FeedError {
  id: number;
  message: string;
  at: number;
}

export interface FeedState {
  status: ConnectionStatus;
  everConnected: boolean;
  // The server has sent its first full snapshot of runs and machines on the current connection.
  ready: boolean;
  // By run, once all its stored events arrived. "stale": on an earlier connection or an earlier visit, so later ones can be missing.
  replayed: Record<string, "current" | "stale">;
  // How many full snapshots arrived since the page opened: one more after each reconnect.
  snapshots: number;
  runs: Readonly<Record<string, Run>>;
  machines: Readonly<Record<string, Machine>>;
  // Repos each machine reported during this page session, kept when a machine goes offline with none.
  knownRepos: Readonly<Record<string, readonly string[]>>;
  events: Readonly<Record<string, readonly FeedEvent[]>>;
  // The last tool call of each working run, from the `activity` frames. Replaced by each snapshot.
  activity: Readonly<Record<string, RunActivity>>;
  // null until the server sends its `settings` frame.
  settings: Settings | null;
  // BRT_AUTO_DELIVERY of the server; undefined: an older server, which only records decisions.
  autoDeliveryMode: AutoDeliveryMode | undefined;
  // The build of the page that the server serves now; undefined: not told yet, or an older server.
  webBuild: string | undefined;
  errors: readonly FeedError[];
}

export interface SocketHandlers {
  onOpen: () => void;
  onMessage: (data: string) => void;
  onClose: () => void;
}

export interface SocketLike {
  send: (data: string) => void;
  close: () => void;
}

export type CreateSocket = (url: string, handlers: SocketHandlers) => SocketLike;

export interface FeedStoreOptions {
  url: string;
  createSocket?: CreateSocket;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  // Runs `flush` later, once per burst of changes. Default: the next animation frame.
  scheduleNotify?: (flush: () => void) => void;
  // Asked after the socket closes; false: do not try again until `start` is called.
  beforeReconnect?: () => Promise<boolean>;
}

// Hears each change of the runs when it arrives, also in a hidden tab, where the listeners of `subscribe` wait for
// the next animation frame. `state` has the events of getState but must not be read for them.
export interface RunWatcher {
  // A complete snapshot arrived: the first one, or the one after a reconnect.
  snapshot: (state: FeedState) => void;
  // One run changed on a complete, live connection.
  run: (before: Run | undefined, after: Run, state: FeedState) => void;
  reset: () => void;
}

export interface FeedStore {
  start: () => void;
  stop: () => void;
  getState: () => FeedState;
  subscribe: (listener: () => void) => () => void;
  watchRuns: (watcher: RunWatcher) => void;
  watchRun: (runId: string) => void;
  unwatchRun: (runId: string) => void;
  upsertRun: (run: Run) => void;
  upsertMachine: (machine: Machine) => void;
  removeMachine: (id: string) => void;
  // The full list from GET /api/machines: the feed says nothing when a machine is removed or enrolled offline.
  setMachines: (machines: readonly Machine[]) => void;
  setSettings: (settings: Settings) => void;
  lastCursor: (runId: string) => number;
  dismissError: (id: number) => void;
  // Forgets every run, machine and event, as after a logout. Call `stop` first.
  reset: () => void;
  // now() of the last frame received, on any connection; null before the first. Not part of the state: it changes
  // on every frame and nothing renders from it.
  lastFrameAt: () => number | null;
}

const MAX_ERRORS = 5;

export function backoffMs(attempt: number): number {
  return Math.min(10_000, 500 * 2 ** attempt);
}

export const browserSocket: CreateSocket = (url, handlers) => {
  const ws = new WebSocket(url);
  ws.onopen = () => handlers.onOpen();
  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") handlers.onMessage(ev.data);
  };
  ws.onclose = () => handlers.onClose();
  return {
    send: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close: () => {
      ws.onclose = null;
      ws.close();
    },
  };
};

export const nextFrame = (flush: () => void) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
  else setTimeout(flush, 16);
};

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

export function createFeedStore(options: FeedStoreOptions): FeedStore {
  const createSocket = options.createSocket ?? browserSocket;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const now = options.now ?? Date.now;
  const scheduleNotify = options.scheduleNotify ?? nextFrame;

  const initial = (): FeedState => ({
    status: "connecting",
    everConnected: false,
    ready: false,
    snapshots: 0,
    runs: {},
    machines: {},
    knownRepos: {},
    events: {},
    replayed: {},
    activity: {},
    settings: null,
    autoDeliveryMode: undefined,
    webBuild: undefined,
    errors: [],
  });
  let state: FeedState = initial();
  const listeners = new Set<() => void>();
  const watchers: RunWatcher[] = [];
  const watched = new Set<string>();
  const cursors = new Map<string, number>();
  let socket: SocketLike | null = null;
  let open = false;
  let running = false;
  let attempt = 0;
  let timer: unknown = null;
  let nextErrorId = 1;
  let notifyPending = false;
  // Grows with each start, so an answer of beforeReconnect for an older connection is ignored.
  let epoch = 0;
  // Machines named since the socket opened; the snapshot before `ready` is complete, so others are gone.
  let seenMachines = new Set<string>();
  let seenActivity = new Set<string>();
  // Event arrays this store created and nobody has seen yet through getState: safe to append in place.
  const unseen = new Set<string>();

  // State changes at once; listeners hear about it once per scheduled flush, so a replay of thousands of
  // events costs one render instead of thousands.
  const flush = () => {
    notifyPending = false;
    for (const l of listeners) l();
  };

  // `tell` runs with the new state, before anybody can be told by a flush.
  const set = (patch: Partial<FeedState>, tell?: () => void) => {
    state = { ...state, ...patch };
    tell?.();
    if (notifyPending) return;
    notifyPending = true;
    scheduleNotify(flush);
  };

  const putRun = (run: Run, patch: Partial<FeedState> = {}) => {
    const before = state.runs[run.id];
    set({ runs: { ...state.runs, [run.id]: run }, ...patch }, () => {
      if (state.ready && state.status === "live") for (const w of watchers) w.run(before, run, state);
    });
  };

  const reportError = (message: string) => {
    const error = { id: nextErrorId++, message, at: now() };
    set({ errors: [...state.errors, error].slice(-MAX_ERRORS) });
  };

  const send = (frame: FeedClientFrame) => {
    if (socket && open) socket.send(JSON.stringify(frame));
  };

  const sendSubscribe = (runId: string) => send({ type: "subscribe", run_id: runId, after: cursors.get(runId) ?? 0 });

  const appendEvent = (event: FeedEvent) => {
    const runId = event.envelope.run_id;
    if (event.cursor <= (cursors.get(runId) ?? 0)) return;
    cursors.set(runId, event.cursor);
    if (!readableEvent(event)) return;
    const current = state.events[runId];
    if (current && unseen.has(runId)) {
      (current as FeedEvent[]).push(event);
      set({ events: state.events });
      return;
    }
    unseen.add(runId);
    set({ events: { ...state.events, [runId]: [...(current ?? []), event] } });
  };

  const removeMachine = (id: string) => {
    if (!(id in state.machines)) return;
    set({ machines: Object.fromEntries(Object.entries(state.machines).filter(([key]) => key !== id)) });
  };

  const keptPreflight = (machine: Machine, known: Machine | undefined): Machine =>
    machine.preflight === undefined && known?.preflight !== undefined ? { ...machine, preflight: known.preflight } : machine;

  const putMachine = (machine: Machine) => {
    const patch: Partial<FeedState> = { machines: { ...state.machines, [machine.id]: machine } };
    const known = state.knownRepos[machine.id];
    if (machine.repos.length > 0 && (known?.length !== machine.repos.length || machine.repos.some((r, i) => known[i] !== r))) {
      patch.knownRepos = { ...state.knownRepos, [machine.id]: machine.repos };
    }
    set(patch);
  };

  const putActivity = (frame: FeedActivity) => {
    seenActivity.add(frame.run_id);
    const { at, tool, target, ended_at, end_unknown, late } = frame;
    const known = state.activity[frame.run_id];
    const news = known?.at !== at && late !== true && state.ready && state.status === "live";
    const heard = news ? now() : known?.at === at ? known.heard : 0;
    const next: RunActivity = { at, tool, heard, ...(target !== undefined ? { target } : {}), ...(ended_at !== undefined ? { ended_at } : {}), ...(end_unknown ? { end_unknown } : {}) };
    set({ activity: { ...state.activity, [frame.run_id]: next } });
  };

  let lastFrame: number | null = null;
  const handleMessage = (raw: string) => {
    lastFrame = now();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      reportError("The server sent a frame that is not valid JSON.");
      return;
    }
    const parsed = FeedServerFrame.safeParse(json);
    if (!parsed.success) {
      const lenient = decodeFeedEvent(json);
      if (lenient) {
        appendEvent(lenient);
        return;
      }
      const type = typeof json === "object" && json !== null && "type" in json ? String(json.type) : "unknown";
      if (!KNOWN_FRAME_TYPES.has(type)) return;
      // A newer server may send longer values: the line is only a hint, so a frame that still does not fit is dropped quietly.
      if (type === "activity") {
        const activity = readFeedActivity(json);
        if (activity) putActivity(activity);
        else console.debug("brt: an activity frame was dropped", json);
        return;
      }
      reportError(`The server sent an invalid "${type}" frame. It was ignored.`);
      return;
    }
    const frame = parsed.data;
    switch (frame.type) {
      case "run": {
        const gone = frame.run.id in state.activity && !ACTIVITY_RUN_STATES.has(frame.run.state);
        putRun(withKnownTitle(frame.run), gone ? { activity: without(state.activity, frame.run.id) } : {});
        break;
      }
      case "activity":
        putActivity(frame);
        break;
      case "machine":
        seenMachines.add(frame.machine.id);
        putMachine(frame.preflight_unchanged ? keptPreflight(frame.machine, state.machines[frame.machine.id]) : frame.machine);
        break;
      case "machine_removed":
        seenMachines.delete(frame.id);
        removeMachine(frame.id);
        break;
      case "settings":
        set({ settings: frame.settings, autoDeliveryMode: frame.auto_delivery_mode });
        break;
      case "subscribed":
        set({ replayed: { ...state.replayed, [frame.run_id]: "current" } });
        break;
      case "ready": {
        const machines = Object.fromEntries(Object.entries(state.machines).filter(([id]) => seenMachines.has(id)));
        const activity = Object.fromEntries(Object.entries(state.activity).filter(([id]) => seenActivity.has(id)));
        set({ ready: true, snapshots: state.snapshots + 1, machines, activity, webBuild: frame.web_build }, () => {
          for (const w of watchers) w.snapshot(state);
        });
        break;
      }
      case "event":
        appendEvent(frame.event);
        break;
      case "error":
        reportError(`Server: ${frame.error}`);
        break;
    }
  };

  const connect = () => {
    timer = null;
    open = false;
    socket = createSocket(options.url, {
      onOpen: () => {
        open = true;
        attempt = 0;
        seenMachines = new Set();
        seenActivity = new Set();
        set({ status: "live", everConnected: true });
        for (const runId of watched) sendSubscribe(runId);
      },
      onMessage: handleMessage,
      onClose: () => {
        open = false;
        socket = null;
        if (!running) return;
        set({ status: "reconnecting", ready: false, replayed: Object.fromEntries(Object.keys(state.replayed).map((id) => [id, "stale" as const])) });
        const at = epoch;
        const retry = () => {
          if (!running || at !== epoch || socket !== null || timer !== null) return;
          timer = setTimer(connect, backoffMs(attempt));
          attempt += 1;
        };
        if (!options.beforeReconnect) return retry();
        options.beforeReconnect().then(
          (ok) => {
            if (ok) retry();
            else if (at === epoch) running = false;
          },
          retry,
        );
      },
    });
  };

  return {
    start: () => {
      if (running) return;
      running = true;
      epoch += 1;
      attempt = 0;
      connect();
    },
    stop: () => {
      running = false;
      if (timer !== null) clearTimer(timer);
      timer = null;
      socket?.close();
      socket = null;
      open = false;
    },
    lastFrameAt: () => lastFrame,
    getState: () => {
      unseen.clear();
      return state;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    watchRuns: (watcher) => void watchers.push(watcher),
    watchRun: (runId) => {
      if (watched.has(runId)) return;
      watched.add(runId);
      sendSubscribe(runId);
    },
    unwatchRun: (runId) => {
      if (!watched.delete(runId)) return;
      send({ type: "unsubscribe", run_id: runId });
      if (state.replayed[runId] !== undefined) set({ replayed: { ...state.replayed, [runId]: "stale" } });
    },
    upsertRun: (run) => {
      const current = state.runs[run.id];
      if (current && current.updated_at > run.updated_at) {
        // The run went on before the answer to its start, which is when this browser keeps its title.
        const titled = withKnownTitle(current);
        if (titled !== current) putRun(titled);
        return;
      }
      putRun(withKnownTitle(run));
    },
    upsertMachine: putMachine,
    setMachines: (machines) => {
      for (const m of machines) putMachine(m);
      const ids = new Set(machines.map((m) => m.id));
      set({ machines: Object.fromEntries(Object.entries(state.machines).filter(([id]) => ids.has(id))) });
    },
    setSettings: (settings) => set({ settings }),
    removeMachine,
    lastCursor: (runId) => cursors.get(runId) ?? 0,
    dismissError: (id) => set({ errors: state.errors.filter((e) => e.id !== id) }),
    reset: () => {
      watched.clear();
      cursors.clear();
      unseen.clear();
      seenMachines = new Set();
      seenActivity = new Set();
      set(initial(), () => {
        for (const w of watchers) w.reset();
      });
    },
  };
}
