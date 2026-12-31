import type { Machine } from "@brt/protocol";

export type Sandbox = NonNullable<Machine["sandbox"]>;

// Absent: the runner reported nothing, so nothing confines the code a run executes there.
export const confines = (s: Sandbox | undefined): boolean => s !== undefined && (s.dedicated_user || s.gates || s.sessions);

export interface SandboxItem {
  key: keyof Sandbox;
  label: string;
  on: boolean;
  word: string;
}

const NET_WORDS = { proxy: "no loopback", host: "host" } as const;
const CACHE_WORDS = { overlay: "per run", empty: "per run, empty", shared: "shared" } as const;

export function sandboxItems(s: Sandbox | undefined): SandboxItem[] {
  const items: SandboxItem[] = [
    { key: "dedicated_user", label: "Dedicated user", on: s?.dedicated_user ?? false, word: s?.dedicated_user ? "yes" : "no" },
    { key: "gates", label: "Gate sandbox", on: s?.gates ?? false, word: s?.gates ? "on" : "off" },
    { key: "sessions", label: "Session sandbox", on: s?.sessions ?? false, word: s?.sessions ? "on" : "off" },
  ];
  // Only a runner that knows these fields sends them, and only with the gate sandbox on.
  if (s?.gates && s.gate_net) {
    items.push({ key: "gate_net", label: "Gate network", on: s.gate_net === "proxy", word: `${NET_WORDS[s.gate_net]}${s.gate_net_fallback ? " (proxy unavailable)" : ""}` });
  }
  if (s?.gates && s.gate_allow && s.gate_allow.length > 0) items.push({ key: "gate_allow", label: "Opened for gates", on: false, word: s.gate_allow.join(", ") });
  if (s?.gates && s.gate_cache) items.push({ key: "gate_cache", label: "Tool caches", on: s.gate_cache !== "shared", word: CACHE_WORDS[s.gate_cache] });
  return items;
}

export const sandboxWords = (s: Sandbox | undefined): string => sandboxItems(s).map((i) => `${i.label.toLowerCase()} ${i.word}`).join(", ");

export const NOT_CONFINED = "Nothing confines the code that runs here. See the README: Run the runner as its own Unix user.";

