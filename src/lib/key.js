// Finding the color key on a photographed page and reading its labels.
//
// Photos aren't perfectly flat or straight, so instead of scanning one row
// the key's swatches are found as individual solid squares near the bottom
// of the page (they may be tilted, curved or spaced apart). Then the label
// printed on each swatch is read, because books differ: some use 1-9, 0,
// A, B, C..., others lowercase letters and skip some (a, b, d, e, f, h).

import { floodFill } from './fill.js';
import { describeGlyph, templatesFor, dot } from './codes.js';
import { rgbToHex, CODES, detectLegend } from './imageproc.js';

const DIGITS = '1234567890'.split('');
const LOWER = 'abcdefghijklmnopqrstuvwxyz'.split('');
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

/** Swatch boxes { x, y, w, h, color: [r,g,b] } in page coordinates, left to right. */
export function findKeySwatches(img) {
  const { width: W, height: H, data } = img;
  const top = Math.floor(H * 0.84), bh = H - top, n = W * bh;
  // Paper brightness per column (shade near the spine makes it uneven): a
  // bright percentile of each column, smoothed sideways.
  const col = new Float32Array(W), tmp = new Uint8Array(bh);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < bh; y++) { const p = ((top + y) * W + x) * 4; tmp[y] = Math.max(data[p], data[p + 1], data[p + 2]); }
    tmp.sort(); col[x] = tmp[Math.floor(bh * 0.8)];
  }
  const paper = new Float32Array(W), rad = Math.max(4, Math.round(W * 0.02));
  for (let x = 0; x < W; x++) {
    let best = 0; // brightest nearby column: dark swatches can fill a column
    for (let k = Math.max(0, x - rad); k <= Math.min(W - 1, x + rad); k++) if (col[k] > best) best = col[k];
    paper[x] = best;
  }
  const block = new Uint8Array(n); // floodFill fills where block === 0 → 0 = "ink"
  for (let y = 0; y < bh; y++) for (let x = 0; x < W; x++) {
    const p = ((top + y) * W + x) * 4;
    const mx = Math.max(data[p], data[p + 1], data[p + 2]), mn = Math.min(data[p], data[p + 1], data[p + 2]);
    const dark = Math.min(200, paper[x] - 40);
    block[y * W + x] = mx < dark || mx - mn > 45 ? 0 : 1;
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

/**
 * Keys printed as one strip of swatches that touch (or are split only by a
 * hairline that blurs away in a small image). The strip is found as a band
 * of solid print near the bottom; the swatch edges are found from the
 * color changes and thin gaps along it, and the swatch width is the
 * spacing that lines up best with those edges. Boxes as findKeySwatches.
 */
export function findKeyStrip(img) {
  const { width: W, height: H, data } = img;
  const top = Math.floor(H * 0.84), bh = H - top;
  const at = (x, y) => ((top + y) * W + x) * 4;
  const inkAt = (x, y) => {
    const p = at(x, y);
    const mx = Math.max(data[p], data[p + 1], data[p + 2]), mn = Math.min(data[p], data[p + 1], data[p + 2]);
    return mx < 205 || mx - mn > 40;
  };
  // Rows that hold a long, almost unbroken run of print.
  const minRun = 0.35 * W, maxGap = Math.max(2, Math.round(W * 0.006));
  const rows = [];
  for (let y = 0; y < bh; y++) {
    let best = null, s = -1, last = -1;
    for (let x = 0; x <= W; x++) {
      const ink = x < W && inkAt(x, y);
      if (ink) {
        if (s < 0 || x - last > maxGap) {
          if (s >= 0 && (!best || last - s > best[1] - best[0])) best = [s, last];
          s = x;
        }
        last = x;
      }
    }
    if (s >= 0 && (!best || last - s > best[1] - best[0])) best = [s, last];
    rows.push(best && best[1] - best[0] >= minRun ? best : null);
  }
  // The tallest band of such rows (a row or two may break up on a label).
  let band = null;
  for (let y = 0; y < bh; y++) {
    if (!rows[y]) continue;
    let e = y, miss = 0;
    while (e + 1 < bh && miss <= 2) { if (rows[e + 1]) { miss = 0; } else miss++; e++; }
    while (!rows[e]) e--;
    if (!band || e - y > band[1] - band[0]) band = [y, e];
    y = e;
  }
  if (!band) return [];
  const [b0, b1] = band, bandH = b1 - b0 + 1;
  if (bandH < 0.006 * H || bandH > 0.07 * H) return [];
  const xs0 = [], xs1 = [];
  for (let y = b0; y <= b1; y++) if (rows[y]) { xs0.push(rows[y][0]); xs1.push(rows[y][1]); }
  xs0.sort((a, b) => a - b); xs1.sort((a, b) => a - b);
  const x0 = xs0[xs0.length >> 1], x1 = xs1[xs1.length >> 1];
  // Average color per column, from the swatch rows above and below the labels.
  const useRows = [];
  for (let y = b0; y <= b1; y++) {
    const f = (y - b0) / Math.max(1, bandH - 1);
    if ((f >= 0.06 && f <= 0.22) || (f >= 0.78 && f <= 0.94)) useRows.push(y);
  }
  if (!useRows.length) return [];
  const cr = new Float32Array(W), cg = new Float32Array(W), cb = new Float32Array(W), br = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    let r = 0, g = 0, b = 0, m = 0;
    for (const y of useRows) { const p = at(x, y); r += data[p]; g += data[p + 1]; b += data[p + 2]; m += Math.max(data[p], data[p + 1], data[p + 2]); }
    const n = useRows.length;
    cr[x] = r / n; cg[x] = g / n; cb[x] = b / n; br[x] = m / n;
  }
  // Edge strength: a change of color, or a bright hairline between swatches.
  const E = new Float32Array(W);
  for (let x = 3; x < W - 3; x++) {
    const d = Math.hypot(cr[x + 2] - cr[x - 2], cg[x + 2] - cg[x - 2], cb[x + 2] - cb[x - 2]);
    const gap = Math.max(0, br[x] - Math.max(br[x - 3], br[x + 3]));
    E[x] = d + 2 * gap;
  }
  const span = x1 - x0;
  const minP = Math.max(6, 0.012 * W), maxP = Math.min(0.08 * W, span / 3);
  if (!(maxP > minP)) return [];
  const peak = (x) => {
    const c = Math.round(x);
    let m = 0;
    for (let k = c - 1; k <= c + 1; k++) if (k >= 0 && k < W && E[k] > m) m = E[k];
    return m;
  };
  // Score every spacing and offset; ties go to the smallest spacing, since
  // two or three swatches at a time line up with the edges just as well.
  const cand = [];
  for (let p = minP; p <= maxP; p += 0.25) {
    let bestS = -1, bestPh = 0;
    for (let ph = 0; ph < p; ph += 0.5) {
      let s = 0, n = 0;
      for (let x = x0 + ph; x <= x1 + 1; x += p) { s += peak(x); n++; }
      if (n >= 3 && s / n > bestS) { bestS = s / n; bestPh = ph; }
    }
    cand.push({ p, s: bestS, ph: bestPh });
  }
  const top1 = Math.max(...cand.map((c) => c.s));
  if (!(top1 > 25)) return [];
  const pick = cand.find((c) => c.s >= 0.85 * top1);
  const { p, ph } = pick;
  // Fine-tune the spacing against the strip's whole length.
  const boxes = [];
  const inset = Math.max(1, Math.round(p * 0.06));
  for (let s = x0 + ph - p; s < x1; s += p) {
    const a = Math.max(x0, s), b = Math.min(x1, s + p);
    if (b - a < 0.6 * p) continue;
    const bx = Math.round(a + inset), bw = Math.round(b - a - 2 * inset);
    let ink = 0, tot = 0;
    for (let y = b0; y <= b1; y += 2) for (let x = bx; x < bx + bw; x += 2) { tot++; if (inkAt(x, y)) ink++; }
    if (!tot || ink / tot < 0.5) continue;
    boxes.push({ x: bx, y: b0 + top, w: bw, h: bandH, cx: bx + bw / 2, cy: b0 + top + bandH / 2 });
  }
  if (boxes.length < 3) return [];
  for (const b of boxes) b.color = sampleColor(img, b);
  return boxes;
}

