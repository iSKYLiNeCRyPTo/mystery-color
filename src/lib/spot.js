// Numbers first: find the printed numbers and letters in the sharp print of a
// page before its lines are redrawn. At the working size (and after the line
// cleanup darkens and thickens the print) a number printed close to a line
// merges with it and gets traced as a bit of line; in the sharp print most of
// them still stand apart. The ink of every number found here is handed to the
// redraw (kept as print, never traced as line) and to the number reader.
//
// The sharp print gets a gentle preparation of its own, the opposite of the
// line cleanup: paper evened out (so faint or yellowed areas read like the
// rest), the scan's dotted strokes joined by a hair, no darkening and no
// thickening.

import { describeGlyph, templatesFor, dot, applyRules } from './codes.js';

export const SPOT_VERSION = 1;
const BASE = 2800;
// Every code a page can use: the finds only have to read clearly as *some*
// number or letter (the page's own key is read later).
const ALL_CODES = '0123456789ABCDEFGHIJ'.split('');
const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * sampler: async (x, y, w, h) => { data: gray Uint8, w, h } sharper crop of a
 *   working-size rectangle (with sampler.R = sharp pixels per working pixel).
 * W, H: the full page at working size. keyCut: share of H below which the
 *   color key starts (marks there are ignored).
 * Returns [{ x, y, w, h, px: Uint32Array }] in full-page working pixels:
 *   each found number's box and its ink.
 */
export async function spotMarks(sampler, W, H, { keyCut = 0.94 } = {}) {
  const R = sampler.R;
  if (!R || R < 1.5) return []; // no sharper print to look at
  const f = Math.max(W, H) / BASE;
  const minH = 9 * f, maxH = 34 * f, minW = 4 * f, maxW = 34 * f;
  const minInk = Math.round((2 * R) * (2 * R));
  const templates = templatesFor(ALL_CODES);
  const found = [];
  const STEP = Math.floor(1000 / R), OVER = Math.ceil(maxH) + 4;
  for (let y0 = 0; y0 < H * keyCut; y0 += STEP) {
    const rows = Math.min(H - y0, STEP + OVER);
    const c = await sampler(0, y0, W, rows);
    const hy0 = Math.floor(y0 * R);
    const core = Math.floor((y0 + STEP) * R) - hy0; // marks starting below this belong to the next strip
    const ink = inkOf(c);
    for (const close of [1, 2]) findIn(ink, c.w, c.h, close, hy0, core, R, W, H, { minH, maxH, minW, maxW, minInk, keyCut, templates }, found);
    await tick();
  }
  return found;
}

/** How much darker than the paper around it each pixel is (0 = paper). */
function inkOf({ data: g, w: cw, h: ch }) {
  // Paper level: the brightest pixel in each 32px block, spread to its
  // neighbours. Print is anything clearly darker than the paper around it.
  const bw = Math.ceil(cw / 32), bh = Math.ceil(ch / 32);
  const bmax = new Uint8Array(bw * bh);
  for (let y = 0; y < ch; y++) {
    const r = y * cw, br = (y >> 5) * bw;
    for (let b = 0, x = 0; b < bw; b++) {
      const e = Math.min(cw, x + 32);
      let m = bmax[br + b];
      for (; x < e; x++) if (g[r + x] > m) m = g[r + x];
      bmax[br + b] = m;
    }
  }
  const paper = new Uint8Array(bw * bh);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    let m = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = by + dy, xx = bx + dx;
      if (yy >= 0 && xx >= 0 && yy < bh && xx < bw && bmax[yy * bw + xx] > m) m = bmax[yy * bw + xx];
    }
    paper[by * bw + bx] = m;
  }
  const ink = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    const r = y * cw, br = (y >> 5) * bw;
    for (let b = 0, x = 0; b < bw; b++) {
      const e = Math.min(cw, x + 32), p = paper[br + b];
      for (; x < e; x++) { const d = p - g[r + x]; if (d > 25) ink[r + x] = d; }
    }
  }
  return ink;
}

