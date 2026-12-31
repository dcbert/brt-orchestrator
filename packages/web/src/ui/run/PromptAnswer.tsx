import type { Run } from "@brt/protocol";
import { useId, useMemo } from "react";
import { needsYou, needsYouWhy } from "../../board/model.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { Mark, type MarkKind } from "../../components/app/mark.tsx";
import type { FeedEvent } from "../../feed/feed-event.ts";
import { sentence } from "../../format.ts";
import { runTabHref } from "../../route.ts";
import { buildTranscript, type TranscriptItem } from "../../transcript/build.ts";
import { Composer } from "./Composer.tsx";
import { NextRun } from "./NextRun.tsx";
import { AsWritten, Markdown } from "../shared/Markdown.tsx";
import { StopRefusal, StopRun } from "./RunActions.tsx";
import { isFinal, isLive } from "../shared/state.tsx";

type Said = Extract<TranscriptItem, { kind: "assistant" }>;

const lastAnswer = (items: readonly TranscriptItem[]): Said | undefined => items.findLast((i): i is Said => i.kind === "assistant");

function headingOf(run: Run): { text: string; mark: MarkKind | null } {
  if (needsYou(run.state)) return { text: sentence(needsYouWhy(run).cause ?? "").replace(/\.$/, ""), mark: "need" };
  if (run.state === "delivered") return { text: "Delivered", mark: null };
  if (run.state === "failed") return { text: "The run failed", mark: "failed" };
  return isFinal(run.state) ? { text: "The run is ended", mark: null } : { text: "The agent works on it", mark: "works" };
}

// The person's station of a prompt run: the last answer, and the two things a person can do with it.
export function PromptAnswer({ run, events }: { run: Run; events: readonly FeedEvent[] }) {
  const answer = useMemo(() => lastAnswer(buildTranscript(events)), [events]);
  const heading = headingOf(run);
  const refusalId = useId();
  const over = isFinal(run.state);
  const early = isLive(run.state) || run.state === "delivering" || run.state === "merging";
  return (
    <>
      <div className="relative min-h-0 flex-1 overflow-y-auto" data-testid="answer-view">
        <section className="w-full max-w-4xl space-y-4 px-6 py-6 max-sm:px-4 max-sm:py-4" aria-labelledby="answer-title">
          <h2 id="answer-title" className="flex items-start gap-3 text-lead font-extrabold text-ink">
            {heading.mark && <Mark kind={heading.mark} className="mt-1 size-4.5" />}
            <span className="min-w-0 [overflow-wrap:anywhere]">{heading.text}</span>
          </h2>
          {answer === undefined ? (
            <p className="text-body text-fg">{early ? "Its answer comes here." : "The agent wrote no answer."}</p>
          ) : (
            <>
              {early && <Sentence className="text-body text-muted">The last answer, from before it went on:</Sentence>}
              <AsWritten texts={[answer.text]}>
                <div className="min-w-0 text-ink" data-testid="answer">
                  <Markdown by="agent" text={answer.text} />
                </div>
              </AsWritten>
            </>
          )}
          <p className="text-body">
            <a href={runTabHref(run.id, "transcript")} className="link">
              Open the whole transcript
            </a>
          </p>
          {over && <NextRun after={run.id} />}
        </section>
      </div>
      {!over && (
        <div className="shrink-0 border-t border-line bg-surface px-6 py-3 max-sm:px-4">
          <div className="w-full max-w-4xl space-y-2">
            <Composer run={run} framed={false} />
            {needsYou(run.state) && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <Sentence className="min-w-0 flex-1 basis-64 text-body text-muted">The run waits for you until you send a message or end it.</Sentence>
                <StopRefusal run={run} id={refusalId} />
                <StopRun run={run} label="End the run…" reasonId={refusalId} />
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
