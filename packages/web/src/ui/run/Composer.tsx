import type { Run, RunState } from "@brt/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { sendMessage } from "../../api.ts";
import { Sentence } from "../../components/app/sentence.tsx";
import { useUnsentText } from "../../unsent-text.ts";
import { Button } from "../../components/ui/button.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { MarkedLine } from "../shared/MarkedLine.tsx";
import { useSendBack } from "./follow-work.ts";
import { isFinal, isLive, useRunnerRefusal } from "../shared/state.tsx";

export function composerState(state: RunState, runnerRefusal: string | null = null, unplanned = false): { enabled: boolean; reason: string } {
  if (unplanned) return { enabled: false, reason: "No plan was approved. This run accepts no message." };
  if (state === "to_evaluate" || state === "needs_attention") {
    return { enabled: runnerRefusal === null, reason: runnerRefusal ?? "" };
  }
  if (state === "needs_input") return { enabled: false, reason: "A plan waits for a decision. It accepts no message now." };
  if (state === "queued") return { enabled: false, reason: "The run waits in the queue. Messages are possible once its session has started." };
  if (state === "preparing") return { enabled: false, reason: "The workspace is being prepared. Messages are possible once the session has started." };
  if (isLive(state)) return { enabled: false, reason: "The agent is working. Wait for the turn to end, or interrupt it." };
  if (state === "delivering") return { enabled: false, reason: "The change is being delivered. It accepts no message now." };
  if (state === "merging") return { enabled: false, reason: "The change is being merged. It accepts no message now." };
  if (isFinal(state)) return { enabled: false, reason: "This run has ended. It accepts no more messages." };
  return { enabled: false, reason: "This run does not accept messages in its current state." };
}

const WIDTH = "w-full max-w-4xl";

// The follow-up message box under the transcript. While the run takes no message it is one line with the reason.
export function Composer({ run, framed = true, unplanned = false }: { run: Run; framed?: boolean; unplanned?: boolean }) {
  const [text, setText] = useState("");
  const { enabled, reason } = composerState(run.state, useRunnerRefusal(run, "message"), unplanned);
  useUnsentText(text.trim() !== "");
  const ticket = run.kind === "ticket";
  const sendBack = useSendBack();
  const mutation = useMutation({
    mutationFn: (message: string) => sendMessage(run.id, message),
    onMutate: sendBack,
    onSuccess: (_, __, accepted) => {
      setText("");
      accepted();
    },
  });
  const canSend = enabled && text.trim() !== "" && !mutation.isPending;
  const submit = () => {
    if (canSend) mutation.mutate(text.trim());
  };
  const id = framed ? "composer" : "composer-evaluate";
  const frame = (inner: ReactNode) => (framed ? <div className="border-t border-line bg-surface px-6 py-3 max-sm:px-4">{inner}</div> : inner);

  if (!enabled) {
    return frame(
      <p id={`${id}-reason`} className={`${framed ? WIDTH : "w-full"} flex items-center gap-2 text-body text-muted`} data-testid="composer-off">
        <span>
          <span className="sr-only">Follow-up messages are not available now. </span>
          {reason}
        </span>
      </p>,
    );
  }

  return frame(
    <form
      className={framed ? WIDTH : "w-full"}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="flex items-end gap-2 rounded-lg border border-control bg-canvas p-2 has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:-outline-offset-1 has-[textarea:focus-visible]:outline-ink">
        <label htmlFor={id} className="sr-only">
          {ticket ? "Message to the agent" : "Follow-up message"}
        </label>
        <textarea
          id={id}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={ticket ? "Message to the agent…  (Ctrl+Enter)" : "Send a follow-up message…  (Ctrl+Enter)"}
          aria-describedby={ticket ? `${id}-hint` : undefined}
          className="max-h-48 min-h-10 flex-1 resize-y bg-transparent px-2 py-1.5 text-body text-fg placeholder:text-muted focus-visible:outline-none"
        />
        <Button type="submit" size="sm" disabled={!canSend} className="text-body">
          {mutation.isPending && <SpinnerIcon size={14} />}
          Send
        </Button>
      </div>
      {ticket && (
        <Sentence id={`${id}-hint`} className="mt-1.5 text-body text-muted">
          The agent works on your message, then Check and Review run again.
        </Sentence>
      )}
      {mutation.error && (
        <MarkedLine kind="failed" role="alert" className="mt-1.5">
          {mutation.error.message}
        </MarkedLine>
      )}
    </form>,
  );
}
