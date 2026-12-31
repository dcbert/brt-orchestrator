import { preflightStatus, type Machine } from "@brt/protocol";
import { repoDoctor } from "./doctor.ts";
import { problems, repoGates } from "./preflight.ts";
import { confines } from "./sandbox.ts";
import { neverConnected } from "./queue.ts";

// safety: what can let unverified or unconfined code through, and a machine the server holds back; a row always names it.
// note: what keeps work from running here; a row may fold it behind "+N more".
export type MarkerKind = "safety" | "note";
export type MarkerTone = "danger" | "attention" | "neutral";

export interface HealthMarker {
  id: "gates_invalid" | "preflight_failed" | "not_confined" | "sandbox_not_reported" | "no_gates" | "no_repos" | "preflight_warn" | "doctor_failed" | "traffic" | "blocked_queue";
  kind: MarkerKind;
  tone: MarkerTone;
  short: string;
}

export interface MachineHealth {
  // false: offline, disabled or never connected. Its markers come from the last report and are neutral, but not `traffic`:
  // the server itself knows that it holds the machine back.
  live: boolean;
  markers: HealthMarker[];
  // A marker that is not neutral: on a live machine, or on one the server keeps away now. Only these count in "Need a look" and light the sidebar dot.
  needsLook: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const RANK: Record<MarkerTone, number> = { danger: 0, attention: 1, neutral: 2 };

// `onlyHere`: queued runs that no other machine can take (queuedOnlyFor).
export function machineHealth(m: Machine, repos: readonly string[], onlyHere: number): MachineHealth {
  const live = m.online && m.enabled;
  const markers: HealthMarker[] = [];
  if (!neverConnected(m)) {
    const invalid = repos.filter((r) => repoGates(m, r).state === "invalid");
    if (invalid.length > 0) markers.push({ id: "gates_invalid", kind: "safety", tone: "danger", short: `Gates refused: ${invalid.join(", ")}` });
    // The gates checks have markers of their own.
    const found = m.preflight && preflightStatus(m.preflight) !== "ok" ? problems(m.preflight).filter((c) => c.id !== "gates") : [];
    const failed = found.filter((c) => c.status === "failed").length;
    if (failed > 0) markers.push({ id: "preflight_failed", kind: "safety", tone: "danger", short: `Preflight: ${failed} failed` });
    // A runner that reports no sandbox is treated as not confined.
    if (!confines(m.sandbox)) {
      markers.push(m.sandbox === undefined ? { id: "sandbox_not_reported", kind: "safety", tone: "attention", short: "Sandbox not reported" } : { id: "not_confined", kind: "safety", tone: "attention", short: "Not confined" });
    }
    const none = repos.filter((r) => repoGates(m, r).state === "none");
    if (none.length > 0) markers.push({ id: "no_gates", kind: "safety", tone: "attention", short: `No gates: ${none.join(", ")}` });
    if (m.online && repos.length === 0) markers.push({ id: "no_repos", kind: "note", tone: "attention", short: "No repo: takes no run" });
    const warned = found.length - failed;
    if (warned > 0) markers.push({ id: "preflight_warn", kind: "note", tone: "attention", short: `Preflight: ${plural(warned, "warning")}` });
    const doctor = repos.filter((r) => repoDoctor(m, r).state === "failed");
    if (doctor.length > 0) markers.push({ id: "doctor_failed", kind: "note", tone: "attention", short: `Gates check failed: ${doctor.join(", ")}` });
  }
  if (m.traffic !== undefined && m.traffic.ended_at === undefined) {
    markers.push({ id: "traffic", kind: "safety", tone: "attention", short: m.traffic.state === "slowed" ? "Slowed: too many events" : "Disconnected: too many events" });
  }
  if (onlyHere > 0 && (!live || m.draining)) markers.push({ id: "blocked_queue", kind: "note", tone: "attention", short: `${plural(onlyHere, "queued run")} can only run on this machine` });
  const shown = live ? markers : markers.map((marker) => (marker.id === "traffic" ? marker : { ...marker, tone: "neutral" as const }));
  shown.sort((a, b) => (a.kind === b.kind ? RANK[a.tone] - RANK[b.tone] : a.kind === "safety" ? -1 : 1));
  return { live, markers: shown, needsLook: shown.some((marker) => marker.tone !== "neutral") };
}
