// Redrawing a scanned page as clean lines (runs in a worker; no DOM here).
//
// 1. findCrop: the picture's bounding box, so the margins, page number and
//    color key are left out (the key is read from the full page first).
// 2. traceLines: every line is thinned to its center and turned into smooth
//    polylines, drawn later as even-width strokes. Small marks that aren't
//    part of the line network (the printed numbers, dots, tiny details) and
//    solid black areas are kept as cleaned pixels instead, so nothing that
//    isn't a line is ever turned into one.

import { floodFill } from './fill.js';
import { dilate, makeBarrier } from './imageproc.js';

export const REDRAW_VERSION = 4;

// ------------------------------------------------------------------ crop

/**
 * Bounding box of the picture on a full page, or null if it isn't clear.
 *   gray        cleaned page (0-255), full size
 *   legendTop   y of the top of the color key (nothing at or below it is kept)
 */
export function findCrop(gray, W, H, { threshold = 240, gap = 1, legendTop = null } = {}) {
  const N = W * H;
  const b = makeBarrier(gray, W, H, threshold, gap);
  // Open paper reachable from the page edge is margin.
  const margin = new Uint8Array(N);
  const seed = (x, y) => { if (!b[y * W + x] && !margin[y * W + x]) floodFill(b, margin, W, H, x, y, 1); };
  for (let x = 0; x < W; x += 4) { seed(x, 0); seed(x, H - 1); }
  for (let y = 0; y < H; y += 4) { seed(0, y); seed(W - 1, y); }
  // Everything else (the drawing, its lines, the key, the page number) in
  // connected pieces.
  const comp = new Int32Array(N);
  const pieces = [null];
  for (let i = 0; i < N; i++) {
    if (margin[i] || comp[i]) continue;
    const r = floodFill(margin, comp, W, H, i % W, (i / W) | 0, pieces.length);
    pieces.push({ count: r.count, x0: r.minX, y0: r.minY, x1: r.maxX, y1: r.maxY });
  }
  const below = (p) => legendTop != null && p.y0 >= legendTop - Math.round(H * 0.01);
  let main = null;
  for (let k = 1; k < pieces.length; k++) {
    const p = pieces[k];
    if (below(p)) continue;
    if (!main || p.count > main.count) main = p;
  }
  if (!main || main.count < N * 0.005) return null;
  const box = { x0: main.x0, y0: main.y0, x1: main.x1, y1: main.y1 };
  // Separate parts of the drawing right next to the main part.
  const ex = Math.round(Math.max(W, H) * 0.01);
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 1; k < pieces.length; k++) {
      const p = pieces[k];
      if (p === main || p.count < main.count * 0.004 || below(p)) continue;
      if (p.x1 < box.x0 - ex || p.x0 > box.x1 + ex || p.y1 < box.y0 - ex || p.y0 > box.y1 + ex) continue;
      box.x0 = Math.min(box.x0, p.x0); box.y0 = Math.min(box.y0, p.y0);
      box.x1 = Math.max(box.x1, p.x1); box.y1 = Math.max(box.y1, p.y1);
    }
  }
  const pad = Math.round(Math.max(W, H) * 0.006);
  let x0 = Math.max(0, box.x0 - pad), y0 = Math.max(0, box.y0 - pad);
  let x1 = Math.min(W - 1, box.x1 + pad), y1 = Math.min(H - 1, box.y1 + pad);
  if (legendTop != null && y1 >= legendTop) y1 = Math.max(y0, legendTop - 1);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  if (w * h < N * 0.25 || w < W * 0.4 || h < H * 0.4) return null;
  if (w >= W - 2 && h >= H - 2) return null; // nothing to cut
  return { x: x0, y: y0, w, h };
}

// ------------------------------------------------------------------ helpers

/** Chamfer (3-4) distance to the nearest 0 pixel; 3 = one pixel. */
function distance(img, W, H) {
  const N = W * H, d = new Uint16Array(N);
  const BIG = 60000;
  for (let i = 0; i < N; i++) d[i] = img[i] ? BIG : 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (!d[i]) continue;
    let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 3); else v = Math.min(v, 3);
    if (y > 0) {
      v = Math.min(v, d[i - W] + 3);
      v = x > 0 ? Math.min(v, d[i - W - 1] + 4) : Math.min(v, 4);
      v = x < W - 1 ? Math.min(v, d[i - W + 1] + 4) : Math.min(v, 4);
    } else v = Math.min(v, 3);
    d[i] = v;
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x; if (!d[i]) continue;
    let v = d[i];
    if (x < W - 1) v = Math.min(v, d[i + 1] + 3); else v = Math.min(v, 3);
    if (y < H - 1) {
      v = Math.min(v, d[i + W] + 3);
      v = x < W - 1 ? Math.min(v, d[i + W + 1] + 4) : Math.min(v, 4);
      v = x > 0 ? Math.min(v, d[i + W - 1] + 4) : Math.min(v, 4);
    } else v = Math.min(v, 3);
    d[i] = v;
  }
  return d;
}

