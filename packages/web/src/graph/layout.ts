export const NODE_WIDTH = 280;
export const NODE_HEIGHT = 138;
export const GAP_X = 64;
export const GAP_Y = 18;

export type Point = { x: number; y: number };

export type TreeLayout = {
  positions: ReadonlyMap<string, Point>;
  width: number;
  height: number;
};

/**
 * Left-to-right tree: the column is the depth, and every leaf takes the next row in depth-first order.
 * A parent sits on the row of its first child instead of the middle of its children. This keeps the
 * layout stable while a run is live: a new node is always the last child of its parent, so it never moves
 * a node that comes before it in depth-first order, and the nodes after it only move down by one row.
 * A parent that gets its first child does not move anything at all.
 *
 * Children keep the order of `nodes` (the order they started in). A node whose parent is not in the list
 * is laid out as one more root below the others.
 */
export function layoutTree(nodes: readonly { id: string; parentId: string | null }[]): TreeLayout {
  const ids = new Set(nodes.map((n) => n.id));
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const n of nodes) {
    if (n.parentId !== null && n.parentId !== n.id && ids.has(n.parentId)) {
      const list = children.get(n.parentId);
      if (list) list.push(n.id);
      else children.set(n.parentId, [n.id]);
    } else {
      roots.push(n.id);
    }
  }

  const positions = new Map<string, Point>();
  let row = 0;
  let maxDepth = 0;
  const place = (rootId: string) => {
    const stack: [string, number][] = [[rootId, 0]];
    while (stack.length > 0) {
      const top = stack.pop();
      if (!top) break;
      const [id, depth] = top;
      if (positions.has(id)) continue;
      positions.set(id, { x: depth * (NODE_WIDTH + GAP_X), y: row * (NODE_HEIGHT + GAP_Y) });
      maxDepth = Math.max(maxDepth, depth);
      const kids = (children.get(id) ?? []).filter((k) => !positions.has(k));
      if (kids.length === 0) row += 1;
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i] ?? "", depth + 1]);
    }
  };
  for (const id of roots) place(id);
  // Nodes on a parent cycle are unreachable from a root; give them rows of their own.
  for (const n of nodes) if (!positions.has(n.id)) place(n.id);

  return {
    positions,
    width: positions.size === 0 ? 0 : maxDepth * (NODE_WIDTH + GAP_X) + NODE_WIDTH,
    height: row === 0 ? 0 : row * (NODE_HEIGHT + GAP_Y) - GAP_Y,
  };
}

export const READABLE_ZOOM = 0.45;

export type Viewport = { x: number; y: number; zoom: number };

/**
 * The automatic view while the user has not moved the graph. A tree that fits at a readable zoom is shown
 * whole and centred. A bigger one is shown at a readable zoom on `focus` (the newest working node), or on
 * the top of the tree when nothing works; the "fit view" button still shows everything.
 */
export function autoViewport(layout: TreeLayout, pane: { width: number; height: number }, focus: Point | null, padding = 0.12): Viewport {
  const w = Math.max(layout.width, 1);
  const h = Math.max(layout.height, 1);
  const fit = Math.min(pane.width / (w * (1 + 2 * padding)), pane.height / (h * (1 + 2 * padding)), 1);
  if (fit >= READABLE_ZOOM) return { x: (pane.width - w * fit) / 2, y: (pane.height - h * fit) / 2, zoom: fit };
  const zoom = Math.max(READABLE_ZOOM, Math.min(0.8, pane.width / (w * (1 + 2 * padding))));
  const x = w * zoom <= pane.width ? (pane.width - w * zoom) / 2 : 32;
  if (!focus) return { x, y: 32, zoom };
  const y = pane.height / 2 - (focus.y + NODE_HEIGHT / 2) * zoom;
  return { x: w * zoom <= pane.width ? x : pane.width / 2 - (focus.x + NODE_WIDTH / 2) * zoom, y: Math.min(32, y), zoom };
}
