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
    for (const close of [1, 2]) findIn(c, close, hy0, core, R, W, H, { minH, maxH, minW, maxW, minInk, keyCut, templates }, found);
    await tick();
  }
  return found;
}

function findIn(c, close, hy0, core, R, W, H, opt, found) {
  const { data: g, w: cw, h: ch } = c;
  const n = cw * ch;
  // Paper level: the brightest pixel in each 32px block, spread to its
  // neighbours. Print is anything clearly darker than the paper around it.
  const B = 32, bw = Math.ceil(cw / B), bh = Math.ceil(ch / B);
  const bmax = new Uint8Array(bw * bh);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const v = g[y * cw + x], k = ((y / B) | 0) * bw + ((x / B) | 0);
    if (v > bmax[k]) bmax[k] = v;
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
  const ink = new Uint8Array(n); // how much darker than the paper (0 = paper)
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    const i = y * cw + x, d = paper[((y / B) | 0) * bw + ((x / B) | 0)] - g[i];
    ink[i] = d > 25 ? Math.min(255, d) : 0;
  }
  // Join the dots by a hair: grow the print by `close` pixels (square),
  // as a row pass then a column pass.
  const rowG = new Uint8Array(n), grown = new Uint8Array(n);
  for (let y = 0; y < ch; y++) {
    const r = y * cw;
    let last = -1e9;
    for (let x = 0; x < cw; x++) { if (ink[r + x]) last = x; if (x - last <= close) rowG[r + x] = 1; }
    last = 1e9;
    for (let x = cw - 1; x >= 0; x--) { if (ink[r + x]) last = x; if (last - x <= close) rowG[r + x] = 1; }
  }
  for (let x = 0; x < cw; x++) {
    let last = -1e9;
    for (let y = 0; y < ch; y++) { if (rowG[y * cw + x]) last = y; if (y - last <= close) grown[y * cw + x] = 1; }
    last = 1e9;
    for (let y = ch - 1; y >= 0; y--) { if (rowG[y * cw + x]) last = y; if (last - y <= close) grown[y * cw + x] = 1; }
  }
  // Pieces of print (8-connected), kept if a number's size.
  const lab = new Int32Array(n), stack = new Int32Array(n);
  let next = 0;
  for (let s = 0; s < n; s++) {
    if (!grown[s] || lab[s]) continue;
    next++;
    let sp = 0, x0 = cw, y0 = ch, x1 = -1, y1 = -1, count = 0, inkN = 0;
    stack[sp++] = s; lab[s] = next;
    while (sp) {
      const q = stack[--sp], qx = q % cw, qy = (q / cw) | 0;
      count++;
      if (ink[q]) inkN++;
      if (qx < x0) x0 = qx; if (qx > x1) x1 = qx; if (qy < y0) y0 = qy; if (qy > y1) y1 = qy;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = qy + dy; if (yy < 0 || yy >= ch) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = qx + dx; if (xx < 0 || xx >= cw) continue;
          const k = yy * cw + xx;
          if (grown[k] && !lab[k]) { lab[k] = next; stack[sp++] = k; }
        }
      }
    }
    const bwH = x1 - x0 + 1, bhH = y1 - y0 + 1;
    const ww = bwH / R, hh = bhH / R;
    if (hh < opt.minH || hh > opt.maxH || ww < opt.minW || ww > opt.maxW || inkN < opt.minInk) continue;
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
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = y * cw + x;
      if (lab[i] === next) m[(y - y0) * bwH + (x - x0)] = ink[i];
    }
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
      const i = y * cw + x;
      if (lab[i] !== next || !ink[i]) continue;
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
