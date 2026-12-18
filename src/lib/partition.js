// Trace the page into shapes so that every pixel belongs to exactly one shape.
//
// 1. Open paper between the lines is labeled into shapes.
// 2. Tiny shapes (pockets where lines meet, specks, holes inside printed
//    numbers) are dropped so they can join the shape around them.
// 3. Every remaining pixel (the lines themselves, the printed numbers and
//    the dropped pockets) is given to the nearest shape, growing all shapes
//    outward at the same speed. A line's center becomes the exact seam
//    between the two shapes on either side.
//
// Filling a shape then means coloring exactly its pixels: no overlap with
// the neighbours, no white gaps, nothing to bleed.

import { floodFill } from './fill.js';

export function buildPartition(barrier, W, H, tinyMax, core = null) {
  const N = W * H;
  const label = new Int32Array(N);
  const first = [null];
  for (let i = 0; i < N; i++) {
    if (barrier[i] || label[i]) continue;
    const id = first.length;
    const r = floodFill(barrier, label, W, H, i % W, (i / W) | 0, id);
    first.push({ area: r.count, seed: i });
  }

  // Tiny shapes (pockets where lines meet, specks, holes in numbers) grow
  // like the rest, then each joins one neighbor whole (below), so a pocket
  // is never split down the middle of open paper, where no line shows.
  const tiny = new Uint8Array(first.length);
  for (let id = 1; id < first.length; id++) if (first[id].area <= tinyMax) tiny[id] = 1;

  // Grow every shape into the unlabeled pixels, breadth first. With `core`
  // (the drawn line itself), shapes first take the ink on their own side of
  // the line and only then the line, so where two shapes meet is always
  // under the drawn line: paint reaches the line and never stops short of it.
  const queue = new Int32Array(N);
  const grow = (wall) => {
    let qh = 0, qt = 0;
    for (let i = 0; i < N; i++) if (label[i]) queue[qt++] = i;
    const open = (j) => !label[j] && !(wall && wall[j]);
    while (qh < qt) {
      const i = queue[qh++];
      const l = label[i];
      const x = i % W;
      if (x > 0 && open(i - 1)) { label[i - 1] = l; queue[qt++] = i - 1; }
      if (x < W - 1 && open(i + 1)) { label[i + 1] = l; queue[qt++] = i + 1; }
      if (i >= W && open(i - W)) { label[i - W] = l; queue[qt++] = i - W; }
      if (i < N - W && open(i + W)) { label[i + W] = l; queue[qt++] = i + W; }
    }
  };
  if (core && core.length === N) grow(core);
  grow(null);

  // Each tiny shape joins the neighbor it shares the most edge with (smallest
  // first, so a cluster of pockets ends up in one real shape).
  const T = first.length;
  const into = Int32Array.from({ length: T }, (_, i) => i);
  const top = (a) => { while (into[a] !== a) a = into[a] = into[into[a]]; return a; };
  let anyTiny = false;
  for (let id = 1; id < T; id++) if (tiny[id]) { anyTiny = true; break; }
  if (anyTiny) {
    const touch = new Map(); // tiny id -> Map(neighbor id -> shared edge)
    // a pocket cut off only by the gap closing (no drawn line between) goes
    // with the shape it opens into, far before one across a drawn line
    const add = (a, b, k) => {
      let m = touch.get(a);
      if (!m) touch.set(a, (m = new Map()));
      m.set(b, (m.get(b) || 0) + k);
    };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, a = label[i];
      if (!a) continue;
      for (const j of [x < W - 1 ? i + 1 : -1, y < H - 1 ? i + W : -1]) {
        if (j < 0) continue;
        const b = label[j];
        if (!b || b === a) continue;
        const k = core && (core[i] || core[j]) ? 1 : 12;
        if (tiny[a]) add(a, b, k);
        if (tiny[b]) add(b, a, k);
      }
    }
    const order = [];
    for (let id = 1; id < T; id++) if (tiny[id]) order.push(id);
    order.sort((a, b) => first[a].area - first[b].area);
    for (const id of order) {
      const m = touch.get(id);
      if (!m) { tiny[id] = 0; continue; } // alone: it stays a shape
      // shared edge per real target (neighbors that already joined count for their target)
      const sum = new Map();
      for (const [b, n] of m) { const r = top(b); if (r !== id) sum.set(r, (sum.get(r) || 0) + n); }
      let best = 0, bn = -1;
      for (const [r, n] of sum) if (n > bn || (n === bn && !tiny[r] && tiny[best])) { best = r; bn = n; }
      if (best) into[id] = best; else tiny[id] = 0;
    }
    for (let i = 0; i < N; i++) { const l = label[i]; if (l && tiny[l]) label[i] = top(l); }
  }

  // Final size and bounds of each shape.
  const regions = first.map((f, id) => (id && !tiny[id]
    ? { id, area: 0, x0: W, y0: H, x1: -1, y1: -1, seed: f.seed, openArea: f.area }
    : null));
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const R = regions[label[row + x]];
      if (!R) continue;
      R.area++;
      if (x < R.x0) R.x0 = x;
      if (x > R.x1) R.x1 = x;
      if (y < R.y0) R.y0 = y;
      if (y > R.y1) R.y1 = y;
    }
  }
  return { label, regions };
}

/** Pixels of shape `id` as { x, y, w, h, mask } (mask is 1 inside). */
export function shapeMask(part, W, id) {
  const R = part.regions[id];
  if (!R) return null;
  const w = R.x1 - R.x0 + 1, h = R.y1 - R.y0 + 1;
  const mask = new Uint8Array(w * h);
  const L = part.label;
  for (let y = 0; y < h; y++) {
    const row = (R.y0 + y) * W + R.x0;
    for (let x = 0; x < w; x++) if (L[row + x] === id) mask[y * w + x] = 1;
  }
  return { id, x: R.x0, y: R.y0, w, h, mask, area: R.area };
}
