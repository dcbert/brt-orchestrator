// GET /api/memory/stats of the mock server: fixed examples, not counted from the mock's runs. billing has numbers on both
// sides, design-system was switched on and off again with few runs, the workspace work got notes of its repos before its
// own switch, every other scope with a log line has none yet.
import { MEMORY_STATS_WEEKS, type MemoryLogEntry, type MemoryMeasure, type MemoryRunGroup, type MemoryScope, type MemoryStats } from "@brt/protocol";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const measure = (runs = 0, hit = 0, total = 0): MemoryMeasure => ({ runs, hit, total });
const none = (): MemoryRunGroup => ({ runs: 0, delivered: 0, discarded: 0, failed: 0, open: 0, got_notes: 0, fix_rounds: measure(), request_changes: measure(), review_blockers: measure() });

export function mockMemoryStats(scope: MemoryScope, enabled: boolean, log: readonly MemoryLogEntry[]): MemoryStats {
  const own = [...log].sort((a, b) => a.at.localeCompare(b.at));
  const switches = own.flatMap((e) => (e.action === "switched_on" || e.action === "switched_off" ? [{ at: e.at, on: e.action === "switched_on" }] : []));
  const out: MemoryStats = { enabled, at: new Date().toISOString(), switches };
  const since = own[0]?.at;
  if (since === undefined) return out;
  const created = own.filter((e) => e.action === "created" || e.action === "accepted");
  const by_kind: NonNullable<MemoryStats["numbers"]>["recorded"]["by_kind"] = {};
  for (const e of created) {
    const kind = e.detail.kind as keyof typeof by_kind;
    by_kind[kind] = (by_kind[kind] ?? 0) + 1;
  }
  const rich = scope.repo === "billing";
  const monday = (Math.floor(Date.now() / DAY) - ((Math.floor(Date.now() / DAY) + 3) % 7)) * DAY;
  const weeks = Array.from({ length: Math.min(rich ? 3 : 1, MEMORY_STATS_WEEKS) }, (_, i, all = rich ? 3 : 1) => ({
    start: new Date(monday - (all - 1 - i) * 7 * DAY).toISOString(),
    runs: rich ? [5, 0, 9][i] ?? 0 : 0,
    runs_with_notes: rich ? [2, 0, 7][i] ?? 0 : 0,
    recorded: rich ? [4, 0, 3][i] ?? 0 : created.length,
    repeats: rich ? [0, 0, 1][i] ?? 0 : 0,
    marked_useful: rich ? [1, 0, 3][i] ?? 0 : 0,
    marked_wrong: rich ? [0, 0, 1][i] ?? 0 : 0,
  }));
  out.numbers = {
    since,
    recorded: { nodes: created.length, by_kind, by_way: { by_hand: 1, remember: 0, unknown: Math.max(0, created.length - 1) }, repeats: rich ? 1 : 0, active: created.length, retired: 0, deleted: 0 },
    served: rich ? { runs: 9, prompts: 21, chars: 8_430, nodes: 5, other_runs: 1 } : { runs: 0, prompts: 0, chars: 0, nodes: 0, other_runs: 0 },
    named: rich ? { runs: 3, nodes: 2 } : { runs: 0, nodes: 0 },
    marks: rich ? { shown: 31, useful: 4, wrong: 1 } : { shown: 0, useful: 0, wrong: 0 },
    weeks,
  };
  const first = switches[0];
  if (first === undefined) return out;
  out.numbers.with_memory = rich ? { runs: 13, got_notes: 8 } : { runs: 0, got_notes: 0 };
  out.numbers.comparison = rich
    ? {
        switched_on_at: first.at,
        before: { runs: 23, delivered: 18, discarded: 3, failed: 2, open: 0, got_notes: 0, first_at: ago(48), last_at: ago(14), fix_rounds: measure(22, 13, 31), request_changes: measure(21, 8, 11), review_blockers: measure(20, 9, 14) },
        on: { runs: 10, delivered: 9, discarded: 1, failed: 0, open: 3, got_notes: 7, first_at: ago(12), last_at: ago(1), fix_rounds: measure(10, 5, 9), request_changes: measure(10, 2, 2), review_blockers: measure(10, 3, 4) },
        changed_during: 1,
        notes_while_off: 0,
      }
    : { switched_on_at: first.at, before: none(), on: none(), changed_during: 0, notes_while_off: 0, ...(switches.some((s) => !s.on) ? { off_again: { ...none(), runs: 1, delivered: 1, first_at: ago(0), last_at: ago(0), fix_rounds: measure(1, 0, 0) } } : {}) };
  if (scope.workspace === "work") {
    out.numbers.served = { runs: 5, prompts: 11, chars: 4_120, nodes: 4, other_runs: 0 };
    out.numbers.named = { runs: 1, nodes: 1 };
    out.numbers.marks = { shown: 12, useful: 1, wrong: 0 };
    out.numbers.with_memory = { runs: 5, got_notes: 4 };
    out.numbers.comparison = {
      switched_on_at: first.at,
      before: { ...none(), runs: 3, delivered: 3, first_at: ago(20), last_at: ago(2), fix_rounds: measure(3, 1, 2), request_changes: measure(3, 1, 1) },
      on: { ...none(), runs: 4, delivered: 4, open: 1, got_notes: 3, first_at: ago(1), last_at: ago(0), fix_rounds: measure(4, 1, 1), request_changes: measure(4, 0, 0) },
      changed_during: 0,
      notes_while_off: 2,
    };
  }
  return out;
}