function findIn(ink, cw, ch, close, hy0, core, R, W, H, opt, found) {
  // Join the dots by a hair: the print grown by `close` pixels (square), and
  // its pieces (8-connected). Worked out on runs of print along each row
  // instead of pixel by pixel: a page is mostly paper, so there are few.
  let cap = 1 << 15, n = 0;
  let a0 = new Int32Array(cap), a1 = new Int32Array(cap); // each run's first and last x
  const rowAt = new Int32Array(ch + 1);
  const near = new Int32Array(ch); // rows with print, as a running count
  for (let y = 0, c = 0; y < ch; y++) {
    const r = y * cw;
    let any = 0;
    for (let x = 0; x < cw; x++) if (ink[r + x]) { any = 1; break; }
    near[y] = c += any;
  }
  const line = new Uint8Array(cw + 1);
  for (let y = 0; y < ch; y++) {
    rowAt[y] = n;
    const ya = Math.max(0, y - close), yb = Math.min(ch - 1, y + close);
    if (near[yb] === (ya ? near[ya - 1] : 0)) continue;
    for (let x = 0; x < cw; x++) line[x] = 0;
    for (let yy = ya; yy <= yb; yy++) { const r = yy * cw; for (let x = 0; x < cw; x++) line[x] |= ink[r + x]; }
    let s = -1, last = 0;
    for (let x = 0; x < cw; x++) {
      if (!line[x]) continue;
      if (s >= 0 && x - last > 2 * close + 1) {
        if (n === cap) grow();
        a0[n] = Math.max(0, s - close); a1[n++] = last + close; s = x;
      } else if (s < 0) s = x;
      last = x;
    }
    if (s >= 0) { if (n === cap) grow(); a0[n] = Math.max(0, s - close); a1[n++] = Math.min(cw - 1, last + close); }
  }
  rowAt[ch] = n;
  function grow() {
    cap *= 2;
    const b0 = new Int32Array(cap), b1 = new Int32Array(cap);
    b0.set(a0); b1.set(a1); a0 = b0; a1 = b1;
  }
  // join runs that touch the row above; a piece is known by its first run
  const up = new Int32Array(n);
  for (let k = 0; k < n; k++) up[k] = k;
  const root = (k) => { while (up[k] !== k) { up[k] = up[up[k]]; k = up[k]; } return k; };
  for (let y = 1; y < ch; y++) {
    let p = rowAt[y - 1];
    const pe = rowAt[y];
    for (let k = rowAt[y]; k < rowAt[y + 1]; k++) {
      while (p < pe && a1[p] < a0[k] - 1) p++;
      for (let q = p; q < pe && a0[q] <= a1[k] + 1; q++) {
        const a = root(q), b = root(k);
        if (a < b) up[b] = a; else if (b < a) up[a] = b;
      }
    }
  }
  const X0 = new Int32Array(n).fill(cw), X1 = new Int32Array(n).fill(-1), Y0 = new Int32Array(n), Y1 = new Int32Array(n);
  for (let y = 0; y < ch; y++) for (let k = rowAt[y]; k < rowAt[y + 1]; k++) {
    const t = root(k);
    if (t === k) Y0[t] = y;
    Y1[t] = y;
    if (a0[k] < X0[t]) X0[t] = a0[k];
    if (a1[k] > X1[t]) X1[t] = a1[k];
  }
  // Pieces of a number's size are read, in reading order.
  for (let piece = 0; piece < n; piece++) {
    if (up[piece] !== piece) continue;
    const x0 = X0[piece], x1 = X1[piece], y0 = Y0[piece], y1 = Y1[piece];
    const bwH = x1 - x0 + 1, bhH = y1 - y0 + 1;
    const ww = bwH / R, hh = bhH / R;
    if (hh < opt.minH || hh > opt.maxH || ww < opt.minW || ww > opt.maxW) continue;
    if (y0 === 0 && hy0 > 0) continue;  // cut by the strip's top: the strip before has it whole
    if (y1 === ch - 1) continue;         // cut by the strip's bottom: the next strip has it whole
    if (y0 >= core) continue;            // the next strip's
    const wy = (hy0 + y0) / R;
    if (wy >= H * opt.keyCut) continue;
    // Read it. A find only takes its ink out of the line tracing (kept as
    // print, still drawn and still a wall for fills), and the number reader
    // decides later whether it counts as a number; so here it only has to
    // look like a mark of print, not a bit of line: thin readings (a bit of
    // line reads like a 1 or an I) must be clear, anything else only loosely
    // number-like.
    const m = new Float32Array(bwH * bhH);
    let inkN = 0;
    for (let y = y0; y <= y1; y++) for (let k = rowAt[y]; k < rowAt[y + 1]; k++) {
      if (a1[k] < x0 || a0[k] > x1 || root(k) !== piece) continue;
      for (let x = a0[k]; x <= a1[k]; x++) {
        const v = ink[y * cw + x];
        if (v) { inkN++; m[(y - y0) * bwH + (x - x0)] = v; }
      }
    }
    if (inkN < opt.minInk) continue;
    const d = describeGlyph(m, bwH, bhH);
    if (!d) continue;
    const scores = opt.templates.map((vs) => vs.reduce((a, v) => Math.max(a, dot(v, d.vec)), -1));
    let best = 0;
    for (let k = 1; k < scores.length; k++) if (scores[k] > scores[best]) best = k;
    const score = Math.max(...scores);
    const code = ALL_CODES[applyRules(best, d, ALL_CODES, scores)];
    const thin = code === '1' || code === 'I' || code === 'J' || code === '7';
    const a = ww / hh;
    if (thin ? !(score >= 0.8 && d.aspect >= 0.3) : !(score >= 0.45 && a >= 0.4 && a <= 1.15)) continue;
    // Its box and ink at working size (a finer pass may already have it).
    const bx = Math.floor(x0 / R), by = Math.floor(wy), bx1 = Math.ceil((x1 + 1) / R), by1 = Math.ceil((hy0 + y1 + 1) / R);
    if (found.some((o) => o.x < bx1 && bx < o.x + o.w && o.y < by1 && by < o.y + o.h)) continue;
    const px = new Set();
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      if (!m[(y - y0) * bwH + (x - x0)]) continue;
      const X = Math.floor(x / R), Y = Math.floor((hy0 + y) / R);
      if (X >= 0 && Y >= 0 && X < W && Y < H) px.add(Y * W + X);
    }
    found.push({ x: bx, y: by, w: bx1 - bx, h: by1 - by, px: Uint32Array.from(px), code, score });
  }
}

/**
 * The found numbers as a mask over the full page (1 = a number's ink, grown
 * by one working pixel to take in the soft edge the line cleanup gives it),
 * for the redraw.
 */
export function spotMask(spots, W, H) {
  const m = new Uint8Array(W * H);
  for (const s of spots) {
    for (const i of s.px) {
      const x = i % W, y = (i / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= s.x - 1 && yy >= s.y - 1 && xx <= s.x + s.w && yy <= s.y + s.h && xx >= 0 && yy >= 0 && xx < W && yy < H) m[yy * W + xx] = 1;
      }
    }
  }
  return m;
}
