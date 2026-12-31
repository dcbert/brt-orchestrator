import { describe, expect, it } from "vitest";
import { placeLabels } from "./labels.ts";
import { DEFAULT_PULSE_COLORS, DEFAULT_STATUS_COLORS, markerCounts, nodeRadius, resolvePalette, SIZE, STATUS_STYLE, STATUSES } from "./mapping.ts";

describe("nodeRadius", () => {
  it("grows with tokens on a log scale and is clamped", () => {
    expect(nodeRadius(0, "subagent")).toBe(SIZE.min);
    expect(nodeRadius(1000, "subagent")).toBe(SIZE.min);
    expect(nodeRadius(1_000_000, "subagent")).toBe(SIZE.max);
    expect(nodeRadius(1e9, "subagent")).toBe(SIZE.max);
    const r10k = nodeRadius(10_000, "subagent");
    const r100k = nodeRadius(100_000, "subagent");
    expect(r100k - r10k).toBeCloseTo(r10k - SIZE.min, 9);
  });

  it("uses a fixed size when tokens are not reported, and a larger core for the main agent", () => {
    expect(nodeRadius(null, "subagent")).toBe(SIZE.unknown);
    expect(nodeRadius(null, "session")).toBeCloseTo(SIZE.unknown * SIZE.mainFactor, 9);
  });
});

describe("resolvePalette", () => {
  it("prefers node variables, then run status variables, then defaults", () => {
    const vars: Record<string, string> = {
      "--color-node-working": " #112233 ",
      "--color-works": "#445566",
      "--color-muted": "#00FF00",
      "--color-failed": "rgb(1 2 3)",
      "--color-pulse-edit": "#abcdef",
    };
    const p = resolvePalette((name) => vars[name] ?? "");
    expect(p.status.working).toBe("#112233");
    expect(p.status.done).toBe("#00ff00");
    // Not a #rrggbb value: ignored.
    expect(p.status.failed).toBe(DEFAULT_STATUS_COLORS.failed);
    expect(p.status.stopped).toBe(DEFAULT_STATUS_COLORS.stopped);
    expect(p.pulse.edit).toBe("#abcdef");
    expect(p.pulse.read).toBe(DEFAULT_PULSE_COLORS.read);
  });

  it("gives every status a distinct colour by default", () => {
    expect(new Set(Object.values(DEFAULT_STATUS_COLORS)).size).toBe(STATUSES.length);
    expect(new Set(Object.values(DEFAULT_PULSE_COLORS)).size).toBe(Object.keys(DEFAULT_PULSE_COLORS).length);
  });
});

describe("status style", () => {
  it("tells statuses apart without colour", () => {
    const signature = (s: (typeof STATUSES)[number]) => {
      const st = STATUS_STYLE[s];
      return `${st.shape}/${st.ring}/${st.brightness > 0.9 ? "bright" : "dim"}`;
    };
    expect(new Set(STATUSES.map(signature)).size).toBe(STATUSES.length);
    expect(STATUS_STYLE.working.breathe).toBe(true);
    expect(STATUS_STYLE.done.brightness).toBeLessThan(STATUS_STYLE.working.brightness);
  });

  it("caps trouble markers per node", () => {
    expect(markerCounts({ errorCount: 9, deniedCount: 1 })).toEqual({ errors: 4, denied: 1 });
  });
});

describe("placeLabels", () => {
  const box = { w: 80, h: 20, r: 6 };
  it("places by priority and drops labels that would overlap", () => {
    const placed = placeLabels(
      [
        { id: "low", x: 100, y: 100, priority: 1, ...box },
        { id: "high", x: 102, y: 100, priority: 10, ...box },
        { id: "far", x: 400, y: 300, priority: 0, ...box },
      ],
      { width: 800, height: 600, margin: 8 },
      10,
    );
    expect(placed.map((p) => p.id)).toEqual(["high", "low", "far"]);
    const [a, b] = placed;
    // The second label moved to another side instead of covering the first.
    expect(a && b && (Math.abs(a.left - b.left) >= 80 || Math.abs(a.top - b.top) >= 20)).toBe(true);
  });

  it("keeps labels inside the viewport and respects the budget", () => {
    const placed = placeLabels(
      [
        { id: "edge", x: 795, y: 300, priority: 5, ...box },
        { id: "x", x: 200, y: 200, priority: 4, ...box },
        { id: "y", x: 400, y: 400, priority: 3, ...box },
      ],
      { width: 800, height: 600, margin: 8 },
      2,
    );
    expect(placed).toHaveLength(2);
    const edge = placed.find((p) => p.id === "edge");
    expect(edge && edge.left + 80 <= 792).toBe(true);
  });
});
