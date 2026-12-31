import type { AutoDeliveryActor, Run, RunClaim } from "@brt/protocol";
import { actorText } from "../auto-delivery/settings-model.ts";
import { isUnknownEvent, type FeedEvent } from "../feed/feed-event.ts";

export const NOT_RECORDED = "not recorded";

// Only a user or a typed name names a person: the id of a login says nothing to a reader.
const named = (actor: AutoDeliveryActor | undefined): actor is AutoDeliveryActor => actor !== undefined && (actor.user !== undefined || actor.name !== undefined || actor.login === "orchestrator");

export const personText = (actor: AutoDeliveryActor | undefined): string => (named(actor) ? actorText(actor) : NOT_RECORDED);

// Behind a text about something a person did.
export const byPerson = (actor: AutoDeliveryActor | undefined): string => (named(actor) ? `by ${actorText(actor)}` : `person ${NOT_RECORDED}`);

export const claimantText = (claim: RunClaim): string => actorText({ login: "unknown", name: claim.name, user: claim.user });

export const startedOrClaimed = (run: Run, user: string): boolean => run.started_by?.user === user || run.claimed_by?.user === user;

export interface RunPeople {
  // null: it did not happen. An actor of undefined: it happened, and the person is not recorded.
  evaluated: { by: AutoDeliveryActor | undefined } | null;
  approved: { by: AutoDeliveryActor | undefined } | null;
  stopped: { by: AutoDeliveryActor | undefined } | null;
}

// The last of each kind counts.
export function runPeople(events: readonly FeedEvent[]): RunPeople {
  let discarded = false;
  const people: RunPeople = { evaluated: null, approved: null, stopped: null };
  for (const e of events) {
    if (isUnknownEvent(e)) continue;
    const event = e.envelope.event;
    if (event.type === "evaluation.recorded") {
      discarded = event.decision === "discard";
      people.evaluated = { by: event.by };
      people.approved = event.decision === "approve" ? { by: event.by } : null;
    } else if (event.type === "run.stop_requested") people.stopped = event.taken_back === true ? null : { by: event.by };
    // A stop of a run that no machine works on has only the state change. A discard in the evaluation has one too.
    else if (event.type === "run.state_changed" && event.state === "discarded" && event.by !== undefined && !discarded) people.stopped ??= { by: event.by };
  }
  return people;
}
