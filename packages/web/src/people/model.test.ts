import type { Event } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { actorLabel } from "../memory/model.ts";
import { buildTranscript } from "../transcript/build.ts";
import { stored } from "../testing/fixtures.ts";
import { byPerson, personText, runPeople } from "./model.ts";

const plain = (text: string) => text.replace(/[\u2068\u2069]/g, "");
const ana = { login: "aaaaaaaa", user: "ana", name: "Ana Rossi" };
const typed = { login: "bbbbbbbb", name: "Ana Rossi" };
const events = (...list: Event[]) => list.map((e, i) => stored(i + 1, e, { origin: "orchestrator" }));

describe("the person behind an action", () => {
  it("never shows a typed name as a user, and says when nobody is recorded", () => {
    expect(plain(personText(ana))).toBe("Ana Rossi (user ana)");
    expect(plain(personText(typed))).toBe("shared login bbbbbbbb, typed “Ana Rossi”, not checked");
    for (const actor of [undefined, { login: "bbbbbbbb" }, { login: "no-login" }]) {
      expect(personText(actor)).toBe("not recorded");
      expect(byPerson(actor)).toBe("person not recorded");
    }
  });

  it("finds who evaluated and who stopped a run, and takes a discard for no stop", () => {
    const evaluation = (decision: "approve" | "request_changes" | "discard", by?: typeof ana): Event => ({ type: "evaluation.recorded", decision, override: false, ...(by ? { by } : {}) });
    expect(runPeople([])).toEqual({ evaluated: null, approved: null, stopped: null });
    expect(runPeople(events(evaluation("request_changes"), evaluation("approve", ana)))).toEqual({ evaluated: { by: ana }, approved: { by: ana }, stopped: null });
    expect(runPeople(events(evaluation("discard", ana), { type: "run.state_changed", state: "discarded", by: ana }))).toEqual({ evaluated: { by: ana }, approved: null, stopped: null });
    expect(runPeople(events({ type: "run.state_changed", state: "discarded", by: ana })).stopped).toEqual({ by: ana });
    // The server ended it: nobody stopped it.
    expect(runPeople(events({ type: "run.state_changed", state: "discarded" })).stopped).toBeNull();
    expect(runPeople(events({ type: "run.stop_requested" })).stopped).toEqual({ by: undefined });
    expect(runPeople(events({ type: "run.stop_requested", by: ana }, { type: "run.stop_requested", taken_back: true, by: ana })).stopped).toBeNull();
  });

  it("names the person in the transcript, and nobody on a state change of the server", () => {
    const items = buildTranscript(
      events(
        { type: "evaluation.recorded", decision: "approve", override: false, by: ana },
        { type: "cost_limit.changed", to: 5, spent: 1, by: typed },
        { type: "run.stop_requested" },
        { type: "stage.started", stage: "implement", message: "go on", by: ana },
        { type: "stage.started", stage: "implement" },
        { type: "run.state_changed", state: "discarded", by: ana },
        { type: "run.state_changed", state: "running" },
      ),
    ).map((item) => plain(("by" in item ? item.by : "messageBy" in item ? item.messageBy : undefined) ?? "none"));
    expect(items).toEqual(["by Ana Rossi (user ana)", "by shared login bbbbbbbb, typed “Ana Rossi”, not checked", "person not recorded", "by Ana Rossi (user ana)", "none", "by Ana Rossi (user ana)", "none"]);
  });

  it("shows the user of a memory log line", () => {
    expect([actorLabel("person", "ana"), actorLabel("person"), actorLabel("orchestrator")]).toEqual(["User ana", "A person, not recorded", "The orchestrator"]);
  });
});
