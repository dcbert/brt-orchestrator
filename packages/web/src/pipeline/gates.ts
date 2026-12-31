import { GateResult, gateKey, sameGate, type GateRound, type GateVerdict } from "@brt/protocol";
import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";

// A gate round as the run view sees it while it happens: the contract's GateRound plus the gates that
// started and have no result yet, each as its gateKey (repo/gate_id in a workspace run).
export type LiveGateRound = GateRound & { running: string[]; finished: boolean };

export type GateRounds = {
  // undefined until the first gates.finished.
  configured: boolean | undefined;
  baseline: LiveGateRound | undefined;
  // Rounds 1 and later, ascending.
  rounds: LiveGateRound[];
};

/** The gate rounds of a run from gate.started, gate.finished, gates.finished and gates.verdict. */
export function gateRoundsFromEvents(events: readonly FeedEvent[]): GateRounds {
  const rounds = new Map<number, LiveGateRound>();
  let configured: boolean | undefined;
  const roundOf = (n: number) => {
    let r = rounds.get(n);
    if (!r) {
      r = { round: n, results: [], running: [], finished: false };
      rounds.set(n, r);
    }
    return r;
  };
  const sorted = [...events].sort((a, b) => a.cursor - b.cursor);
  for (const stored of sorted) {
    if (isUnknownEvent(stored)) continue;
    const e = stored.envelope.event;
    switch (e.type) {
      case "gate.started": {
        const r = roundOf(e.round);
        const key = gateKey(e);
        if (!r.running.includes(key)) r.running.push(key);
        break;
      }
      case "gate.finished": {
        const result = GateResult.parse(e);
        const r = roundOf(e.round);
        r.running = r.running.filter((key) => key !== gateKey(result));
        r.results = [...r.results.filter((x) => !sameGate(x, result)), result];
        break;
      }
      case "gates.finished": {
        const r = roundOf(e.round);
        r.finished = true;
        r.running = [];
        if (e.capture_error !== undefined) r.capture_error = e.capture_error;
        configured = e.configured;
        // A workspace run takes the baseline of a repo inside a later round, which closes it too.
        const base = rounds.get(0);
        if (e.round > 0 && base !== undefined) {
          base.finished = true;
          base.running = [];
        }
        break;
      }
      // The baseline runs again, on the new base.
      case "base.merged":
        if (e.ok) rounds.delete(0);
        break;
      case "gates.verdict": {
        const r = roundOf(e.round);
        r.verdicts = e.verdicts;
        r.passed = e.passed;
        break;
      }
    }
  }
  const list = [...rounds.values()].sort((a, b) => a.round - b.round);
  return { configured, baseline: rounds.get(0), rounds: list.filter((r) => r.round > 0) };
}

export type GateRow = {
  // gateKey: unique over the repos of a workspace run.
  key: string;
  // Workspace runs: the repo of the gate. Absent for a check about the whole run.
  repo: string | undefined;
  gateId: string;
  required: boolean;
  baseline: GateResult | undefined;
  latest: GateResult | undefined;
  verdict: GateVerdict | undefined;
  running: boolean;
};

// A running gate is known by its key only; a repo alias has no "/", so the first "/" ends the repo.
function nameOfKey(key: string): { repo: string | undefined; gate_id: string } {
  const slash = key.indexOf("/");
  return slash < 0 ? { repo: undefined, gate_id: key } : { repo: key.slice(0, slash), gate_id: key.slice(slash + 1) };
}

/**
 * One row per gate named in the baseline or the round, in the order the gates first appear. In a workspace run a row
 * is one gate of one repo, so two repos with the same gate id have a row each. `running` holds gate keys.
 */
export function gateRows(baseline: GateRound | undefined, round: GateRound | undefined, running: readonly string[] = []): GateRow[] {
  const names: { repo: string | undefined; gate_id: string }[] = [];
  const add = (name: { repo?: string | undefined; gate_id: string }) => {
    if (!names.some((n) => sameGate(n, name))) names.push({ repo: name.repo, gate_id: name.gate_id });
  };
  for (const r of baseline?.results ?? []) add(r);
  for (const r of round?.results ?? []) add(r);
  for (const v of round?.verdicts ?? []) add(v);
  for (const key of running) add(nameOfKey(key));
  return names.map((name) => {
    const key = gateKey(name);
    const base = baseline?.results.find((r) => sameGate(r, name));
    const latest = round?.results.find((r) => sameGate(r, name));
    const verdict = round?.verdicts?.find((v) => sameGate(v, name));
    return {
      key,
      repo: name.repo,
      gateId: name.gate_id,
      required: verdict?.required ?? latest?.required ?? base?.required ?? true,
      baseline: base,
      latest,
      verdict,
      running: running.includes(key),
    };
  });
}

// Every round after the baseline, once each, ascending. `latest` may or may not also be in `rounds`.
export function roundsAfterBaseline(rounds: readonly GateRound[], latest: GateRound | undefined): GateRound[] {
  const byRound = new Map<number, GateRound>();
  for (const r of [...rounds, ...(latest ? [latest] : [])]) if (r.round > 0) byRound.set(r.round, r);
  return [...byRound.values()].sort((a, b) => a.round - b.round);
}
