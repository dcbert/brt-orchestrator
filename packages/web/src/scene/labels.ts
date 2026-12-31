export type LabelCandidate = {
  id: string;
  // Screen position of the node centre, in CSS pixels.
  x: number;
  y: number;
  // Node radius on screen.
  r: number;
  w: number;
  h: number;
  priority: number;
  // A station: the label stands under it (y), or over it (top), and shows even when both places are taken.
  station?: { top: number };
};

export type PlacedLabel = { id: string; left: number; top: number };

export type Viewport = { width: number; height: number; margin: number };

type Rect = { l: number; t: number; r: number; b: number };

const GAP = 6;

function overlaps(a: Rect, b: Rect): boolean {
  return a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
}

// From this priority on a label may cover a block: it was asked for.
export const OVER_BLOCKS = 3e6;

/**
 * Greedy placement by priority: each label tries right, left, above and below its node and is dropped when
 * every spot leaves the viewport or covers a label already placed. Readability wins over completeness.
 */
export function placeLabels(
  candidates: readonly LabelCandidate[],
  viewport: Viewport,
  budget: number,
  obstacles: readonly { left: number; top: number; width: number; height: number }[] = [],
  // Kept clear too, except by the label of the node the person points at or chose.
  blocks: readonly { left: number; top: number; width: number; height: number }[] = [],
): PlacedLabel[] {
  const sorted = [...candidates].sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
  const placed: PlacedLabel[] = [];
  const rects: Rect[] = obstacles.map((o) => ({ l: o.left, t: o.top, r: o.left + o.width, b: o.top + o.height }));
  const { width, height, margin } = viewport;
  const kept: Rect[] = blocks.map((o) => ({ l: o.left, t: o.top, r: o.left + o.width, b: o.top + o.height }));
  for (const c of sorted) {
    if (placed.length >= budget) break;
    const spots: [number, number][] = c.station
      ? [
          [c.x - c.w / 2, c.y + GAP],
          [c.x - c.w / 2, c.station.top - GAP - c.h],
          [c.x - c.w / 2, c.y - c.h - GAP],
        ]
      : [
          [c.x + c.r + GAP, c.y - c.h / 2],
          [c.x - c.r - GAP - c.w, c.y - c.h / 2],
          [c.x - c.w / 2, c.y - c.r - GAP - c.h],
          [c.x - c.w / 2, c.y + c.r + GAP],
        ];
    const free = ([l, t]: [number, number], clear: boolean) => {
      const rect = { l, t, r: l + c.w, b: t + c.h };
      if (rect.l < margin || rect.t < margin || rect.r > width - margin || rect.b > height - margin) return false;
      if (rects.some((o) => overlaps(o, rect))) return false;
      return !clear || !kept.some((o) => overlaps(o, rect));
    };
    // The name of a station takes a spot over another station only when it has no clear one.
    const spot = spots.find((s) => free(s, c.priority < OVER_BLOCKS)) ?? (c.station ? spots.find((s) => free(s, false)) : undefined);
    if (spot === undefined) continue;
    const [l, t] = spot;
    rects.push({ l, t, r: l + c.w, b: t + c.h });
    placed.push({ id: c.id, left: l, top: t });
  }
  return placed;
}

export const LABEL_FONT_PX = 14;
// Average advance of the UI sans font at LABEL_FONT_PX; widths are estimated so no frame reads layout.
const CHAR_PX = 7.4;
export const LABEL_MAX_W = 280;
export const labelHeight = (lines: number) => (lines > 1 ? 46 : 26);

export function estimateLabelWidth(lines: readonly string[]): number {
  const chars = Math.max(...lines.map((l) => l.length), 1);
  return Math.min(LABEL_MAX_W, Math.ceil(chars * CHAR_PX) + 14);
}

export function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