/**
 * A swatch with a printed outline: the outline reaches the box's edges and
 * isn't part of the label, so ink touching the edges is dropped (unless
 * that would leave nothing, as with a label that fills the box).
 */
function dropFrame(ink, w, h) {
  const seen = new Uint8Array(w * h), edge = [];
  let kept = 0, total = 0;
  const stack = [];
  for (let i = 0; i < w * h; i++) {
    if (!ink[i] || seen[i]) continue;
    const comp = [];
    let touches = false;
    seen[i] = 1; stack.push(i);
    while (stack.length) {
      const j = stack.pop(); comp.push(j);
      const x = j % w, y = (j / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touches = true;
      for (const k of [j - 1, j + 1, j - w, j + w]) {
        if (k < 0 || k >= w * h || seen[k] || !ink[k]) continue;
        if ((k === j - 1 && x === 0) || (k === j + 1 && x === w - 1)) continue;
        seen[k] = 1; stack.push(k);
      }
    }
    total += comp.length;
    if (touches) edge.push(comp); else kept += comp.length;
  }
  if (kept < total * 0.25) return; // the label itself reaches the edges
  for (const comp of edge) for (const j of comp) ink[j] = 0;
}

/** How well the label inside a swatch matches each candidate character. */
function labelScores(img, b, chars, heights = null) {
  const { width: W, data } = img;
  const mx = Math.max(1, Math.floor(b.w * 0.12)), my = Math.max(1, Math.floor(b.h * 0.08));
  const w = b.w - 2 * mx, h = b.h - 2 * my;
  const ink = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = ((b.y + my + y) * W + b.x + mx + x) * 4;
    const d = Math.hypot(data[p] - b.color[0], data[p + 1] - b.color[1], data[p + 2] - b.color[2]);
    ink[y * w + x] = d > 40 ? d : 0;
  }
  dropFrame(ink, w, h);
  let gy0 = h, gy1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[y * w + x]) { if (y < gy0) gy0 = y; gy1 = y; }
  heights?.push(gy1 >= gy0 ? gy1 - gy0 + 1 : 0);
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
  const heights = [];
  const lower = rest.map((b) => labelScores(img, b, LOWER, heights));
  const upper = rest.map((b) => labelScores(img, b, UPPER));
  // Lowercase keys leave out i, l and o (they read like 1, 0 and each
  // other), so on a blurry scan those lose a close call.
  const lowerAdj = lower.map((s) => s.map((v, l) => ('ilo'.includes(LOWER[l]) ? v - 0.12 : v)));
  // Each case's best run of letters, skips included: a key that reads
  // A B C D E straight through beats one that needs a skipped letter.
  const a = bestLetters(lowerAdj), b = bestLetters(upper);
  if (!a && !b) return boxes.map((_, i) => CODES[i]);
  // Lowercase runs mix short letters (a, c, e) with tall ones (b, d, f);
  // labels all the same height are capitals, whatever the font.
  const hs = heights.filter((v) => v > 0);
  const medH = [...hs].sort((x, y) => x - y)[hs.length >> 1];
  const even = hs.length >= 3 && hs.filter((v) => Math.abs(v - medH) <= medH * 0.12).length >= hs.length * 0.8;
  const useLower = a && !(even && b) && (!b || a.score > b.score);
  const pick = useLower ? a : b, ABC = useLower ? LOWER : UPPER;
  pick.seq.forEach((l, i) => { codes[10 + i] = ABC[l]; });
  return codes;
}

