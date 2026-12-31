import { describe, expect, it } from "vitest";
import { OVER_BLOCKS, placeLabels, type LabelCandidate } from "./labels.ts";

const view = { width: 600, height: 400, margin: 8 };
const run = (priority: number): LabelCandidate => ({ id: "run", x: 300, y: 200, r: 4, w: 80, h: 26, priority });
const everywhere = [{ left: 0, top: 0, width: 600, height: 400 }];

describe("labels and stations", () => {
  it("keeps a run label off the stations, unless the person asked for it", () => {
    expect(placeLabels([run(1e6)], view, 8, [], everywhere)).toEqual([]);
    expect(placeLabels([run(OVER_BLOCKS)], view, 8, [], everywhere)).toHaveLength(1);
  });

  it("puts the name of a station under it, else over it, and never drops it for a station", () => {
    const station: LabelCandidate = { id: "m", x: 300, y: 250, r: 0, w: 80, h: 26, priority: 1.5e6, station: { top: 150 } };
    expect(placeLabels([station], view, 8, [], everywhere)).toEqual([{ id: "m", left: 260, top: 256 }]);
    expect(placeLabels([station], view, 8, [{ left: 0, top: 250, width: 600, height: 150 }])).toEqual([{ id: "m", left: 260, top: 118 }]);
  });
});
