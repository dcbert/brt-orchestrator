import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { Run } from "@brt/protocol";
import { replaceHash, runHref, type RunTab } from "../../route.ts";

// Called when the person sends an action that gives the run back to the agent; its result is called when the server
// accepted the action.
export type SendBack = () => () => void;

export const SendBackContext = createContext<SendBack>(() => () => {});

export const useSendBack = (): SendBack => useContext(SendBackContext);

const AT_WORK: ReadonlySet<Run["state"]> = new Set(["queued", "preparing", "running"]);

export const atWork = (state: Run["state"] | undefined): boolean => state !== undefined && AT_WORK.has(state);

// Takes the run page to where the agent works, once the run does and if the person still has the view of the press.
// The address names no view, so the page follows the run again. `release` ends what else holds the page on a view.
export function useFollowWork(runId: string, state: Run["state"] | undefined, moved: { current: boolean }, release: () => void) {
  const [sent, setSent] = useState<{ runId: string; hash: string } | null>(null);
  const [went, setWent] = useState(0);
  const working = atWork(state);
  const hash = window.location.hash;
  useEffect(() => {
    if (sent === null) return;
    const stayed = sent.runId === runId && sent.hash === window.location.hash;
    if (stayed && !working) return;
    setSent(null);
    if (!stayed) return;
    release();
    replaceHash(runHref(runId));
    setWent((n) => n + 1);
  }, [sent, working, runId, hash]);
  const sendBack: SendBack = () => {
    const from = { runId, hash: window.location.hash };
    return () => setSent(from);
  };
  return { sendBack, went };
}

// The view the page went to takes the focus when what the person pressed is gone with the old view.
// That view can come later than the move: a plan is shown until the events of its decision are there.
export function useFocusAfterMove(shown: RunTab | undefined, went: number, moved: { current: boolean }) {
  const last = useRef(shown);
  useEffect(() => {
    const from = last.current;
    last.current = shown;
    if (!moved.current || from === shown) return;
    moved.current = false;
    // After a dialog or a popover that closes has given the focus back.
    setTimeout(() => {
      if (document.activeElement === null || document.activeElement === document.body) document.querySelector<HTMLElement>("[role=tabpanel][data-state=active]")?.focus({ preventScroll: true });
    }, 0);
  }, [shown, went]);
}