/** Best increasing sequence of letters for the label scores S (dynamic programming). */
function bestLetters(S) {
  const m = S.length, L = 26;
  const best = Array.from({ length: m }, () => new Float64Array(L).fill(-Infinity));
  const from = Array.from({ length: m }, () => new Int16Array(L).fill(-1));
  // Keys start at a and skip a letter only now and then: each skipped
  // letter costs a little, so blurry labels fall back to a, b, c...
  const SKIP = 0.3;
  for (let l = 0; l < L; l++) best[0][l] = S[0][l] - SKIP * l;
  for (let i = 1; i < m; i++) {
    for (let l = 1; l < L; l++) {
      for (let k = 0; k < l; k++) {
        const v = best[i - 1][k] - SKIP * (l - k - 1) + S[i][l];
        if (v > best[i][l]) { best[i][l] = v; from[i][l] = k; }
      }
    }
  }
  let l = 0;
  for (let k = 1; k < L; k++) if (best[m - 1][k] > best[m - 1][l]) l = k;
  if (!Number.isFinite(best[m - 1][l])) return null;
  const score = best[m - 1][l], seq = [];
  for (let i = m - 1; i >= 0; i--) { seq[i] = l; l = from[i][l]; }
  return { score, seq };
}

function sampleColor(img, b) {
  const { width: W, height: H, data } = img;
  const ch = [[], [], []];
  const mx = Math.floor(b.w / 6), my = Math.floor(b.h / 6);
  for (let y = Math.max(0, b.y + my); y < Math.min(H, b.y + b.h - my); y++) {
    for (let x = Math.max(0, b.x + mx); x < Math.min(W, b.x + b.w - mx); x++) {
      const p = (y * W + x) * 4;
      ch[0].push(data[p]); ch[1].push(data[p + 1]); ch[2].push(data[p + 2]);
    }
  }
  return ch.map((a) => { a.sort((u, v) => u - v); return a[a.length >> 1] ?? 255; });
}

