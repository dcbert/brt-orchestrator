import { RunKind, RunState } from "@brt/protocol";
import { holdsSlot } from "./scheduler.ts";
import type { RunCount } from "../store/store.ts";

export type MachineStat = { id: string; online: boolean; draining: boolean; offered: number };

export type MetricsInput = {
  runs: readonly RunCount[];
  machines: readonly MachineStat[];
  events: number;
  notificationsFailed: number;
  terminalSessionsRefused: number;
  hubConnections: number;
  loginsFailed: number;
};

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

const escapeLabel = (value: string): string => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');

type Sample = { labels?: Record<string, string>; value: number };

function family(name: string, type: "gauge" | "counter", help: string, samples: readonly Sample[]): string {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
  for (const { labels, value } of samples) {
    const text = Object.entries(labels ?? {})
      .map(([key, v]) => `${key}="${escapeLabel(v)}"`)
      .join(",");
    lines.push(`${name}${text === "" ? "" : `{${text}}`} ${Number.isFinite(value) ? value : 0}`);
  }
  return lines.join("\n");
}

// Labels carry only fixed words and machine ids: never a prompt, a title, a path or a host name.
export function renderMetrics(input: MetricsInput): string {
  const byKindState = new Map<string, number>();
  const used = new Map<string, number>();
  let queued = 0;
  let cost = 0;
  for (const row of input.runs) {
    const kind = RunKind.safeParse(row.kind);
    const state = RunState.safeParse(row.state);
    cost += row.cost_usd;
    if (!kind.success || !state.success) continue;
    const key = `${kind.data}\u0000${state.data}`;
    byKindState.set(key, (byKindState.get(key) ?? 0) + row.runs);
    if (state.data === "queued" && row.machine_id === null) queued += row.runs;
    if (kind.data !== "terminal" && row.machine_id !== null && holdsSlot(state.data)) {
      used.set(row.machine_id, (used.get(row.machine_id) ?? 0) + row.runs);
    }
  }
  const runs: Sample[] = [];
  for (const kind of RunKind.options) {
    for (const state of RunState.options) runs.push({ labels: { kind, state }, value: byKindState.get(`${kind}\u0000${state}`) ?? 0 });
  }
  const machines = [...input.machines].sort((a, b) => a.id.localeCompare(b.id));
  const families = [
    family("brt_runs", "gauge", "Stored runs by kind and state.", runs),
    family("brt_queue_length", "gauge", "Runs waiting in the queue for a machine.", [{ value: queued }]),
    family("brt_machines_enrolled", "gauge", "Enrolled machines.", [{ value: machines.length }]),
    family("brt_machines_online", "gauge", "Enrolled machines with a runner connected.", [{ value: machines.filter((m) => m.online).length }]),
    family("brt_machines_draining", "gauge", "Machines that finish their runs and take no new one.", [
      { value: machines.filter((m) => m.draining).length },
    ]),
    family(
      "brt_slots_used",
      "gauge",
      "Runs on the machine that hold a slot.",
      machines.map((m) => ({ labels: { machine: m.id }, value: used.get(m.id) ?? 0 })),
    ),
    family(
      "brt_slots_offered",
      "gauge",
      "Slots the machine offers now: its capacity or the limit set by the user, 0 when it cannot take runs.",
      machines.map((m) => ({ labels: { machine: m.id }, value: m.offered })),
    ),
    family("brt_events_stored", "gauge", "Events in the store.", [{ value: input.events }]),
    family("brt_cost_estimate_usd", "gauge", "Sum of the cost estimates of all stored runs, in US dollars. Not a billing figure.", [
      { value: cost },
    ]),
    family("brt_notifications_failed_total", "counter", "Webhook notifications that could not be sent since the server started.", [
      { value: input.notificationsFailed },
    ]),
    family("brt_terminal_sessions_refused_total", "counter", "Terminal sessions not watched because their machine hit a limit, since the server started.", [
      { value: input.terminalSessionsRefused },
    ]),
    family("brt_hub_connections", "gauge", "Open runner connections.", [{ value: input.hubConnections }]),
    family("brt_logins_failed_total", "counter", "Login attempts with a wrong token since the server started.", [
      { value: input.loginsFailed },
    ]),
  ];
  return `${families.join("\n")}\n`;
}
