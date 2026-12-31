import type { RunKind, RunState } from "@brt/protocol";
import { resolvePalette, type Palette } from "../mapping.ts";
import type { ArchStatus } from "./model.ts";

// prism: a terminal session, whatever its state, so it reads apart from the runs the orchestrator drives.
export type CoreShape = "sphere" | "octahedron" | "tetrahedron" | "box" | "prism";

export type StateStyle = {
  shape: CoreShape;
  // The run state colours of the 2D views (styles.css), so the board and the scene agree.
  cssVar: string;
  fallback: string;
  brightness: number;
  // Small cube: the run waits in the queue.
  scale: number;
  halo: boolean;
};

export const STATE_STYLE: Record<RunState, StateStyle> = {
  queued: { shape: "box", cssVar: "--color-idle", fallback: "#8390d2", brightness: 0.95, scale: 0.8, halo: false },
  preparing: { shape: "sphere", cssVar: "--color-works", fallback: "#9aa9f8", brightness: 1.05, scale: 1, halo: false },
  running: { shape: "sphere", cssVar: "--color-works", fallback: "#9aa9f8", brightness: 1.15, scale: 1, halo: false },
  needs_input: { shape: "sphere", cssVar: "--color-need", fallback: "#ffc23a", brightness: 1.1, scale: 1, halo: false },
  delivering: { shape: "sphere", cssVar: "--color-works", fallback: "#9aa9f8", brightness: 1.1, scale: 1, halo: false },
  merging: { shape: "sphere", cssVar: "--color-works", fallback: "#9aa9f8", brightness: 0.8, scale: 0.9, halo: false },
  needs_attention: { shape: "octahedron", cssVar: "--color-need", fallback: "#ffc23a", brightness: 1.3, scale: 1.1, halo: false },
  to_evaluate: { shape: "octahedron", cssVar: "--color-need", fallback: "#ffc23a", brightness: 1.3, scale: 1.1, halo: false },
  delivered: { shape: "sphere", cssVar: "--color-approved", fallback: "#1fd6a4", brightness: 0.55, scale: 0.8, halo: true },
  discarded: { shape: "box", cssVar: "--color-idle", fallback: "#8390d2", brightness: 0.45, scale: 0.6, halo: false },
  failed: { shape: "tetrahedron", cssVar: "--color-failed", fallback: "#ff9d92", brightness: 0.85, scale: 0.85, halo: false },
  ended: { shape: "prism", cssVar: "--color-idle", fallback: "#8390d2", brightness: 0.5, scale: 0.7, halo: false },
};

export const coreShape = (c: { kind: RunKind; state: RunState }): CoreShape => (c.kind === "terminal" ? "prism" : STATE_STYLE[c.state].shape);

export const RUN_STATES = Object.keys(STATE_STYLE) as RunState[];

export type FleetPalette = Palette & { run: Record<RunState, string> };

const HEX = /^#[0-9a-f]{6}$/i;

export function resolveFleetPalette(read: (name: string) => string): FleetPalette {
  const base = resolvePalette(read);
  const run = {} as Record<RunState, string>;
  for (const s of RUN_STATES) {
    const v = read(STATE_STYLE[s].cssVar).trim();
    run[s] = HEX.test(v) ? v.toLowerCase() : STATE_STYLE[s].fallback;
  }
  return { ...base, run };
}

export function readFleetPalette(el: Element): FleetPalette {
  const style = getComputedStyle(el);
  return resolveFleetPalette((name) => style.getPropertyValue(name));
}

// Size of a run core: tokens of all its sessions on a log scale, 10k tokens the smallest, 10M the largest.
export function coreRadius(tokens: number | null): number {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return 0.62;
  const t = (Math.log10(tokens) - 4) / 3;
  return 0.55 + 0.4 * Math.min(1, Math.max(0, t));
}

// Breathing rate of a run core in Hz, from its events in the last 30 s. No events: no breathing.
export function pulseHz(activity: number | null): number {
  if (activity === null || activity <= 0) return 0;
  return 0.35 + 1.4 * Math.min(1, activity / 24);
}

export type Load = "empty" | "some" | "full";

// How full a machine is. Without a known limit (replay) it is never "full"; a machine that is off has no load.
export function loadOf(p: { online: boolean | null; enabled: boolean | null; slotsUsed: number; slotLimit: number | null }): Load {
  if (p.online === false || p.enabled === false || p.slotsUsed <= 0) return "empty";
  return p.slotLimit !== null && p.slotsUsed >= p.slotLimit ? "full" : "some";
}

export const ARCH_WORDS: Record<ArchStatus, string> = {
  none: "nothing checked",
  running: "gates running",
  passed: "gates passed",
  failed: "gates failed",
};
