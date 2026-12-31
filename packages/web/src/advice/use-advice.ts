import { firstAdvice, type Advice, type AdviceLog } from "@brt/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { fetchAdviceLog, recordAdvice } from "../api.ts";

export const ADVICE_LOG_QUERY = ["advice"] as const;

const keyOf = (rule: string, subject: string) => `${rule} ${subject}`;
// A lost entry changes a count only.
const note = (rule: string, subject: string, entry: "shown" | "accepted" | "expired") => void recordAdvice({ rule, subject, entry }).catch(() => undefined);

// The one suggestion a page shows out of `list` (adviceFor), and its log. Without the log of the server nobody knows
// what was dismissed, so nothing shows: also with an older server.
export function useAdvice(list: readonly Advice[]) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ADVICE_LOG_QUERY, queryFn: fetchAdviceLog, enabled: list.length > 0, retry: false });
  const advice = query.data === undefined ? undefined : firstAdvice(list, query.data.dismissed);
  const rule = advice?.rule;
  const subject = advice?.subject;

  const answered = useRef<string | null>(null);
  useEffect(() => {
    if (rule === undefined || subject === undefined) return;
    note(rule, subject, "shown");
    return () => {
      if (answered.current !== keyOf(rule, subject)) note(rule, subject, "expired");
    };
  }, [rule, subject]);

  const dismissal = useMutation({
    mutationFn: (a: Advice) => recordAdvice({ rule: a.rule, subject: a.subject, entry: "dismissed" }),
    onSuccess: async (_, a) => {
      answered.current = keyOf(a.rule, a.subject);
      // An answer that is still on its way was made before the dismissal.
      // `exact`: the keys of the history (history.ts) begin with the same word.
      await client.cancelQueries({ queryKey: ADVICE_LOG_QUERY, exact: true });
      client.setQueryData<AdviceLog>(ADVICE_LOG_QUERY, (log) => log && { ...log, dismissed: [{ rule: a.rule, subject: a.subject, at: new Date().toISOString() }, ...log.dismissed] });
    },
  });

  return {
    advice,
    accept: (a: Advice) => {
      answered.current = keyOf(a.rule, a.subject);
      note(a.rule, a.subject, "accepted");
    },
    dismiss: (a: Advice, done: () => void) => {
      if (!dismissal.isPending) dismissal.mutate(a, { onSuccess: done });
    },
    dismissing: dismissal.isPending,
    error: dismissal.variables?.rule === rule && dismissal.variables?.subject === subject ? dismissal.error : null,
  };
}
