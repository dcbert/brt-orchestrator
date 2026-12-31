import { ADVICE_RULES, adviceRuleOn, type AdviceSettings } from "@brt/protocol";

// Switches one rule, or all of them with null. Back to the stored value when a switch returns to it, so switching off
// and on again is no change.
export function toggleAdvice(draft: AdviceSettings | undefined, base: AdviceSettings | undefined, rule: string | null, on: boolean): AdviceSettings | undefined {
  const kept = Object.entries(draft?.rules ?? {}).filter(([id]) => id !== rule);
  if (rule !== null && !(on && base?.rules[rule] === undefined)) kept.push([rule, on]);
  const next = { enabled: rule === null ? on : (draft?.enabled ?? true), rules: Object.fromEntries(kept) };
  return base === undefined && next.enabled && Object.keys(next.rules).length === 0 ? undefined : next;
}

// The switches that differ, in words for the save bar.
export function adviceChanges(base: AdviceSettings | undefined, now: AdviceSettings | undefined): string[] {
  const out: string[] = [];
  const all = now?.enabled ?? true;
  if (all !== (base?.enabled ?? true)) out.push(`suggestions ${all ? "on" : "off"}`);
  const on = (s: AdviceSettings | undefined, id: string) => adviceRuleOn(s && { ...s, enabled: true }, id);
  for (const { rules } of ADVICE_RULES) for (const { id, name } of rules) if (on(now, id) !== on(base, id)) out.push(`suggestion “${name}” ${on(now, id) ? "on" : "off"}`);
  return out;
}