// Neighbour order: N, NE, E, SE, S, SW, W, NW
const DX = [0, 1, 1, 1, 0, -1, -1, -1];
const DY = [-1, -1, 0, 1, 1, 1, 0, -1];

/** For each 8-bit neighbour mask: how many 8-connected groups the set neighbours form. */
const GROUPS = (() => {
  const t = new Uint8Array(256);
  for (let m = 0; m < 256; m++) {
    const seen = new Uint8Array(8);
    let g = 0;
    for (let s = 0; s < 8; s++) {
      if (!(m >> s & 1) || seen[s]) continue;
      g++;
      const st = [s]; seen[s] = 1;
      while (st.length) {
        const a = st.pop();
        for (let b = 0; b < 8; b++) {
          if (!(m >> b & 1) || seen[b]) continue;
          if (Math.max(Math.abs(DX[a] - DX[b]), Math.abs(DY[a] - DY[b])) <= 1) { seen[b] = 1; st.push(b); }
        }
      }
    }
    t[m] = g;
  }
  return t;
})();

const BITS = (() => { const t = new Uint8Array(256); for (let m = 0; m < 256; m++) { let c = 0; for (let k = 0; k < 8; k++) c += m >> k & 1; t[m] = c; } return t; })();

function maskAt(s, W, H, i) {
  const x = i % W, y = (i / W) | 0;
  let m = 0;
  for (let k = 0; k < 8; k++) {
    const xx = x + DX[k], yy = y + DY[k];
    if (xx >= 0 && yy >= 0 && xx < W && yy < H && s[yy * W + xx]) m |= 1 << k;
  }
  return m;
}

/** Zhang-Suen thinning, in place (border rows/columns are left alone). */
function thin(img, W, H) {
  let cand = [];
  for (let i = 0; i < img.length; i++) if (img[i]) {
    const x = i % W, y = (i / W) | 0;
    if (x > 0 && y > 0 && x < W - 1 && y < H - 1) cand.push(i);
  }
  const del = [];
  for (let iter = 0; iter < 200; iter++) {
    let changed = 0;
    for (let step = 0; step < 2; step++) {
      del.length = 0;
      for (const i of cand) {
        if (!img[i]) continue;
        const p2 = img[i - W], p3 = img[i - W + 1], p4 = img[i + 1], p5 = img[i + W + 1];
        const p6 = img[i + W], p7 = img[i + W - 1], p8 = img[i - 1], p9 = img[i - W - 1];
        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (B < 2 || B > 6) continue;
        const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
        if (A !== 1) continue;
        if (step === 0 ? (p2 && p4 && p6) || (p4 && p6 && p8) : (p2 && p4 && p8) || (p2 && p6 && p8)) continue;
        del.push(i);
      }
      for (const i of del) img[i] = 0;
      changed += del.length;
    }
    if (!changed) break;
    cand = cand.filter((i) => img[i]);
  }
  // Make the skeleton 8-thin: drop pixels whose neighbours stay connected
  // without them (the corners of staircases).
  for (let pass = 0; pass < 3; pass++) {
    let removed = 0;
    for (const i of cand) {
      if (!img[i]) continue;
      const m = maskAt(img, W, H, i);
      const c = BITS[m];
      if (c >= 2 && c <= 6 && GROUPS[m] === 1) { img[i] = 0; removed++; }
    }
    if (!removed) break;
  }
  return img;
}

