import { preflightRunRefusal, preflightStatus, type Machine } from "@brt/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { runMachinePreflight } from "../../api.ts";
import { Mark } from "../../components/app/mark.tsx";
import { Button } from "../../components/ui/button.tsx";
import { useFeedStore } from "../../feed/react.tsx";
import { checkLabel, leftOut, preflightSummary, problems } from "../../fleet/preflight.ts";
import { agoLong } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { SpinnerIcon } from "../shared/icons.tsx";
import type { Asked } from "./MachineParts.tsx";

export function PreflightFacts({ machine: m, fresh, now, asked = null }: { machine: Machine; fresh: boolean; now: number; asked?: Asked | null }) {
  return (
    <div className="flex flex-col gap-2">
      <PreflightResult machine={m} fresh={fresh} now={now} />
      <PreflightRunControl machine={m} asked={asked} />
    </div>
  );
}

function PreflightResult({ machine: m, fresh, now }: { machine: Machine; fresh: boolean; now: number }) {
  const [all, setAll] = useState(false);
  const p = m.preflight;
  if (!p) return <span className="text-body text-muted">{fresh ? "reported by the runner when it connects" : "none reported yet"}</span>;
  const status = preflightStatus(p);
  const shown = all ? p.checks : [...problems(p), ...leftOut(p)];
  return (
    <div className="flex flex-col gap-1 text-body">
      <p className={cn("flex items-start gap-2", status === "ok" ? "text-muted" : "text-fg")} data-testid="preflight-summary">
        {status === "failed" && <Mark kind="failed" className="mt-0.5" />}
        <span>
          {preflightSummary(p)}
          <span className="text-muted" data-testid="preflight-checked">
            {" "}
            · checked {agoLong(p.finished_at, now)}
          </span>
        </span>
        <Button type="button" variant="link" className="h-auto shrink-0 px-1 py-0 text-body" onClick={() => setAll((v) => !v)} aria-expanded={all}>
          {all ? "show problems only" : "show all"}
        </Button>
      </p>
      {shown.length > 0 && (
        <ul className="flex flex-col gap-0.5" aria-label="Preflight checks">
          {shown.map((check, index) => (
            <li key={`${check.id}-${check.repo ?? ""}-${index}`} className="leading-snug">
              <span className={check.status === "failed" ? "font-medium text-failed" : check.status === "warn" ? "font-medium text-ink" : "text-muted"}>
                {checkLabel(check)} {check.left_out ? "not set up" : check.status}:
              </span>{" "}
              <span className="break-words text-muted">{check.message}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const clockTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// The preflight on demand: the same checks as the runner's interval. The server refuses a second one while one runs,
// and another within PREFLIGHT_RUN_GAP_MS; the button shows the same reasons before it is pressed.
function PreflightRunControl({ machine: m, asked }: { machine: Machine; asked: Asked | null }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asked !== null) button.current?.focus();
  }, [asked]);
  const store = useFeedStore();
  const sending = useRef(false);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const run = m.preflight_run;
  const running = posting || (run !== undefined && run.finished_at === undefined);
  // Counted from when this copy of the machine arrived, with the wait the server announced: the browser's clock may be off.
  const until = useMemo(() => Date.now() + (run?.wait_ms ?? 0), [run]);
  const refusal = running ? null : preflightRunRefusal(m, Date.now(), Math.max(0, until - Date.now()));
  const waiting = refusal?.retry_after_s !== undefined;
  // A refusal of an earlier press is old news once the feed shows a run that started or ended after it.
  useEffect(() => setError(null), [run?.started_at, run?.finished_at]);
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [waiting]);

  const start = async () => {
    if (sending.current) return;
    sending.current = true;
    setPosting(true);
    setError(null);
    try {
      store.upsertMachine(await runMachinePreflight(m.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      sending.current = false;
      setPosting(false);
    }
  };

  const result = running
    ? "Running the preflight on the machine…"
    : error !== null
      ? error
      : run?.finished_at === undefined
        ? ""
        : run.error !== undefined
          ? run.error
          : `Checked at ${clockTime(run.finished_at)}: ${run.changed === true ? "the result changed" : "nothing changed"}.`;
  const failed = !running && (error !== null || run?.error !== undefined);
  const reasonId = `preflight-run-reason-${m.id}`;
  return (
    <div className="flex flex-col items-start gap-1" data-testid="preflight-run">
      <Button
        ref={button}
        type="button"
        variant="outline"
        size="sm"
        className="text-body aria-disabled:cursor-not-allowed aria-disabled:text-muted"
        onClick={() => {
          if (!running && refusal === null) void start();
        }}
        aria-disabled={running || refusal !== null}
        aria-describedby={refusal !== null ? reasonId : undefined}
      >
        {running && <SpinnerIcon size={13} />}
        {running ? "Running the preflight" : "Run preflight now"}
      </Button>
      {refusal !== null && (
        <p id={reasonId} className="text-body text-muted" data-testid="preflight-run-reason">
          {refusal.message}
        </p>
      )}
      <p role="status" aria-live="polite" className={cn("text-body", failed ? "text-failed" : "text-muted", result === "" && "sr-only")} data-testid="preflight-run-result">
        {result}
      </p>
    </div>
  );
}