const at = (b0, k, step) => {
  const cx = b0.cx + k * step[0], cy = b0.cy + k * step[1];
  return { x: Math.round(cx - b0.w / 2), y: Math.round(cy - b0.h / 2), w: b0.w, h: b0.h, cx, cy, guessed: true };
};

/**
 * Swatches on shaded paper (near the spine) or touching a line can be missed.
 * They're evenly spaced, so: fill any skipped slot between found swatches,
 * and if the first one found is labelled, say, 3, put back the 1 and 2 before it.
 */
export function completeKeyRow(img, boxes) {
  if (boxes.length < 3) return boxes;
  const { width: W, height: H } = img;
  const steps = [];
  for (let i = 1; i < boxes.length; i++) steps.push([boxes[i].cx - boxes[i - 1].cx, boxes[i].cy - boxes[i - 1].cy]);
  const sx = steps.map((v) => v[0]).sort((a, b) => a - b);
  const dx = sx[sx.length >> 1];
  if (!(dx > 0)) return boxes;
  const sy = steps.filter((v) => Math.abs(v[0] / dx - 1) < 0.25).map((v) => v[1]).sort((a, b) => a - b);
  const step = [dx, sy.length ? sy[sy.length >> 1] : 0];
  const out = [boxes[0]];
  for (let i = 1; i < boxes.length; i++) {
    const k = Math.round((boxes[i].cx - boxes[i - 1].cx) / dx);
    if (k >= 2 && k <= 3 && Math.abs((boxes[i].cx - boxes[i - 1].cx) / dx - k) < 0.25) {
      for (let j = 1; j < k; j++) out.push(at(boxes[i - 1], j, step));
    }
    out.push(boxes[i]);
  }
  // Missing ones at the start: read the digit on the first two found.
  const s0 = labelScores(img, out[0], DIGITS), s1 = labelScores(img, out[1], DIGITS);
  const arg = (s) => s.indexOf(Math.max(...s));
  const d0 = arg(s0), d1 = arg(s1);
  if (d0 > 0 && d0 <= 4 && d1 === d0 + 1 && s0[d0] > 0.5) {
    const lead = [];
    for (let j = d0; j >= 1; j--) {
      const b = at(out[0], -j, step);
      if (b.x < 0 || b.y < 0 || b.x + b.w > W || b.y + b.h > H) { lead.length = 0; break; }
      lead.push(b);
    }
    out.unshift(...lead);
    if (lead.length) out[0].guessed = true;
  }
  // Otherwise step left one slot at a time while the slot looks like a
  // swatch: an even block of color with paper between it and its neighbour.
  if (!out[0].guessed) {
    for (let k = 0; k < 4; k++) {
      const b = at(out[0], -1, step);
      if (b.x < 0 || b.y < 0 || b.y + b.h > H || !looksLikeSwatch(img, b, out[0])) break;
      out.unshift(b);
    }
  }
  for (const b of out) if (b.guessed) b.color = sampleColor(img, b);
  return out;
}

