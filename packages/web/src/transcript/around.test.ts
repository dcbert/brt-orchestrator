import type { Event } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { stored } from "../testing/fixtures.ts";
import { changeAt, editedIn, judgedAfter } from "./around.ts";
import { buildTranscript } from "./build.ts";
import { chaptersOf } from "./chapters.ts";

const start = (stage: string, round: number) => ({ type: "stage.started", stage, round }) as Event;
const end = (stage: string, round: number) => ({ type: "stage.ended", stage, outcome: "passed", round }) as Event;
const diff = (round: number) => ({ type: "diff.captured", round, tree: "a".repeat(40), files: [], patch: `patch ${round}`, truncated: false }) as unknown as Event;
const items = (...events: Event[]) => buildTranscript(events.map((e, i) => stored(i + 1, e)));

const chapters = chaptersOf(
  items(start("implement", 1), end("implement", 1), start("gates", 1), diff(1), end("gates", 1), start("review", 1), end("review", 1), start("fix", 1), end("fix", 1), start("gates", 2), diff(2), end("gates", 2)),
);
const round = (at: number) => changeAt(chapters, at).map((d) => d.round);

describe("what belongs to a station", () => {
  it("is the change captured after a build, in a check, and before a review", () => {
    expect(chapters.map((c) => c.stage)).toEqual(["implement", "gates", "review", "fix", "gates"]);
    expect(chapters.map((_, i) => round(i))).toEqual([[1], [1], [1], [2], [2]]);
  });

  it("is never the change of a later build", () => {
    const stopped = chaptersOf(items(start("implement", 1), end("implement", 1), start("fix", 1), end("fix", 1), start("gates", 1), diff(1), end("gates", 1)));
    expect(changeAt(stopped, 0)).toEqual([]);
  });

  it("is, for a build, the check and the review up to the next build", () => {
    expect(judgedAfter(chapters, 0).map((c) => c.stage)).toEqual(["gates", "review"]);
    expect(judgedAfter(chapters, 1)).toEqual([]);
    expect(judgedAfter(chapters, 3).map((c) => c.round)).toEqual([2]);
  });

  it("adds up the edits of one file and leaves out a call that failed", () => {
    const edit = (id: string, path: string, is_error = false): Event[] => [
      { type: "tool.started", tool_use_id: id, name: "Edit", input: { file_path: path, old_string: "a", new_string: "b\nc" } },
      { type: "tool.finished", tool_use_id: id, is_error, output: "", truncated: false },
    ];
    expect(editedIn(items(...edit("1", "/w/a.ts"), ...edit("2", "/w/a.ts"), ...edit("3", "/w/b.ts", true)))).toMatchObject([{ path: "/w/a.ts", added: 4, removed: 2 }]);
  });
});