/** Ramer-Douglas-Peucker on [x0,y0,x1,y1,...]. */
function simplify(pts, eps) {
  const n = pts.length / 2;
  if (n <= 2) return pts;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = pts[a * 2], ay = pts[a * 2 + 1], bx = pts[b * 2], by = pts[b * 2 + 1];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
    let best = -1, bd = eps;
    for (let k = a + 1; k < b; k++) {
      const px = pts[k * 2] - ax, py = pts[k * 2 + 1] - ay;
      // (a loop that starts and ends at the same junction: distance to that point)
      const d = len > 1e-6 ? Math.abs(px * dy - py * dx) / len : Math.hypot(px, py);
      if (d > bd) { bd = d; best = k; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  const out = [];
  for (let k = 0; k < n; k++) if (keep[k]) out.push(pts[k * 2], pts[k * 2 + 1]);
  return out;
}

/** Moving-average smoothing; ends stay put (closed: wraps around). */
function smoothPts(pts, closed, k = 3) {
  const n = pts.length / 2;
  if (n < 3) return pts;
  let cur = pts.slice();
  for (let pass = 0; pass < 2; pass++) {
    const out = cur.slice();
    for (let i = 0; i < n; i++) {
      const r = closed ? k : Math.min(k, i, n - 1 - i);
      if (!r) continue;
      let sx = 0, sy = 0;
      for (let j = -r; j <= r; j++) {
        const q = closed ? (i + j + n) % n : i + j;
        sx += cur[q * 2]; sy += cur[q * 2 + 1];
      }
      out[i * 2] = sx / (2 * r + 1); out[i * 2 + 1] = sy / (2 * r + 1);
    }
    cur = out;
  }
  return cur;
}

/**
 * Pieces that sit in a crowd: marks, and small loose bits of line art (no
 * bigger than 3 number-heights), with 5 or more other small pieces within 1.5
 * number-heights of their edge that no line art cuts off.
 */
function crowdedMarks(cl, W, mode) {
  const { comp, kind, cx, cy, size } = cl;
  const big = mode * 3;
  const small = (c) => kind[c] === 1 || kind[c] === 3 || (kind[c] === 0 && size[c] <= big);
  const cell = Math.max(8, Math.ceil(mode * 1.5 + big / 2));
  const grid = new Map();
  const ids = [];
  for (let c = 1; c < kind.length; c++) {
    if (!small(c)) continue;
    ids.push(c);
    const key = Math.floor(cx[c] / cell) * 65536 + Math.floor(cy[c] / cell);
    let a = grid.get(key);
    if (!a) grid.set(key, (a = []));
    a.push(c);
  }
  // Is there line art on the straight way between two centers?
  const blocked = (a, b) => {
    const dx = cx[b] - cx[a], dy = cy[b] - cy[a];
    const steps = Math.max(2, Math.ceil(Math.hypot(dx, dy) / 2));
    for (let t = 1; t < steps; t++) {
      const x = Math.round(cx[a] + (dx * t) / steps), y = Math.round(cy[a] + (dy * t) / steps);
      const k = comp[y * W + x];
      if (k && k !== a && k !== b && kind[k] === 0 && size[k] > big) return true;
    }
    return false;
  };
  const out = new Uint8Array(kind.length);
  for (const c of ids) {
    if (kind[c] === 3) continue;
    const R = mode * 1.5 + size[c] / 2, R2 = R * R;
    const gx = Math.floor(cx[c] / cell), gy = Math.floor(cy[c] / cell);
    let near = 0;
    for (let oy = -1; oy <= 1 && near < 5; oy++) for (let ox = -1; ox <= 1 && near < 5; ox++) {
      const a = grid.get((gx + ox) * 65536 + gy + oy);
      if (!a) continue;
      for (const d of a) {
        if (d === c) continue;
        const ddx = cx[d] - cx[c], ddy = cy[d] - cy[c];
        if (ddx * ddx + ddy * ddy > R2) continue;
        if (!blocked(c, d) && ++near >= 5) break;
      }
    }
    if (near >= 5) out[c] = 1;
  }
  return out;
}

// ------------------------------------------------------------------ trace

/**
 * gray: cleaned, cropped page (0-255). print: the same area as printed (for
 * finding the numbers; defaults to gray). scale: full page long edge / 2800.
 * Returns {
 *   width       stroke width (px) to draw the lines with
 *   coords      Float32Array of x,y pairs; starts: Uint32Array, polyline k is
 *               points starts[k]..starts[k+1]-1
 *   keep        Uint32Array of (start, length, kind) runs: kind 1 = small mark
 *               (numbers, dots), kind 2 = solid black area; drawn as pixels
 *   stats
 * }
 */
export function traceLines(gray, W, H, { threshold = 240, gap = 1, scale = 1, print = null, lift = null, debug = false } = {}) {
  const f = scale, N = W * H;
  const ink = new Uint8Array(N);
  for (let i = 0; i < N; i++) ink[i] = gray[i] < threshold ? 1 : 0;

  // 1. Pieces of ink, grouped like the number reader does (grown by 1px).
  //    Marks (printed numbers, dots, small details) are found on the page as
  //    printed, exactly as the number reader sees them, so a number is never
  //    turned into a squiggle even where cleaning joined it to a line.
  const maxMark = 34 * f, speck = Math.max(4, Math.round(5.5 * f));
  const label = (src) => {
    const grown = new Uint8Array(N);
    for (let i = 0; i < N; i++) grown[i] = src[i] < threshold ? 1 : 0;
    dilate(grown, W, H, 1);
    const block = new Uint8Array(N);
    for (let i = 0; i < N; i++) block[i] = grown[i] ? 0 : 1;
    const comp = new Int32Array(N);
    const kind = [0]; // 0 line art, 1 mark, 3 speck
    const size = [0]; // longer side of each piece
    const fullness = [0]; // share of its box that the piece covers
    const cx = [0], cy = [0]; // center of its box
    for (let i = 0; i < N; i++) {
      if (!grown[i] || comp[i]) continue;
      const r = floodFill(block, comp, W, H, i % W, (i / W) | 0, kind.length);
      const w = r.maxX - r.minX + 1, h = r.maxY - r.minY + 1;
      kind.push(Math.max(w, h) <= speck ? 3 : w <= maxMark && h <= maxMark ? 1 : 0);
      size.push(Math.max(w, h));
      fullness.push(r.count / (w * h));
      cx.push((r.minX + r.maxX) / 2); cy.push((r.minY + r.maxY) / 2);
    }
    return { comp, kind, size, fullness, cx, cy };
  };
  const cl = label(gray);
  const pr = print && print !== gray ? label(print) : cl;
  // Dust: marks much smaller than the printed numbers are scan dirt, not
  // print, and a published page has none. The numbers are the most common
  // mark size, so that sets the scale (only when there are plenty of them).
  // Solid blobs (dirt) go up to a bigger size than open shapes, since a
  // number is drawn with thin strokes and never fills its box.
  let dust = 0, blob = 0, crowd = null;
  {
    const hist = new Uint32Array(Math.ceil(maxMark) + 2);
    let n = 0;
    for (let c = 1; c < cl.kind.length; c++) if (cl.kind[c] === 1) { hist[Math.min(hist.length - 1, cl.size[c])]++; n++; }
    let best = 0, mode = 0;
    for (let s = speck + 2; s < hist.length - 1; s++) {
      const v = hist[s - 1] + hist[s] + hist[s + 1];
      if (v > best) { best = v; mode = s; }
    }
    if (n >= 20 && best >= 10) { dust = Math.round(mode * 0.45); blob = Math.round(mode * 0.75); }
    // Grain: a patch of scan noise is a crowd of marks and specks in one open
    // area, while printed numbers stand apart (or are kept apart by lines).
    // A mark with many pieces close by that no line separates is grain.
    if (dust) crowd = crowdedMarks(cl, W, mode);
  }
  const keepKind = new Uint8Array(N); // 1 mark, 2 solid
  const line = new Uint8Array(N);
  let marks = 0, dusted = 0;
  for (let i = 0; i < N; i++) {
    if (!ink[i]) continue;
    // a number found in the sharp print first (see spot.js): print, never line
    if (lift && lift[i]) { keepKind[i] = 1; marks++; continue; }
    const c = cl.comp[i], k = cl.kind[c];
    if (k === 3) continue; // speck: dropped
    const pc = pr.comp[i], pmark = pr.kind[pc] === 1;
    if (crowd && crowd[c]) { dusted++; continue; }
    if (k === 1 && !(pmark && pr.size[pc] >= blob)) {
      const small = cl.size[c] < dust && !(pmark && pr.size[pc] >= dust);
      const dirt = cl.size[c] < blob && cl.fullness[c] > 0.72 && !(pmark && pr.fullness[pc] <= 0.72 && pr.size[pc] >= dust);
      if (small || dirt) { dusted++; continue; }
    }
    if (k === 1 || pmark) { keepKind[i] = 1; marks++; } else line[i] = 1;
  }

  // 2. Fill pinholes inside lines (left over from dotted print).
  {
    const lab = new Int32Array(N);
    const holeMax = Math.max(4, Math.round(10 * f * f));
    const fill = [];
    let id = 1;
    for (let i = 0; i < N; i++) {
      if (line[i] || lab[i]) continue;
      const r = floodFill(line, lab, W, H, i % W, (i / W) | 0, id);
      const edge = r.minX === 0 || r.minY === 0 || r.maxX === W - 1 || r.maxY === H - 1;
      if (!edge && r.count <= holeMax) fill.push(id);
      id++;
    }
    if (fill.length) {
      const set = new Uint8Array(id);
      for (const k of fill) set[k] = 1;
      for (let i = 0; i < N; i++) if (set[lab[i]] && !keepKind[i]) line[i] = 1;
    }
  }

  // 3. Line thickness, and solid black areas (kept as pixels, not thinned).
  const dt = distance(line, W, H);
  const ridge = [];
  for (let y = 1; y < H - 1; y += 1) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x, v = dt[i];
    if (!v) continue;
    if (v >= dt[i - 1] && v >= dt[i + 1] && v >= dt[i - W] && v >= dt[i + W]) ridge.push(v);
  }
  ridge.sort((a, b) => a - b);
  const half = ridge.length ? ridge[ridge.length >> 1] / 3 : 1.5; // px from center to edge (1 = one-pixel line)
  const thick = Math.max(1, 2 * half - 1);
  const solidHalf = Math.max(3 * half, 4.5 * f);
  let solids = 0;
  {
    const seed = new Uint8Array(N);
    let any = 0;
    for (let i = 0; i < N; i++) if (dt[i] >= solidHalf * 3) { seed[i] = 1; any++; }
    if (any) {
      dilate(seed, W, H, Math.round(solidHalf));
      for (let i = 0; i < N; i++) if (seed[i] && line[i]) { keepKind[i] = 2; line[i] = 0; solids++; }
    }
  }

  // 4. Thin the lines to their centers.
  const sk = thin(line, W, H);

  // 5. Follow the centerlines into chains between ends and junctions.
  const node = new Uint8Array(N); // 1 end, 2 junction
  const skelList = [];
  for (let i = 0; i < N; i++) {
    if (!sk[i]) continue;
    skelList.push(i);
    const m = maskAt(sk, W, H, i), c = BITS[m];
    if (c === 0) { sk[i] = 0; continue; }
    const g = GROUPS[m];
    if (c === 1 || g === 1) node[i] = 1;
    else if (g >= 3 || c >= 3) node[i] = 2;
  }
  // junction pixels that touch form one junction
  const jc = new Int32Array(N);
  const centers = [null];
  for (const i of skelList) {
    if (node[i] !== 2 || jc[i]) continue;
    const id = centers.length, st = [i];
    jc[i] = id;
    let sx = 0, sy = 0, n = 0;
    while (st.length) {
      const q = st.pop(), qx = q % W, qy = (q / W) | 0;
      sx += qx; sy += qy; n++;
      for (let k = 0; k < 8; k++) {
        const xx = qx + DX[k], yy = qy + DY[k];
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const j = yy * W + xx;
        if (node[j] === 2 && !jc[j]) { jc[j] = id; st.push(j); }
      }
    }
    centers.push([sx / n + 0.5, sy / n + 0.5]);
  }
  for (const i of skelList) if (node[i] === 1 && !jc[i]) { jc[i] = centers.length; centers.push([(i % W) + 0.5, ((i / W) | 0) + 0.5]); }

  const visited = new Uint8Array(N);
  const chains = []; // { px: [pixel idx...], a, b: node ids (0 = none), ta, tb: pixel it touches, closed }
  const pairs = new Set();
  // Follow the centerline from `first` (coming from `prev`) until a node, a
  // dead end, or a pixel some other chain already took.
  const walk = (startNode, first, prev) => {
    const px = [first];
    visited[first] = 1;
    let cur = first, last = prev, end = 0, touch = -1;
    for (;;) {
      const cx = cur % W, cy = (cur / W) | 0;
      let nextNormal = -1, nextNode = 0, nn4 = false, other = -1;
      for (let k = 0; k < 8; k++) {
        const xx = cx + DX[k], yy = cy + DY[k];
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const j = yy * W + xx;
        if (!sk[j] || j === last) continue;
        if (jc[j]) {
          if (jc[j] === startNode && px.length < 3) continue;
          if (!nextNode || k % 2 === 0) nextNode = jc[j];
        } else if (!visited[j]) {
          if (nextNormal < 0 || (k % 2 === 0 && !nn4)) { nextNormal = j; nn4 = k % 2 === 0; }
        } else if (px.length > 2 || j !== px[0]) other = j;
      }
      if (nextNode) { end = nextNode; break; }
      if (nextNormal < 0) { touch = other; break; }
      last = cur; cur = nextNormal; visited[cur] = 1; px.push(cur);
    }
    return { px, a: startNode, b: end, ta: -1, tb: touch };
  };
  for (const i of skelList) {
    if (!jc[i]) continue;
    const ix = i % W, iy = (i / W) | 0;
    for (let k = 0; k < 8; k++) {
      const xx = ix + DX[k], yy = iy + DY[k];
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const j = yy * W + xx;
      if (!sk[j]) continue;
      if (jc[j]) {
        if (jc[j] === jc[i]) continue;
        const a = Math.min(jc[i], jc[j]), b = Math.max(jc[i], jc[j]);
        const key = a * 4194304 + b;
        if (pairs.has(key)) continue;
        pairs.add(key);
        chains.push({ px: [], a: jc[i], b: jc[j], ta: -1, tb: -1 });
      } else if (!visited[j]) {
        chains.push(walk(jc[i], j, i));
      }
    }
  }
  // What's left has no ends or junctions of its own: closed loops, or runs
  // whose ends touch another chain. Walk both ways from where we start.
  for (const i of skelList) {
    if (!sk[i] || jc[i] || visited[i]) continue;
    const one = walk(0, i, -1);
    let px = one.px, ta = -1, tb = one.tb;
    const ix = i % W, iy = (i / W) | 0;
    for (let k = 0; k < 8; k++) {
      const xx = ix + DX[k], yy = iy + DY[k];
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const j = yy * W + xx;
      if (sk[j] && !visited[j] && !jc[j]) {
        const two = walk(0, j, i);
        px = two.px.reverse().concat(px);
        ta = two.tb;
        break;
      }
    }
    const p0 = px[0], p1 = px[px.length - 1];
    const adj = Math.max(Math.abs((p0 % W) - (p1 % W)), Math.abs(((p0 / W) | 0) - ((p1 / W) | 0))) <= 1;
    chains.push({ px, a: 0, b: 0, ta, tb, closed: adj && px.length >= 8 && ta < 0 && tb < 0 });
  }

  // 6. Prune spurs: short branches from a junction to a loose end (bumps on
  // thick lines and corners).
  const isEnd = (id) => id && node[centersPix(id)] === 1;
  const centerPix = new Int32Array(centers.length);
  for (const i of skelList) if (jc[i]) centerPix[jc[i]] = i;
  function centersPix(id) { return centerPix[id]; }
  const spur = Math.max(3, Math.round(1.5 * thick + 2));
  const degree = new Int32Array(centers.length);
  for (const c of chains) { if (c.a) degree[c.a]++; if (c.b) degree[c.b]++; }
  let kept = chains.filter((c) => {
    const len = c.px.length + 1;
    const aEnd = c.a ? isEnd(c.a) : c.ta < 0, bEnd = c.b ? isEnd(c.b) : c.tb < 0;
    if (c.closed) return len >= spur * 2;
    if (aEnd && bEnd) return len >= spur * 2;          // a stray bit on its own
    if ((aEnd && !bEnd) || (bEnd && !aEnd)) {
      const j = aEnd ? c.b : c.a;
      if (len < spur && degree[j] >= 3) { degree[j]--; return false; }
    }
    return true;
  });

  // 7. Smooth each chain and turn it into points.
  const chainOf = new Int32Array(N).fill(-1);
  const idxOf = new Int32Array(N);
  const polys = [];
  kept.forEach((c, ci) => {
    const pts = [];
    if (c.a) pts.push(centers[c.a][0], centers[c.a][1]);
    else if (c.ta >= 0) pts.push((c.ta % W) + 0.5, ((c.ta / W) | 0) + 0.5);
    c.px.forEach((p, k) => { pts.push((p % W) + 0.5, ((p / W) | 0) + 0.5); chainOf[p] = ci; idxOf[p] = k; });
    if (c.b) pts.push(centers[c.b][0], centers[c.b][1]);
    else if (c.tb >= 0) pts.push((c.tb % W) + 0.5, ((c.tb / W) | 0) + 0.5);
    if (pts.length < 2) return;
    const sm = smoothPts(pts, !!c.closed, Math.max(2, Math.round(1.5 * f + 1)));
    // A firm tolerance straightens the small wobble a scan adds, so straight
    // lines print straight, as on a published page.
    const simp = simplify(sm, Math.max(0.8, f));
    if (c.closed && simp.length >= 4) simp.push(simp[0], simp[1]);
    polys.push(simp);
  });

  // 8. Loose ends. Thinning pulls a line's end back by about half its
  // thickness, so each loose end is drawn out again to where the ink ended.
  // Then an end pointing at another line close by is joined to it, so fills
  // can't leak through a small break in the print.
  const width = Math.min(Math.max(thick * 0.9, 1.6 * f + 0.4), 5 * f);
  // Only breaks the fill barrier would close anyway (plus a little for
  // dotted print), so no new walls are made across a shape.
  const reach = Math.max(3, Math.round(width + 2 * gap + 3));
  let bridges = 0;
  kept.forEach((c, ci) => {
    if (c.closed || c.px.length < 3) return;
    for (const atA of [true, false]) {
      const endNode = atA ? c.a : c.b;
      if (endNode ? !isEnd(endNode) : (atA ? c.ta : c.tb) >= 0) continue; // already joined
      const e = endNode ? centerPix[endNode] : atA ? c.px[0] : c.px[c.px.length - 1];
      const back = atA ? c.px[Math.min(c.px.length - 1, 6)] : c.px[Math.max(0, c.px.length - 7)];
      const ex0 = e % W, ey0 = (e / W) | 0;
      let dx = ex0 - (back % W), dy = ey0 - ((back / W) | 0);
      const dl = Math.hypot(dx, dy);
      if (dl < 1) continue;
      dx /= dl; dy /= dl;
      // where the ink ended: walk out along the line while there's ink
      let ext = 0;
      while (ext < half + 2) {
        const xx = Math.round(ex0 + dx * (ext + 1)), yy = Math.round(ey0 + dy * (ext + 1));
        if (xx < 0 || yy < 0 || xx >= W || yy >= H || !ink[yy * W + xx]) break;
        ext++;
      }
      ext = Math.max(0, ext - width / 2 + 0.5);
      const ex = ex0 + dx * ext, ey = ey0 + dy * ext;
      if (ext > 0.5) polys.push([ex0 + 0.5, ey0 + 0.5, ex + 0.5, ey + 0.5]);
      const eIdx = atA ? 0 : c.px.length - 1;
      const cx = Math.round(ex), cy = Math.round(ey);
      let best = -1, bd = Infinity;
      for (let yy = Math.max(0, cy - reach); yy <= Math.min(H - 1, cy + reach); yy++) {
        for (let xx = Math.max(0, cx - reach); xx <= Math.min(W - 1, cx + reach); xx++) {
          const j = yy * W + xx;
          const target = keepKind[j] === 2 || node[j] === 2 ||
            (chainOf[j] >= 0 && (chainOf[j] !== ci || Math.abs(idxOf[j] - eIdx) > reach * 3));
          if (!target) continue;
          const vx = xx - ex, vy = yy - ey, d = Math.hypot(vx, vy);
          if (d > reach || d < 1 || d >= bd) continue;
          if ((vx * dx + vy * dy) / d < 0.57) continue; // only roughly straight ahead
          best = j; bd = d;
        }
      }
      if (best >= 0) {
        polys.push([ex + 0.5, ey + 0.5, (best % W) + 0.5, ((best / W) | 0) + 0.5]);
        bridges++;
      }
    }
  });

  // 9. Pack.
  let total = 0;
  for (const p of polys) total += p.length;
  const coords = new Float32Array(total);
  const starts = new Uint32Array(polys.length + 1);
  let o = 0;
  polys.forEach((p, k) => { starts[k] = o / 2; coords.set(p, o); o += p.length; });
  starts[polys.length] = o / 2;
  const runs = [];
  for (let i = 0; i < N;) {
    const k = keepKind[i];
    if (!k) { i++; continue; }
    let j = i + 1;
    while (j < N && keepKind[j] === k) j++;
    runs.push(i, j - i, k);
    i = j;
  }
  return {
    v: REDRAW_VERSION,
    W, H, width, coords, starts,
    keep: Uint32Array.from(runs),
    stats: { polylines: polys.length, points: total / 2, marks, dust, dusted, solids, bridges, thick },
    ...(debug ? { debug: { sk, node, jc, chains, kept } } : {}),
  };
}

// ------------------------------------------------------------------ job

function cropGray(g, W, c) {
  if (!c) return g;
  const out = new Uint8Array(c.w * c.h);
  for (let y = 0; y < c.h; y++) out.set(g.subarray((y + c.y) * W + c.x, (y + c.y) * W + c.x + c.w), y * c.w);
  return out;
}

/**
 * The whole job for one page (run in the worker):
 *   gray, print   cleaned and as-printed gray of the FULL page
 *   legendTop     top of the color key (already read), or null
 *   scale         full page long edge / 2800
 * Returns { v, crop: {x, y, w, h} | null, trace } (trace in crop coordinates).
 */
export function prepare({ gray, print, W, H, threshold = 240, gap = 1, legendTop = null, scale = 1, lift = null }) {
  const crop = findCrop(gray, W, H, { threshold, gap, legendTop });
  const c = crop || { x: 0, y: 0, w: W, h: H };
  const trace = traceLines(cropGray(gray, W, crop), c.w, c.h, {
    threshold, gap, scale, print: print && print !== gray ? cropGray(print, W, crop) : null,
    lift: lift ? cropGray(lift, W, crop) : null,
  });
  return { v: REDRAW_VERSION, crop, trace };
}

// ------------------------------------------------------------------ lines

/**
 * The traced lines as a mask, for reading the numbers printed against them.
 * A number whose ink touches a line is traced as a small knot of short bits
 * hanging off it; those knots are left out of the mask (and listed), so the
 * number stays readable and can be put back as a number.
 *   trace    { coords, starts, width } as made by traceLines
 *   f        page size factor (long edge / 2800)
 * Returns { mask (2 = line, 1 = its soft edge), knots: [{ polys, x0, y0, x1, y1 }] }.
 */
export function lineMask(trace, W, H, f = 1) {
  const { coords: c, starts, width } = trace;
  const P = starts.length - 1;
  const cell = 16, gw = Math.ceil(W / cell) + 1, grid = new Map();
  for (let p = 0; p < P; p++) for (let j = starts[p]; j < starts[p + 1] - 1; j++) {
    const x0 = Math.floor(Math.min(c[2 * j], c[2 * j + 2]) / cell), x1 = Math.floor(Math.max(c[2 * j], c[2 * j + 2]) / cell);
    const y0 = Math.floor(Math.min(c[2 * j + 1], c[2 * j + 3]) / cell), y1 = Math.floor(Math.max(c[2 * j + 1], c[2 * j + 3]) / cell);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const k = y * gw + x;
      let a = grid.get(k);
      if (!a) grid.set(k, (a = []));
      a.push(p, j);
    }
  }
  const tol = Math.max(1.5, width / 2 + 0.5);
  // the other lines an end point of line p meets
  const meets = (p, x, y) => {
    const out = new Set();
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
    for (let gy = cy - 1; gy <= cy + 1; gy++) for (let gx = cx - 1; gx <= cx + 1; gx++) {
      const a = grid.get(gy * gw + gx);
      if (!a) continue;
      for (let k = 0; k < a.length; k += 2) {
        if (a[k] === p || out.has(a[k])) continue;
        const j = a[k + 1];
        const ax = c[2 * j], ay = c[2 * j + 1], dx = c[2 * j + 2] - ax, dy = c[2 * j + 3] - ay;
        const L = dx * dx + dy * dy || 1;
        const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L));
        if (Math.hypot(ax + u * dx - x, ay + u * dy - y) <= tol) out.add(a[k]);
      }
    }
    return out;
  };
  // Short lines, grouped where they meet: a knot that fits in a number's box
  // and holds about a number's worth of line is a number traced as lines.
  const len = new Float32Array(P), shortL = 30 * f;
  const parent = Int32Array.from({ length: P }, (_, i) => i);
  const find = (a) => { while (parent[a] !== a) a = parent[a] = parent[parent[a]]; return a; };
  for (let p = 0; p < P; p++) for (let j = starts[p]; j < starts[p + 1] - 1; j++) len[p] += Math.hypot(c[2 * j + 2] - c[2 * j], c[2 * j + 3] - c[2 * j + 1]);
  for (let p = 0; p < P; p++) {
    if (len[p] >= shortL) continue;
    const s = starts[p], e = starts[p + 1] - 1;
    for (const q of [...meets(p, c[2 * s], c[2 * s + 1]), ...meets(p, c[2 * e], c[2 * e + 1])]) {
      if (len[q] < shortL) parent[find(p)] = find(q);
    }
  }
  const groups = new Map();
  for (let p = 0; p < P; p++) {
    if (len[p] >= shortL) continue;
    const r = find(p);
    let g = groups.get(r);
    if (!g) groups.set(r, (g = { polys: [], x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, len: 0 }));
    g.polys.push(p);
    g.len += len[p];
    for (let j = starts[p]; j < starts[p + 1]; j++) {
      const x = c[2 * j], y = c[2 * j + 1];
      if (x < g.x0) g.x0 = x; if (x > g.x1) g.x1 = x;
      if (y < g.y0) g.y0 = y; if (y > g.y1) g.y1 = y;
    }
  }
  const knots = [];
  const inKnot = new Uint8Array(P);
  for (const g of groups.values()) {
    const w = g.x1 - g.x0, h = g.y1 - g.y0;
    if (w > 24 * f || h > 24 * f || h < 5 * f || g.len < 8 * f) continue;
    knots.push(g);
    for (const p of g.polys) inKnot[p] = 1;
  }
  const mask = new Uint8Array(W * H);
  // 2: the line itself; 1: its soft edge, where a number's ink can touch it
  const r = width / 2 + 1.5, rr = r * r, core = (width / 2 + 0.5) ** 2;
  for (let p = 0; p < P; p++) {
    if (inKnot[p]) continue;
    const s = starts[p], e = starts[p + 1] - 1;
    for (let j = s; j < e; j++) {
      const ax = c[2 * j], ay = c[2 * j + 1], bx = c[2 * j + 2], by = c[2 * j + 3];
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - r)), x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + r));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by) - r)), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by) + r));
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy || 1;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5;
        const u = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L));
        const qx = ax + u * dx - px, qy = ay + u * dy - py;
        const d2 = qx * qx + qy * qy;
        if (d2 <= core) mask[y * W + x] = 2;
        else if (d2 <= rr && !mask[y * W + x]) mask[y * W + x] = 1;
      }
    }
  }
  return { mask, knots };
}
