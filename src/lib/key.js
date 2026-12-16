// Finding the color key on a photographed page and reading its labels.
//
// Photos aren't perfectly flat or straight, so instead of scanning one row
// the key's swatches are found as individual solid squares near the bottom
// of the page (they may be tilted, curved or spaced apart). Then the label
// printed on each swatch is read, because books differ: some use 1-9, 0,
// A, B, C..., others lowercase letters and skip some (a, b, d, e, f, h).

import { floodFill } from './fill.js';
import { describeGlyph, templatesFor, dot } from './codes.js';
import { rgbToHex, CODES } from './imageproc.js';

const DIGITS = '1234567890'.split('');
const LOWER = 'abcdefghijklmnopqrstuvwxyz'.split('');
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

/** Swatch boxes { x, y, w, h, color: [r,g,b] } in page coordinates, left to right. */
export function findKeySwatches(img) {
  const { width: W, height: H, data } = img;
  const top = Math.floor(H * 0.84), bh = H - top, n = W * bh;
  const block = new Uint8Array(n); // floodFill fills where block === 0 → 0 = "ink"
  for (let y = 0; y < bh; y++) for (let x = 0; x < W; x++) {
    const p = ((top + y) * W + x) * 4;
    const mx = Math.max(data[p], data[p + 1], data[p + 2]), mn = Math.min(data[p], data[p + 1], data[p + 2]);
    block[y * W + x] = mx < 200 || mx - mn > 45 ? 0 : 1;
  }
  const comp = new Int32Array(n);
  const boxes = [];
  let id = 1;
  const minS = 0.012 * W, maxS = 0.07 * W;
  for (let i = 0; i < n; i++) {
    if (block[i] || comp[i]) continue;
    const r = floodFill(block, comp, W, bh, i % W, (i / W) | 0, id);
    const w = r.maxX - r.minX + 1, h = r.maxY - r.minY + 1;
    if (w >= minS && w <= maxS && h >= minS && h <= maxS && w / h >= 0.55 && w / h <= 1.8 && r.count / (w * h) > 0.55) {
      boxes.push({ x: r.minX, y: r.minY + top, w, h, cx: (r.minX + r.maxX) / 2, cy: (r.minY + r.maxY) / 2 + top });
    }
    id++;
  }
  if (boxes.length < 3) return [];
  // same size as most of them
  const hs = boxes.map((b) => b.h).sort((a, b) => a - b);
  const med = hs[hs.length >> 1];
  let keep = boxes.filter((b) => b.h >= 0.7 * med && b.h <= 1.4 * med);
  // lined up along one (possibly tilted) line: least-squares fit, drop outliers
  for (let pass = 0; pass < 2 && keep.length >= 3; pass++) {
    const m = keep.length;
    const sx = keep.reduce((a, b) => a + b.cx, 0), sy = keep.reduce((a, b) => a + b.cy, 0);
    const sxx = keep.reduce((a, b) => a + b.cx * b.cx, 0), sxy = keep.reduce((a, b) => a + b.cx * b.cy, 0);
    const den = m * sxx - sx * sx;
    const slope = den ? (m * sxy - sx * sy) / den : 0, icpt = (sy - slope * sx) / m;
    keep = keep.filter((b) => Math.abs(b.cy - (slope * b.cx + icpt)) < 0.6 * med);
  }
  if (keep.length < 3) return [];
  keep.sort((a, b) => a.cx - b.cx);
  // color: median of the inner part (the printed label is a small minority)
  for (const b of keep) {
    const ch = [[], [], []];
    const mx = Math.floor(b.w / 6), my = Math.floor(b.h / 6);
    for (let y = b.y + my; y < b.y + b.h - my; y++) for (let x = b.x + mx; x < b.x + b.w - mx; x++) {
      const p = (y * W + x) * 4;
      ch[0].push(data[p]); ch[1].push(data[p + 1]); ch[2].push(data[p + 2]);
    }
    b.color = ch.map((a) => { a.sort((u, v) => u - v); return a[a.length >> 1]; });
  }
  return keep;
}

/** How well the label inside a swatch matches each candidate character. */
function labelScores(img, b, chars) {
  const { width: W, data } = img;
  const mx = Math.max(1, Math.floor(b.w * 0.08)), my = Math.max(1, Math.floor(b.h * 0.08));
  const w = b.w - 2 * mx, h = b.h - 2 * my;
  const ink = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = ((b.y + my + y) * W + b.x + mx + x) * 4;
    const d = Math.hypot(data[p] - b.color[0], data[p + 1] - b.color[1], data[p + 2] - b.color[2]);
    ink[y * w + x] = d > 40 ? d : 0;
  }
  const g = describeGlyph(ink, w, h);
  const T = templatesFor(chars);
  return chars.map((_, i) => (g ? T[i].reduce((m, v) => Math.max(m, dot(v, g.vec)), -1) : 0));
}

/**
 * Codes for the swatches: 1-9 then 0 for the first ten, then letters read
 * from the swatches, in alphabetical order (lowercase or uppercase, with
 * skipped letters allowed).
 */
export function readKeyLabels(img, boxes) {
  const n = boxes.length;
  const codes = boxes.map((_, i) => (i < 10 ? DIGITS[i] : null));
  const rest = boxes.slice(10);
  if (!rest.length) return codes;
  const lower = rest.map((b) => labelScores(img, b, LOWER));
  const upper = rest.map((b) => labelScores(img, b, UPPER));
  const sum = (S) => S.reduce((a, s) => a + Math.max(...s), 0);
  const useLower = sum(lower) > sum(upper);
  const S = useLower ? lower : upper, ABC = useLower ? LOWER : UPPER;
  // best increasing sequence of letters (dynamic programming)
  const m = rest.length, L = 26;
  const best = Array.from({ length: m }, () => new Float64Array(L).fill(-Infinity));
  const from = Array.from({ length: m }, () => new Int16Array(L).fill(-1));
  for (let l = 0; l < L; l++) best[0][l] = S[0][l];
  for (let i = 1; i < m; i++) {
    let runMax = -Infinity, runArg = -1;
    for (let l = 0; l < L; l++) {
      if (l > 0 && best[i - 1][l - 1] > runMax) { runMax = best[i - 1][l - 1]; runArg = l - 1; }
      if (runArg >= 0) { best[i][l] = runMax + S[i][l]; from[i][l] = runArg; }
    }
  }
  let l = 0;
  for (let k = 1; k < L; k++) if (best[m - 1][k] > best[m - 1][l]) l = k;
  if (!Number.isFinite(best[m - 1][l])) return boxes.map((_, i) => CODES[i]);
  for (let i = m - 1; i >= 0; i--) { codes[10 + i] = ABC[l]; l = from[i][l]; }
  return codes;
}

/** The key as a palette [{ code, color }] (empty if none found). */
export function detectKeyPalette(img) {
  const boxes = findKeySwatches(img);
  if (!boxes.length) return [];
  const codes = readKeyLabels(img, boxes);
  return boxes.map((b, i) => ({ code: codes[i] ?? CODES[i], color: rgbToHex(...b.color) }));
}