function looksLikeSwatch(img, b, right) {
  const { width: W, data } = img;
  const px = (x, y) => { const p = (y * W + x) * 4; return [data[p], data[p + 1], data[p + 2]]; };
  const med = sampleColor(img, b);
  const mx = Math.floor(b.w / 6), my = Math.floor(b.h / 6);
  let tot = 0, near = 0;
  for (let y = b.y + my; y < b.y + b.h - my; y++) for (let x = b.x + mx; x < b.x + b.w - mx; x++) {
    const c = px(x, y); tot++;
    if (Math.hypot(c[0] - med[0], c[1] - med[1], c[2] - med[2]) < 45) near++;
  }
  if (!tot || near / tot < 0.7) return false;
  // the gap between this slot and the swatch to its right
  const gx0 = b.x + b.w + 1, gx1 = right.x - 2;
  if (gx1 < gx0) return false;
  let gs = [0, 0, 0], gn = 0;
  for (let y = b.y + (b.h >> 2); y < b.y + b.h - (b.h >> 2); y++) for (let x = gx0; x <= gx1; x++) {
    const c = px(x, y); gs[0] += c[0]; gs[1] += c[1]; gs[2] += c[2]; gn++;
  }
  gs = gs.map((v) => v / gn);
  const gapBright = Math.max(...gs);
  if (gapBright < 170) return false;
  return Math.hypot(gs[0] - med[0], gs[1] - med[1], gs[2] - med[2]) > 30;
}

/** The key's swatches: separate squares, or one strip of touching swatches. */
export function keyBoxes(img) {
  const sep = completeKeyRow(img, findKeySwatches(img));
  const strip = findKeyStrip(img);
  return strip.length > sep.length ? strip : sep;
}

/** The key as a palette [{ code, color }] (empty if none found). */
export function detectKeyPalette(img) {
  const boxes = keyBoxes(img);
  if (!boxes.length) return [];
  const codes = readKeyLabels(img, boxes);
  return boxes.map((b, i) => ({ code: codes[i] ?? CODES[i], color: rgbToHex(...b.color) }));
}


/**
 * Where the color key starts (the y of the top of its swatches), so a page
 * can be cropped above it. null if no key was found. This only locates the
 * key; its colors are read from the full page by detectKeyPalette /
 * detectLegend, before any crop.
 */
export function keyTop(img, photo = false) {
  if (photo) {
    const boxes = keyBoxes(img);
    return boxes.length >= 3 ? Math.min(...boxes.map((b) => b.y)) : null;
  }
  const info = {};
  const strip = findKeyStrip(img);
  if (!detectLegend(img, false, null, info).length || info.y == null || strip.length > info.runs.length) {
    return strip.length >= 3 ? Math.min(...strip.map((b) => b.y)) : null;
  }
  const { width: W, data } = img;
  // Start at the top of the key band and follow each swatch up near its
  // side (away from the digit) in case the key is printed a little tilted.
  let top = info.y0 ?? info.y;
  for (const r of info.runs) {
    const x = Math.min(r.e - 1, r.s + Math.max(2, ((r.e - r.s) * 0.15) | 0));
    let y = info.y0 ?? info.y;
    while (y > 0) {
      const i = ((y - 1) * W + x) * 4;
      if (data[i] + data[i + 1] + data[i + 2] >= 236 * 3) break;
      y--;
      if ((info.y0 ?? info.y) - y > info.med * 0.6) break; // not a swatch (ran into the drawing)
    }
    if ((info.y0 ?? info.y) - y <= info.med * 0.6) top = Math.min(top, y);
  }
  return top;
}

