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

export function buildPartition(barrier, W, H, tinyMax) {
  const N = W * H;
  const label = new Int32Array(N);
  const first = [null];
  for (let i = 0; i < N; i++) {
    if (barrier[i] || label[i]) continue;
    const id = first.length;
    const r = floodFill(barrier, label, W, H, i % W, (i / W) | 0, id);
    first.push({ area: r.count, seed: i });
  }

  // Drop tiny shapes.
  const tiny = new Uint8Array(first.length);
  for (let id = 1; id < first.length; id++) if (first[id].area <= tinyMax) tiny[id] = 1;
  for (let i = 0; i < N; i++) if (tiny[label[i]]) label[i] = 0;

  // Grow every shape into the unlabeled pixels, breadth first.
  const queue = new Int32Array(N);
  let qh = 0, qt = 0;
  for (let i = 0; i < N; i++) if (label[i]) queue[qt++] = i;
  while (qh < qt) {
    const i = queue[qh++];
    const l = label[i];
    const x = i % W;
    if (x > 0 && !label[i - 1]) { label[i - 1] = l; queue[qt++] = i - 1; }
    if (x < W - 1 && !label[i + 1]) { label[i + 1] = l; queue[qt++] = i + 1; }
    if (i >= W && !label[i - W]) { label[i - W] = l; queue[qt++] = i - W; }
    if (i < N - W && !label[i + W]) { label[i + W] = l; queue[qt++] = i + W; }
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
  return { x: R.x0, y: R.y0, w, h, mask, area: R.area };
}

/** Small dark specks (scan dust) that aren't lines or printed numbers. */
export function dustMask(gray, W, H, maxArea) {
  const N = W * H;
  const open = new Uint8Array(N);
  for (let i = 0; i < N; i++) open[i] = gray[i] < 235 ? 0 : 1; // fill where 0 = dark
  const comp = new Int32Array(N);
  const dust = new Uint8Array(N);
  let id = 1;
  for (let i = 0; i < N; i++) {
    if (open[i] || comp[i]) continue;
    const r = floodFill(open, comp, W, H, i % W, (i / W) | 0, id);
    if (r.count <= maxArea) {
      for (let y = r.minY; y <= r.maxY; y++) for (let x = r.minX; x <= r.maxX; x++) {
        const j = y * W + x;
        if (comp[j] === id) dust[j] = 1;
      }
    }
    id++;
  }
  return dust;
}
