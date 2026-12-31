import type { GraphNode, NodeStatus, PulseClass } from "../graph/model.ts";

export const STATUSES: readonly NodeStatus[] = ["working", "waiting", "done", "failed", "stopped"];

export const PULSE_KINDS: readonly PulseClass[] = [
  "read",
  "search",
  "shell",
  "edit",
  "agent",
  "web",
  "message",
  "spawn",
  "denied",
  "other",
];

// The first variable that is set wins. `--color-node-*` and `--color-pulse-*` are for the 2D graph to define;
// the state colours of the app are the shared fallback, so both views agree.
export const STATUS_CSS_VARS: Record<NodeStatus, readonly string[]> = {
  working: ["--color-node-working", "--color-works"],
  waiting: ["--color-node-waiting", "--color-need"],
  done: ["--color-node-done", "--color-muted"],
  failed: ["--color-node-failed", "--color-failed"],
  stopped: ["--color-node-stopped", "--color-idle"],
};

export const DEFAULT_STATUS_COLORS: Record<NodeStatus, string> = {
  working: "#9aa9f8",
  waiting: "#ffc23a",
  done: "#a9b2de",
  failed: "#ff9d92",
  stopped: "#8390d2",
};

export const DEFAULT_PULSE_COLORS: Record<PulseClass, string> = {
  read: "#7cc4ff",
  search: "#b79cff",
  shell: "#ffd166",
  edit: "#ff9f6e",
  agent: "#43d1bf",
  web: "#ff8fd0",
  message: "#e3e6ec",
  spawn: "#8aa9ff",
  denied: "#ff5c5c",
  other: "#9098a7",
};

export const UI_CSS_VARS = {
  canvas: ["--color-canvas"],
  line: ["--color-line-strong"],
  accent: ["--color-ink"],
  fg: ["--color-fg"],
  muted: ["--color-muted"],
} as const;

const DEFAULT_UI = {
  canvas: "#131a48",
  line: "#414d94",
  accent: "#ffffff",
  fg: "#e6e9fa",
  muted: "#a9b2de",
};

export type Palette = {
  status: Record<NodeStatus, string>;
  pulse: Record<PulseClass, string>;
  ui: typeof DEFAULT_UI;
};

const HEX = /^#[0-9a-f]{6}$/i;

// `read` returns the raw custom property value ("" when unset). Only #rrggbb values are accepted, so
// three.js and the 2D graph parse the same colour.
export function resolvePalette(read: (name: string) => string): Palette {
  const pick = (names: readonly string[], fallback: string) => {
    for (const name of names) {
      const value = read(name).trim();
      if (HEX.test(value)) return value.toLowerCase();
    }
    return fallback;
  };
  const status = {} as Record<NodeStatus, string>;
  for (const s of STATUSES) status[s] = pick(STATUS_CSS_VARS[s], DEFAULT_STATUS_COLORS[s]);
  const pulse = {} as Record<PulseClass, string>;
  for (const k of PULSE_KINDS) pulse[k] = pick([`--color-pulse-${k}`], DEFAULT_PULSE_COLORS[k]);
  const ui = { ...DEFAULT_UI };
  for (const key of Object.keys(UI_CSS_VARS) as (keyof typeof UI_CSS_VARS)[]) {
    ui[key] = pick(UI_CSS_VARS[key], DEFAULT_UI[key]);
  }
  return { status, pulse, ui };
}

export function readPalette(el: Element): Palette {
  const style = getComputedStyle(el);
  return resolvePalette((name) => style.getPropertyValue(name));
}

export const SIZE = {
  min: 0.42,
  max: 1.05,
  unknown: 0.55,
  mainFactor: 2,
  // 1k tokens maps to the smallest sphere, 1M to the largest.
  logMin: 3,
  logMax: 6,
} as const;

export function nodeRadius(tokens: number | null, kind: GraphNode["kind"]): number {
  let r: number;
  if (tokens === null || !Number.isFinite(tokens)) {
    r = SIZE.unknown;
  } else {
    const t = (Math.log10(Math.max(tokens, 1)) - SIZE.logMin) / (SIZE.logMax - SIZE.logMin);
    r = SIZE.min + (SIZE.max - SIZE.min) * Math.min(1, Math.max(0, t));
  }
  return kind === "session" ? r * SIZE.mainFactor : r;
}

export type NodeShape = "sphere" | "octahedron" | "box";

export type StatusStyle = {
  shape: NodeShape;
  ring: boolean;
  breathe: boolean;
  // Multiplies the status colour; above 1 it reaches the glow threshold.
  brightness: number;
};

export const STATUS_STYLE: Record<NodeStatus, StatusStyle> = {
  working: { shape: "sphere", ring: true, breathe: true, brightness: 1.15 },
  waiting: { shape: "sphere", ring: false, breathe: false, brightness: 0.95 },
  done: { shape: "sphere", ring: false, breathe: false, brightness: 0.42 },
  failed: { shape: "octahedron", ring: false, breathe: false, brightness: 1.0 },
  stopped: { shape: "box", ring: false, breathe: false, brightness: 0.5 },
};

export const MAX_MARKERS_PER_KIND = 4;

export function markerCounts(node: Pick<GraphNode, "errorCount" | "deniedCount">) {
  return {
    errors: Math.min(MAX_MARKERS_PER_KIND, Math.max(0, node.errorCount)),
    denied: Math.min(MAX_MARKERS_PER_KIND, Math.max(0, node.deniedCount)),
  };
}

export function formatTokens(tokens: number | null): string {
  if (tokens === null) return "not reported";
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

export function formatCost(usd: number | null): string {
  if (usd === null) return "not reported";
  return `$${usd < 1 ? usd.toFixed(3) : usd.toFixed(2)} (estimate)`;
}