/**
 * Trim a swatch's box to where its own color is: a box that takes in the
 * paper between swatches gives the letter reader stray edges.
 */
function tightBox(img, b) {
  const { width: W, data } = img;
  const near = (x, y) => {
    const i = (y * W + x) * 4;
    return Math.abs(data[i] - b.color[0]) + Math.abs(data[i + 1] - b.color[1]) + Math.abs(data[i + 2] - b.color[2]) < 70;
  };
  // share of a column's (or row's) pixels that are the swatch color
  const col = (x) => { let n = 0; for (let y = b.y; y < b.y + b.h; y++) if (near(x, y)) n++; return n / b.h; };
  const row = (y, x0, x1) => { let n = 0; for (let x = x0; x < x1; x++) if (near(x, y)) n++; return n / Math.max(1, x1 - x0); };
  let x0 = b.x, x1 = b.x + b.w - 1, y0 = b.y, y1 = b.y + b.h - 1;
  const lim = Math.floor(b.w * 0.2), limY = Math.floor(b.h * 0.2);
  while (x0 < b.x + lim && col(x0) < 0.5) x0++;
  while (x1 > b.x + b.w - 1 - lim && col(x1) < 0.5) x1--;
  while (y0 < b.y + limY && row(y0, x0, x1 + 1) < 0.5) y0++;
  while (y1 > b.y + b.h - 1 - limY && row(y1, x0, x1 + 1) < 0.5) y1--;
  return { ...b, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/**
 * A printed page's key as a palette [{ code, color }], with the codes read
 * from the swatches (books skip letters, or use lowercase), from the same
 * swatches detectLegend finds. Empty if no key was found.
 */
export function legendPalette(img, tolerant = false, area = null, labelImg = img) {
  const info = {};
  const cols = detectLegend(img, tolerant, null, info, area);
  if (!cols.length) return [];
  let codes = null;
  if (cols.length > 10 && info.runs?.length === cols.length) {
    try {
      const boxes = info.runs.map((r) => tightBox(labelImg, { x: r.s, y: r.y0 ?? info.y0, w: r.e - r.s, h: (r.y1 ?? info.y1) - (r.y0 ?? info.y0) + 1, color: r.color }));
      codes = readKeyLabels(labelImg, boxes);
      if (new Set(codes).size !== codes.length || codes.some((c) => !c)) codes = null;
    } catch (e) {
      console.warn('Could not read the key labels', e);
      codes = null;
    }
  }
  return cols.map((color, i) => ({ code: codes?.[i] ?? CODES[i] ?? String(i + 1), color }));
}

// Re-read key: the usual spot first, then where this book's key was found
// before, then a wider look (a key drawn right at the bottom edge, set
// higher up, or at the top of the page). Returns the palette and the rows
// it came from, as shares of the page's height.
export function findKeyPalette(img, tolerant = false, bookArea = null) {
  const H = img.height;
  const tries = [
    null,
    bookArea && { y0: bookArea.y0 * H, y1: bookArea.y1 * H, loose: true },
    'tolerant',
    { y0: H * 0.62, y1: H },
    { y0: 0, y1: H * 0.2 },
  ].filter(Boolean);
  for (const t of tries) {
    const tol = t === 'tolerant' || tolerant;
    const area = t === 'tolerant' ? null : t;
    for (const tl of tol ? [true] : [false, true]) {
      const info = {};
      if (!detectLegend(img, tl, null, info, area).length) continue;
      const pal = legendPalette(img, tl, area);
      if (pal.length) return { pal, area: { y0: info.y0 / H, y1: (info.y1 + 1) / H } };
    }
  }
  return { pal: [], area: null };
}

// The key inside a box the person drew (page pixels). Everything outside
// the box reads as paper, so only what's in it can be taken for the key.
export function keyInBox(img, rect) {
  const { width: W, height: H, data } = img;
  const x0 = Math.max(0, Math.floor(rect.x)), x1 = Math.min(W, Math.ceil(rect.x + rect.w));
  const y0 = Math.max(0, Math.floor(rect.y)), y1 = Math.min(H, Math.ceil(rect.y + rect.h));
  if (x1 - x0 < 8 || y1 - y0 < 4) return { pal: [], area: null };
  // paper: a bright share of the whole page's darkest channel
  const hist = new Uint32Array(256);
  for (let y = 0; y < H; y += 4) for (let x = 0; x < W; x += 4) { const i = (y * W + x) * 4; hist[Math.min(data[i], data[i + 1], data[i + 2])]++; }
  let tot = 0; for (const v of hist) tot += v;
  let paper = 255;
  for (let v = 255, c = 0; v >= 0; v--) { c += hist[v]; if (c >= tot * 0.3) { paper = v; break; } }
  const first = readBox(img, paper, x0, x1, y0, y1);
  if (!first.pal.length || !first.info.runs?.length) return { pal: first.pal, area: first.area };
  // A box that cuts the row short: the key goes on past its edge, so read
  // the whole row (just the key's own height, so the drawing stays out).
  const runs = first.info.runs, sw = (runs[runs.length - 1].e - runs[0].s) / runs.length;
  const cutL = x0 > 0 && runs[0].s - x0 < sw * 1.5;
  const cutR = x1 < W && x1 - runs[runs.length - 1].e < sw * 1.5;
  if (!cutL && !cutR) return { pal: first.pal, area: first.area };
  const m = Math.max(2, Math.round((first.info.y1 - first.info.y0) * 0.15));
  const wide = readBox(img, paper, cutL ? 0 : x0, cutR ? W : x1,
    Math.max(0, first.info.y0 - m), Math.min(H, first.info.y1 + 1 + m));
  const best = wide.pal.length > first.pal.length ? wide : first;
  return { pal: best.pal, area: best.area };
}

/** Read the key inside one box of the page (see keyInBox). */
function readBox(img, paper, x0, x1, y0, y1) {
  const { width: W, height: H, data } = img;
  // a band around the box, padded with paper so the paper level stays right
  const pad = Math.max(8, Math.round(H * 0.03));
  const ta = Math.max(0, y0 - pad), tb = Math.min(H, y1 + pad);
  const strip = new ImageData(W, tb - ta);
  const d = strip.data;
  for (let y = ta; y < tb; y++) for (let x = 0; x < W; x++) {
    const o = ((y - ta) * W + x) * 4, i = (y * W + x) * 4;
    if (y >= y0 && y < y1 && x >= x0 && x < x1) { d[o] = data[i]; d[o + 1] = data[i + 1]; d[o + 2] = data[i + 2]; }
    else d[o] = d[o + 1] = d[o + 2] = paper;
    d[o + 3] = 255;
  }
  // read it as a strip of the full page, so sizes still go by the page
  const frame = { top: ta, height: H };
  for (const tl of [false, true]) {
    const info = {};
    const cols = detectLegend(strip, tl, frame, info, { y0: y0 - ta, y1: y1 - ta, loose: true });
    if (!cols.length) continue;
    // labels are read on the page itself, where they may sit just outside the box
    let codes = null;
    if (cols.length > 10 && info.runs?.length === cols.length) {
      try {
        const boxes = info.runs.map((r) => tightBox(img, { x: r.s, y: (r.y0 ?? info.y0 - ta) + ta, w: r.e - r.s, h: (r.y1 ?? info.y1 - ta) - (r.y0 ?? info.y0 - ta) + 1, color: r.color }));
        codes = readKeyLabels(img, boxes);
        if (new Set(codes).size !== codes.length || codes.some((c) => !c)) codes = null;
      } catch { codes = null; }
    }
    return {
      pal: cols.map((color, i) => ({ code: codes?.[i] ?? CODES[i] ?? String(i + 1), color })),
      area: { y0: info.y0 / H, y1: (info.y1 + 1) / H },
      info,
    };
  }
  return { pal: [], area: null, info: {} };
}
