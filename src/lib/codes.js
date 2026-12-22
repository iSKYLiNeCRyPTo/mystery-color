// Reading the printed codes (1-9, 0, A, B, ...) inside each shape.
//
// 1. Shapes: every open area between the lines gets a region id.
// 2. Codes: small marks that don't touch the line network. Each one is
//    cropped from a sharper render of the page when available, normalized
//    to a 20x28 grid and compared with font-drawn reference characters.
// 3. Two shape checks fix this font's look-alikes (1 vs 4, 8 vs B).
// 4. Shapes you've already filled with a swatch's color become confirmed
//    examples of what that code looks like on this page; remaining codes are
//    matched against them first. Recognition gets better as you color.

import { floodFill } from './fill.js';
import { dilate } from './imageproc.js';

const GW = 20, GH = 28;              // normalized glyph grid
const BASE = 2800;                   // sizes below were measured at this long edge

// ------------------------------------------------------------------ helpers

function resizeArea(src, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh);
  const fx = sw / dw, fy = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = y * fy, y1 = y0 + fy;
    for (let x = 0; x < dw; x++) {
      const x0 = x * fx, x1 = x0 + fx;
      let acc = 0, wsum = 0;
      for (let sy = Math.floor(y0); sy < Math.min(sh, Math.ceil(y1)); sy++) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        if (wy <= 0) continue;
        for (let sx = Math.floor(x0); sx < Math.min(sw, Math.ceil(x1)); sx++) {
          const wx = Math.min(x1, sx + 1) - Math.max(x0, sx);
          if (wx <= 0) continue;
          acc += src[sy * sw + sx] * wx * wy;
          wsum += wx * wy;
        }
      }
      out[y * dw + x] = wsum ? acc / wsum : 0;
    }
  }
  return out;
}

const GK = (() => {
  const s = 1.2, k = [];
  let sum = 0;
  for (let i = -2; i <= 2; i++) { const v = Math.exp(-(i * i) / (2 * s * s)); k.push(v); sum += v; }
  return k.map((v) => v / sum);
})();

function blur(g, w, h) {
  const t = new Float32Array(w * h), o = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0;
    for (let k = -2; k <= 2; k++) { const xx = Math.min(w - 1, Math.max(0, x + k)); a += g[y * w + xx] * GK[k + 2]; }
    t[y * w + x] = a;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0;
    for (let k = -2; k <= 2; k++) { const yy = Math.min(h - 1, Math.max(0, y + k)); a += t[yy * w + x] * GK[k + 2]; }
    o[y * w + x] = a;
  }
  return o;
}

/**
 * ink: Float32Array (w*h), bigger = darker. Returns { vec, aspect, waist, span }
 * or null. vec is a unit vector (zero mean) of the blurred 20x28 grid.
 */
export function describeGlyph(ink, w, h) {
  const pos = [];
  for (let i = 0; i < ink.length; i++) if (ink[i] > 0) pos.push(ink[i]);
  if (pos.length < 6) return null;
  pos.sort((a, b) => a - b);
  const p95 = Math.max(1e-6, pos[Math.floor(pos.length * 0.95)]);
  const n = new Float32Array(ink.length);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = Math.min(1, ink[y * w + x] / p95);
    n[y * w + x] = v;
    if (v > 0.3) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (bh < 4) return null;
  const crop = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) crop[y * bw + x] = n[(y + y0) * w + x + x0];

  // Shape checks on the binary glyph.
  let lw = 0, span = 0;
  {
    const L = new Array(bh).fill(NaN);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (crop[y * bw + x] > 0.35) { L[y] = x; break; }
    const rng = (a, b, fn) => { let r = fn === 'min' ? Infinity : -Infinity; for (let y = a; y < b; y++) if (!Number.isNaN(L[y])) r = fn === 'min' ? Math.min(r, L[y]) : Math.max(r, L[y]); return r; };
    const a = Math.floor(bh * 0.15), b = Math.floor(bh * 0.4), c = Math.floor(bh * 0.6), d = Math.floor(bh * 0.85);
    const mid = rng(b, c, 'max'), edge = Math.min(rng(a, b, 'min'), rng(c, d, 'min'));
    lw = Number.isFinite(mid) && Number.isFinite(edge) ? (mid - edge) / bw : 0;
    for (let y = Math.floor(bh * 0.55); y < Math.floor(bh * 0.85); y++) {
      let f = -1, l = -1;
      for (let x = 0; x < bw; x++) if (crop[y * bw + x] > 0.35) { if (f < 0) f = x; l = x; }
      if (f >= 0) span = Math.max(span, (l - f + 1) / bw);
    }
  }

  const s = Math.min(GW / bw, GH / bh);
  const nw = Math.max(1, Math.round(bw * s)), nh = Math.max(1, Math.round(bh * s));
  const small = resizeArea(crop, bw, bh, nw, nh);
  const grid = new Float32Array(GW * GH);
  const ox = (GW - nw) >> 1, oy = (GH - nh) >> 1;
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) grid[(y + oy) * GW + x + ox] = small[y * nw + x];
  const g = blur(grid, GW, GH);
  let mean = 0;
  for (const v of g) mean += v;
  mean /= g.length;
  let norm = 0;
  for (let i = 0; i < g.length; i++) { g[i] -= mean; norm += g[i] * g[i]; }
  norm = Math.sqrt(norm);
  if (!norm) return null;
  for (let i = 0; i < g.length; i++) g[i] /= norm;
  return { vec: g, aspect: bw / bh, waist: lw, span };
}

export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Font-drawn reference characters (computed once per set of codes).
const templateCache = new Map();
export function templatesFor(codes) {
  const key = codes.join('');
  if (templateCache.has(key)) return templateCache.get(key);
  const fonts = ['Arial', 'Helvetica', 'sans-serif'];
  const out = codes.map(() => []);
  for (const font of fonts) {
    for (const size of [16, 22]) {
      // wide enough for two-digit codes (10, 11...)
      const wide = Math.max(1, ...codes.map((c) => c.length));
      const big = document.createElement('canvas');
      big.width = size * 4 * wide; big.height = size * 4;
      const bctx = big.getContext('2d', { willReadFrequently: true });
      const small = document.createElement('canvas');
      small.width = Math.round((size * 4 * wide) / 3); small.height = Math.round((size * 4) / 3);
      const sctx = small.getContext('2d', { willReadFrequently: true });
      codes.forEach((ch, ci) => {
        bctx.fillStyle = '#000';
        bctx.fillRect(0, 0, big.width, big.height);
        bctx.fillStyle = '#fff';
        bctx.textBaseline = 'top';
        bctx.font = `${size * 3}px ${font}`;
        bctx.fillText(ch, size / 2, size / 4);
        sctx.clearRect(0, 0, small.width, small.height);
        sctx.imageSmoothingQuality = 'high';
        sctx.drawImage(big, 0, 0, small.width, small.height);
        const d = sctx.getImageData(0, 0, small.width, small.height).data;
        const ink = new Float32Array(small.width * small.height);
        for (let i = 0; i < ink.length; i++) ink[i] = d[i * 4];
        const g = describeGlyph(ink, small.width, small.height);
        if (g) out[ci].push(g.vec);
      });
    }
  }
  templateCache.set(key, out);
  return out;
}

// ------------------------------------------------------------------ analysis

const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * Find shapes and the codes printed in them.
 *   gray, W, H   working-resolution page
 *   barrier      the fill barrier (1 = line)
 *   gap          the line-gap setting used for the barrier
 *   codes        palette codes in order, e.g. ['1', ..., 'C']
 *   hiRes        optional async (x, y, w, h) => { data: Uint8 gray, w, h }
 *                giving a sharper crop of that working-res rectangle
 *   scale        long edge of the full page (when gray is a crop of it)
 *   keyCut       marks starting below this share of H are ignored (the
 *                color key); 1 when the page is already cropped above it
 *   lines        optional mask (nonzero = a printed line, from the redraw). Numbers
 *                printed against a line join the line network and are missed
 *                on the first look; with the lines taken away they are found
 *                there. knots: the bits of the redraw that are such numbers
 *                traced as lines (see lineMask), to be shown as print again.
 */
export async function analyzePage({ gray, W, H, partition, codes, hiRes, onProgress, scale, keyCut = 0.94, lines = null, knots = null, extra = null }) {
  const N = W * H;
  const f = (scale || Math.max(W, H)) / BASE;

  // 1. Shapes: the page's traced shapes (every pixel belongs to one).
  const region = partition.label;
  const regions = partition.regions.map((r) => (r ? { ...r, glyphs: [] } : null));
  await tick();

  // 2. Code marks: small dark components that don't touch the line network.
  const dark = new Uint8Array(N);
  for (let i = 0; i < N; i++) dark[i] = gray[i] < 240 ? 1 : 0;
  dilate(dark, W, H, 1);
  const open = new Uint8Array(N);
  for (let i = 0; i < N; i++) open[i] = dark[i] ? 0 : 1; // floodFill fills where block == 0
  const comp = new Int32Array(N);
  const glyphs = [];
  const minH = 9 * f, maxH = 34 * f, minW = 4 * f, maxW = 34 * f, maxY = H * keyCut;
  let next = 1;
  for (let i = 0; i < N; i++) {
    if (!dark[i] || comp[i]) continue;
    const r = floodFill(open, comp, W, H, i % W, (i / W) | 0, next);
    const w = r.maxX - r.minX + 1, h = r.maxY - r.minY + 1;
    if (h >= minH && h <= maxH && w >= minW && w <= maxW && r.minY < maxY) {
      glyphs.push({ id: next, x: r.minX, y: r.minY, w, h, region: 0 });
    }
    next++;
  }
  await tick();

  // Which shape each mark sits in: the shape that owns most of its pixels.
  const placeMark = (g, lab) => {
    const counts = new Map();
    for (let y = g.y; y < g.y + g.h; y++) for (let x = g.x; x < g.x + g.w; x++) {
      const i = y * W + x;
      if (lab[i] !== g.id) continue;
      const id = region[i];
      if (id) counts.set(id, (counts.get(id) || 0) + 1);
    }
    let best = 0, bc = 0;
    for (const [id, c] of counts) if (c > bc) { bc = c; best = id; }
    g.region = best;
  };
  for (const g of glyphs) placeMark(g, comp);

  // 2a. Numbers found first in the sharp print (see spot.js): most are found
  // above too; the rest were joined to a line here and are added now.
  for (const sp of extra || []) {
    const dup = glyphs.some((g) => {
      const ix = Math.min(g.x + g.w, sp.x + sp.w) - Math.max(g.x, sp.x);
      const iy = Math.min(g.y + g.h, sp.y + sp.h) - Math.max(g.y, sp.y);
      return ix > 0 && iy > 0 && ix * iy > 0.3 * Math.min(g.w * g.h, sp.w * sp.h);
    });
    if (dup || sp.y >= maxY) continue;
    const id = next++;
    for (const i of sp.px) comp[i] = id;
    // judged like a number found against a line (it may be a bit of line)
    const g = { id, x: sp.x, y: sp.y, w: sp.w, h: sp.h, region: 0, spotted: true, touch: true };
    placeMark(g, comp);
    if (!g.region) continue;
    g.px = Array.from(sp.px);
    glyphs.push(g);
  }

  // 2b. Numbers printed against a line: look again with the lines taken
  // away. What turns up there is kept only if it reads clearly (below).
  if (lines) {
    const isMark = new Uint8Array(next + 1);
    for (const g of glyphs) isMark[g.id] = 1;
    const dark2 = new Uint8Array(N);
    for (let i = 0; i < N; i++) dark2[i] = gray[i] < 240 && !lines[i] && !isMark[comp[i]] ? 1 : 0;
    dilate(dark2, W, H, 1);
    for (let i = 0; i < N; i++) if (lines[i] || isMark[comp[i]]) dark2[i] = 0;
    const open2 = new Uint8Array(N);
    for (let i = 0; i < N; i++) open2[i] = dark2[i] ? 0 : 1;
    const comp2 = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      if (!dark2[i] || comp2[i]) continue;
      const id = next++;
      const r = floodFill(open2, comp2, W, H, i % W, (i / W) | 0, id);
      const w = r.maxX - r.minX + 1, h = r.maxY - r.minY + 1;
      if (h < minH || h > maxH || w < minW || w > maxW || r.minY >= maxY) continue;
      const g = { id, x: r.minX, y: r.minY, w, h, region: 0, touch: true };
      placeMark(g, comp2);
      if (!g.region) continue;
      // Give the mark back the ink at its edge that was taken with the line
      // (all but the line itself), so it reads whole.
      for (let y = g.y; y < g.y + h; y++) for (let x = g.x; x < g.x + w; x++) if (comp2[y * W + x] === id) comp[y * W + x] = id;
      for (let pass = 0; pass < 2; pass++) {
        const add = [];
        const x0 = Math.max(1, g.x - 1), x1 = Math.min(W - 2, g.x + g.w), y0 = Math.max(1, g.y - 1), y1 = Math.min(H - 2, g.y + g.h);
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const i = y * W + x;
          if (comp[i] === id || lines[i] !== 1 || gray[i] >= 240) continue;
          if (comp[i - 1] === id || comp[i + 1] === id || comp[i - W] === id || comp[i + W] === id) add.push(i);
        }
        for (const i of add) {
          comp[i] = id;
          const x = i % W, y = (i / W) | 0;
          if (x < g.x) { g.w += g.x - x; g.x = x; } else if (x >= g.x + g.w) g.w = x - g.x + 1;
          if (y < g.y) { g.h += g.y - y; g.y = y; } else if (y >= g.y + g.h) g.h = y - g.y + 1;
        }
      }
      g.px = [];
      for (let y = g.y; y < g.y + g.h; y++) for (let x = g.x; x < g.x + g.w; x++) if (comp[y * W + x] === id) g.px.push(y * W + x);
      glyphs.push(g);
    }
  }

  // 2c. Two-digit codes (10, 11...): the digits print as two marks side by
  // side, so pairs like that in the same shape are read as one.
  if (codes.some((c) => c.length > 1)) {
    const byRegion = new Map();
    for (const g of glyphs) { if (!byRegion.has(g.region)) byRegion.set(g.region, []); byRegion.get(g.region).push(g); }
    const gone = new Set();
    for (const list of byRegion.values()) {
      list.sort((a, b) => a.x - b.x);
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (gone.has(a)) continue;
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j];
          if (gone.has(b)) continue;
          const hMax = Math.max(a.h, b.h), hMin = Math.min(a.h, b.h);
          const gap = b.x - (a.x + a.w);
          if (gap > hMax * 0.6) break;
          const overlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
          if (gap < -1 || hMin < hMax * 0.75 || overlap < hMin * 0.7 || b.x + b.w - a.x > hMax * 1.7) continue;
          for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) if (comp[y * W + x] === b.id) comp[y * W + x] = a.id;
          if (b.px) a.px = [...(a.px || []), ...b.px];
          const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
          a.w = Math.max(a.x + a.w, b.x + b.w) - x0; a.h = Math.max(a.y + a.h, b.y + b.h) - y0; a.x = x0; a.y = y0;
          a.pair = true;
          gone.add(b);
          break;
        }
      }
    }
    if (gone.size) for (let i = glyphs.length - 1; i >= 0; i--) if (gone.has(glyphs[i])) glyphs.splice(i, 1);
  }

  // 3. Describe each mark (sharper crop if we can get one).
  const templates = templatesFor(codes);
  let done = 0;
  for (const g of glyphs) {
    let ink, w, h;
    if (hiRes) {
      const c = await hiRes(g.x - 1, g.y - 1, g.w + 2, g.h + 2);
      w = c.w; h = c.h;
      ink = new Float32Array(w * h);
      const sx = (g.w + 2) / w, sy = (g.h + 2) / h;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        // keep only pixels of this mark (its low-res mask, grown by one pixel)
        const lx = Math.min(W - 1, Math.max(0, Math.floor(g.x - 1 + x * sx)));
        const ly = Math.min(H - 1, Math.max(0, Math.floor(g.y - 1 + y * sy)));
        let inMark = false;
        for (let dy = -1; dy <= 1 && !inMark; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = lx + dx, yy = ly + dy;
          if (xx >= 0 && yy >= 0 && xx < W && yy < H && comp[yy * W + xx] === g.id) { inMark = true; break; }
        }
        ink[y * w + x] = inMark ? Math.max(0, 250 - c.data[y * w + x]) : 0;
      }
      g.hi = { ink, w, h }; // the sharp print of this mark, for drawing it as printed
    } else {
      w = g.w; h = g.h;
      ink = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = (g.y + y) * W + g.x + x;
        ink[y * w + x] = comp[i] === g.id ? Math.max(0, 250 - gray[i]) : 0;
      }
    }
    const desc = describeGlyph(ink, w, h);
    if (desc) {
      Object.assign(g, desc);
      // template match: best variant per code
      const scores = templates.map((vs) => vs.reduce((m, v) => Math.max(m, dot(v, desc.vec)), -1));
      let best = 0;
      for (let c = 1; c < scores.length; c++) if (scores[c] > scores[best]) best = c;
      g.scores = scores;
      g.tpl = applyRules(best, desc, codes, scores);
      g.ruled = g.tpl !== best; // a look-alike rule overrode the best match
      const sorted = [...scores].sort((a, b) => b - a);
      g.tplScore = sorted[0];
      g.tplMargin = sorted[0] - (sorted[1] ?? 0);
    }
    if (++done % 40 === 0) { onProgress?.(done / glyphs.length); await tick(); }
  }

  // A mark found against a line must read clearly as one of the codes, at
  // least as well as most numbers on the page, and be a number's size (a
  // left-over bit of line reads as nothing in particular).
  const plain = glyphs.filter((g) => g.vec && !g.touch);
  const scores = plain.map((g) => g.tplScore).sort((a, b) => a - b);
  const heights = plain.map((g) => g.h).sort((a, b) => a - b);
  const bar = Math.max(0.6, scores[Math.floor(scores.length * 0.35)] ?? 1);
  // A bit of line reads most like a 1, so a 1 has to read better still.
  const bar1 = Math.max(bar, scores[Math.floor(scores.length * 0.75)] ?? 1);
  const medH = heights[heights.length >> 1] ?? 0;
  const clear = (g) => {
    const one = codes[g.tpl] === '1';
    if (g.tplScore < (one ? bar1 : bar) || g.tplMargin < (one ? 0.15 : 0.06)) return false;
    if (g.h < medH * 0.8 || g.h > medH * 1.25) return false;
    const a = g.w / g.h;
    return a <= 0.95 && (codes[g.tpl] === '1' || a >= 0.45);
  };
  // A shape that otherwise has no number takes a slightly less certain find
  // (a missing number leaves a shape nobody knows to color), but never a
  // bare bar: a bit of line reads a lot like a 1 or an I.
  const numbered = new Set(plain.filter((g) => g.region).map((g) => g.region));
  const fallback = (g) => {
    if (numbered.has(g.region)) return false;
    const c = codes[g.tpl];
    if (c === '1' || c === 'I') return g.tplScore >= bar && g.tplMargin >= 0.1 && g.aspect >= 0.3 && g.h >= medH * 0.8 && g.h <= medH * 1.25;
    if (g.tplScore < Math.max(0.55, bar - 0.1) || g.tplMargin < 0.05) return false;
    if (g.h < medH * 0.7 || g.h > medH * 1.35) return false;
    const a = g.w / g.h;
    return a >= 0.45 && a <= 1.05;
  };
  const kept = glyphs.filter((g) => g.vec && g.region && (!g.touch || (plain.length >= 20 && (clear(g) || fallback(g)))));
  // The redraw's knots under each number found against a line
  for (const g of kept) {
    if (!g.touch) continue;
    g.knotPolys = [];
    for (const k of knots || []) {
      if (k.x1 < g.x - 2 || k.x0 > g.x + g.w + 1 || k.y1 < g.y - 2 || k.y0 > g.y + g.h + 1) continue;
      g.knotPolys.push(...k.polys);
    }
  }
  for (const g of kept) regions[g.region]?.glyphs.push(g);
  return { W, H, region, regions, glyphs: kept, codes: [...codes] };
}

/**
 * Read the page's numbers again with the key's own labels too (the book's
 * font, from keyLabelGlyphs): each code's score is the average of the font
 * match and the key-label match, so look-alikes in this font (5 and 6, C and
 * G) are told apart before any shape is colored. Returns how many reads
 * changed.
 */
export function readWithKey(an, keyDescs) {
  if (!an?.glyphs || !keyDescs || keyDescs.filter(Boolean).length < 3) return 0;
  let changed = 0;
  for (const g of an.glyphs) {
    if (!g.vec || !g.scores || g.scores.length !== keyDescs.length) continue;
    const ks = g.scores.map((v, i) => (keyDescs[i] ? dot(keyDescs[i].vec, g.vec) : v));
    const sc = g.scores.map((v, i) => (v + ks[i]) / 2);
    const top = (arr) => {
      let b = 0;
      for (let c = 1; c < arr.length; c++) if (arr[c] > arr[b]) b = c;
      const sorted = [...arr].sort((x, y) => y - x);
      return { b, s: sorted[0], m: sorted[0] - (sorted[1] ?? 0) };
    };
    const F = top(g.scores), K = top(ks), B = top(sc);
    const prev = g.tpl;
    g.scores = sc;
    g.tpl = applyRules(B.b, g, an.codes, sc);
    g.ruled = g.tpl !== B.b;
    if (F.b === K.b && K.b === B.b) {
      // both agree: as sure as the surer of the two
      g.tplScore = Math.max(F.s, K.s); g.tplMargin = Math.max(F.m, K.m);
    } else {
      g.tplScore = B.s; g.tplMargin = B.m;
    }
    delete g._top; delete g._ex;
    if (prev !== g.tpl) changed++;
  }
  an.byKey = true;
  return changed;
}

export function applyRules(ci, d, codes, scores = null) {
  let code = codes[ci];
  const i1 = codes.indexOf('1'), i4 = codes.indexOf('4'), i8 = codes.indexOf('8'), iB = codes.indexOf('B');
  // A key with both 1 and I: the 1 has a flag at the top, so it is clearly
  // wider than the bare bar of an I (in faint print the flag reads weakly
  // and the font match alone tips over to I).
  const iI = codes.indexOf('I');
  if ((code === '1' || code === 'I') && i1 >= 0 && iI >= 0) {
    if (d.aspect < 0.27) return iI;
    ci = i1; code = '1';
  }
  // This font's 1 has a flag that looks a bit like a 4; a real 4 is wider
  // and has a full-width crossbar.
  if ((code === '1' || code === '4') && i1 >= 0 && i4 >= 0) return d.aspect > 0.55 && d.span > 0.75 ? i4 : i1;
  // 8 pinches in on its left side; B has a straight stem.
  // (Only when the shapes alone don't settle it: a clear 8 can measure a
  // small waist in a heavy print.)
  if ((code === '8' || code === 'B') && i8 >= 0 && iB >= 0) {
    if (scores && Math.abs(scores[i8] - scores[iB]) >= 0.1) return scores[i8] > scores[iB] ? i8 : iB;
    return d.waist > 0.23 ? i8 : iB;
  }
  return ci;
}

// ------------------------------------------------------------------ status

/**
 * Work out each shape's code and which shapes still need color.
 * paint: RGBA of the paint layer; palette: [{code, color}].
 * Returns { regionCode: Int16Array(per region, -1 unknown), filled: Uint8Array,
 *           remaining: Map(code -> [region ids]), done: Set(code) }.
 */
export function codeStatus(an, paint, palette, hand = null) {
  // hand: pixels colored with the free brush. They count as colored, but
  // say nothing about a shape's number (a stroke runs over any shape), so
  // the reading never learns from them.
  const { regions, W } = an;
  const nR = regions.length;
  const filled = new Uint8Array(nR);
  const paintedCode = new Int16Array(nR).fill(-1);
  const hexOf = (p) => '#' + [paint[p], paint[p + 1], paint[p + 2]].map((v) => v.toString(16).padStart(2, '0')).join('');
  const colorIndex = new Map(palette.map((s, i) => [s.color.toLowerCase(), i]));

  // Is each shape painted, and with which swatch? (sample a grid of pixels)
  for (let r = 1; r < nR; r++) {
    const R = regions[r];
    if (!R) continue;
    const stepX = Math.max(1, Math.floor((R.x1 - R.x0 + 1) / 8)), stepY = Math.max(1, Math.floor((R.y1 - R.y0 + 1) / 8));
    let inside = 0, painted = 0;
    const votes = new Map();
    for (let y = R.y0; y <= R.y1; y += stepY) for (let x = R.x0; x <= R.x1; x += stepX) {
      const i = y * W + x;
      if (an.region[i] !== r) continue;
      inside++;
      const p = i * 4;
      if (paint[p + 3] > 0) {
        painted++;
        const ci = hand && hand[i] ? undefined : colorIndex.get(hexOf(p));
        if (ci !== undefined) votes.set(ci, (votes.get(ci) || 0) + 1);
      }
    }
    if (!inside) {
      // tiny shape: check its seed pixel
      const p = R.seed * 4;
      inside = 1;
      if (paint[p + 3] > 0) { painted = 1; const ci = hand && hand[R.seed] ? undefined : colorIndex.get(hexOf(p)); if (ci !== undefined) votes.set(ci, 1); }
    }
    filled[r] = painted / inside >= 0.5 ? 1 : 0;
    let best = -1, bc = 0;
    for (const [ci, c] of votes) if (c > bc) { bc = c; best = ci; }
    if (filled[r] && best >= 0) paintedCode[r] = best;
  }

  // Confirmed examples: marks inside shapes painted with a swatch color.
  const examples = [];
  const byCode = new Map();
  for (let r = 1; r < nR; r++) {
    if (paintedCode[r] < 0 || !regions[r]) continue;
    for (const g of regions[r].glyphs) {
      if (!g.vec) continue;
      if (!byCode.has(paintedCode[r])) byCode.set(paintedCode[r], []);
      byCode.get(paintedCode[r]).push({ vec: g.vec, code: paintedCode[r] });
    }
  }
  // A few dozen examples of each code are plenty, and keep this quick on a
  // big page (every mark is compared with every example after each fill).
  const PER_CODE = 24;
  const picked = new Map();
  for (const [code, list] of byCode) {
    const keep = list.length <= PER_CODE ? list : Array.from({ length: PER_CODE }, (_, k) => list[Math.floor((k * list.length) / PER_CODE)]);
    picked.set(code, keep);
    examples.push(...keep);
  }

  // A mark's code, and whether it was read with confidence (a clear match to a
  // colored example, or a clear template read).
  const glyphCode = (g) => {
    const plain = { c: g.tpl ?? -1, sure: sureRead(g) };
    if (!examples.length) return plain;
    // only the examples of the codes this mark could be (its few best
    // template matches): far fewer comparisons on a page with many colors
    let pool = examples, memo = null;
    if (g.scores) {
      const top = g._top || (g._top = g.scores.map((v, i) => [v, i]).sort((x, y) => y[0] - x[0]).slice(0, 5).map((x) => x[1]));
      pool = [];
      for (const c of top) { const l = picked.get(c); if (l) pool.push(...l); }
      if (!pool.length) return plain;
      // same examples as last time (no shape of these codes colored since): same answer
      memo = top.map((c) => byCode.get(c)?.length || 0).join(',');
      if (g._ex && g._ex.key === memo) return g._ex.res;
    }
    let best = -1, bestS = -1, other = -1;
    for (const e of pool) {
      const s = dot(e.vec, g.vec);
      if (s > bestS) {
        if (best >= 0 && e.code !== best) other = Math.max(other, bestS);
        bestS = s; best = e.code;
      } else if (e.code !== best && s > other) other = s;
    }
    let res = plain;
    if (bestS >= 0.82 && bestS - other >= 0.02) {
      // A clear read from the book's own key that disagrees with the colored
      // examples (5 and 8 look alike in some fonts): trust neither, so the
      // shape keeps its printed number and is never shown as another color.
      if (sureRead(g) && g.tpl !== best) res = { c: best, sure: false };
      else res = { c: best, sure: bestS - other >= 0.06 || (sureRead(g) && g.tpl === best) };
    }
    if (memo) g._ex = { key: memo, res };
    return res;
  };

  const regionCode = new Int16Array(nR).fill(-1);
  // sure[r] = 1 when every number in the shape was read with confidence and
  // they agree; a shape whose number might be misread is never shown as
  // belonging to another color.
  const sure = new Uint8Array(nR);
  for (let r = 1; r < nR; r++) {
    if (paintedCode[r] >= 0) { regionCode[r] = paintedCode[r]; sure[r] = 1; continue; }
    if (!regions[r]) continue;
    const gs = regions[r].glyphs;
    if (!gs.length) continue;
    const votes = new Map();
    let allSure = true;
    for (const g of gs) {
      const { c, sure: ok } = glyphCode(g);
      if (!ok) allSure = false;
      if (c >= 0) votes.set(c, (votes.get(c) || 0) + 1);
    }
    let best = -1, bc = 0;
    for (const [c, n] of votes) if (n > bc) { bc = n; best = c; }
    regionCode[r] = best;
    if (best >= 0 && allSure && votes.size === 1) sure[r] = 1;
  }

  const remaining = new Map(palette.map((s) => [s.code, []]));
  const anyFilled = new Set();
  for (let r = 1; r < nR; r++) {
    const c = regionCode[r];
    if (c < 0 || c >= palette.length) continue;
    if (filled[r]) anyFilled.add(palette[c].code);
    else remaining.get(palette[c].code).push(r);
  }
  const done = new Set();
  for (const [code, list] of remaining) if (!list.length && anyFilled.has(code)) done.add(code);
  // how many colored marks of each code the reading has learned from
  const learned = new Map([...byCode].map(([c, l]) => [c, l.length]));
  return { regionCode, filled, remaining, done, sure, examples: examples.length, learned };
}

/** Region ids that touch region r across a line (within `reach` px). */
export function neighbours(an, barrier, r, reach) {
  const { region, W, H } = an;
  const R = an.regions[r];
  const out = new Set();
  const look = (i, step, maxSteps, x0, y0, dx, dy) => {
    let x = x0, y = y0;
    for (let s = 1; s <= maxSteps; s++) {
      x += dx; y += dy;
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const j = y * W + x;
      if (barrier[j]) continue;
      const id = region[j];
      if (id && id !== r) out.add(id);
      return;
    }
  };
  for (let y = R.y0; y <= R.y1; y++) {
    for (let x = R.x0; x <= R.x1; x++) {
      const i = y * W + x;
      if (region[i] !== r) continue;
      // only edge pixels
      if (x > 0 && x < W - 1 && y > 0 && y < H - 1 &&
          region[i - 1] === r && region[i + 1] === r && region[i - W] === r && region[i + W] === r) continue;
      look(i, 1, reach, x, y, 1, 0);
      look(i, 1, reach, x, y, -1, 0);
      look(i, 1, reach, x, y, 0, 1);
      look(i, 1, reach, x, y, 0, -1);
    }
  }
  return out;
}

// ------------------------------------------------------------------ retyping

/**
 * Printed numbers read with confidence, to retype in a clean font:
 * a clear best match that no look-alike rule had to correct, every number in
 * the same shape agreeing, a usual size, and a code in the page's key.
 * Returns [{ x, y, w, h, code }].
 */
/** Is a printed number read with confidence (clear best match, no rule needed)? */
function sureRead(g) {
  return g.tpl != null && !g.ruled && g.tplScore >= 0.8 && g.tplMargin >= 0.06;
}

export function confidentGlyphs(an, palette) {
  const inKey = new Set(palette.map((s) => s.code));
  const hs = an.glyphs.map((g) => g.h).sort((a, b) => a - b);
  const medH = hs.length ? hs[hs.length >> 1] : 0;
  const read = pageReads(an);
  an.pageRead = read;
  const out = [], rest = [];
  for (const g of an.glyphs) {
    const code = an.codes[g.tpl];
    const reg = an.regions[g.region];
    // settled by the book's answer picture (see answercodes.js): sure
    const ok = (g.byAnswer || sureRead(g) || read.sure.has(g)) && (g.synthetic || (g.h >= medH * 0.6 && g.h <= medH * 1.6)) &&
      inKey.has(code) && reg && !reg.glyphs.some((o) => o.tpl !== g.tpl);
    (ok ? out : rest).push({ x: g.x, y: g.y, w: g.w, h: g.h, code, region: g.region, hi: g.hi || null, synthetic: !!g.synthetic });
  }
  // Numbers in a cluster usually share a code (a grid of B's, a field of
  // 4s). An unsure number whose two best readings include the code most of
  // its surely-read neighbours have takes that code and is retyped too, so
  // it doesn't stand out as a blurry print among clean ones.
  const sureG = out.map((o) => ({ cx: o.x + o.w / 2, cy: o.y + o.h / 2, code: o.code }));
  const radius = Math.max(20, medH * 6);
  const left = [];
  for (const r of rest) {
    const g = an.glyphs.find((q) => q.x === r.x && q.y === r.y && q.w === r.w && q.h === r.h);
    if (!g?.scores || r.h < medH * 0.6 || r.h > medH * 1.6) { left.push(r); continue; }
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const votes = new Map();
    let n = 0;
    for (const o of sureG) {
      if (Math.abs(o.cx - cx) > radius || Math.abs(o.cy - cy) > radius) continue;
      votes.set(o.code, (votes.get(o.code) || 0) + 1);
      n++;
    }
    let top = null, tv = 0;
    for (const [c, v] of votes) if (v > tv) { tv = v; top = c; }
    const order = g.scores.map((sc, k) => [sc, k]).sort((x, y) => y[0] - x[0]);
    const two = order.slice(0, 2).map(([, k]) => an.codes[k]);
    const reg = an.regions[g.region];
    const ok = top && tv >= 3 && tv >= n * 0.7 && inKey.has(top) && two.includes(top) &&
      g.scores[an.codes.indexOf(top)] >= 0.45 && reg && !reg.glyphs.some((o) => o !== g && an.codes[o.tpl] !== top);
    if (ok) out.push({ ...r, code: top }); else left.push(r);
  }
  // The numbers that stay as printed (not read for sure)
  out.rest = left;
  return out;
}

/**
 * The numbers on one page are all printed in the same font at the same
 * size, so every code looks alike wherever it appears, even where the print
 * is too heavy or too faint to look like a clean font. Learn each code's
 * shape from the page itself (the average of the marks read as that code)
 * and count a reading as sure when the mark looks clearly more like that
 * page shape than like any other, and the page shape itself reads as that
 * code. Returns { sure: Set(glyph), stats }.
 */
export function pageReads(an) {
  const nC = an.codes.length;
  const gs = an.glyphs.filter((g) => g.vec && g.tpl != null);
  const sure = new Set();
  if (gs.length < 12) return { sure, stats: null };
  const D = gs[0].vec.length;
  const templates = templatesFor(an.codes);
  const unit = (v) => {
    let n = 0;
    for (let i = 0; i < v.length; i++) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    const o = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) o[i] = v[i] / n;
    return o;
  };
  // Group the marks by their font reading; each group's average is the
  // page's own shape for that code.
  const label = gs.map((g) => g.tpl);
  const sum = Array.from({ length: nC }, () => new Float64Array(D));
  const count = new Int32Array(nC);
  const desc = Array.from({ length: nC }, () => ({ aspect: 0, waist: 0, span: 0 }));
  gs.forEach((g, k) => {
    const c = label[k], s = sum[c];
    for (let i = 0; i < D; i++) s[i] += g.vec[i];
    count[c]++;
    desc[c].aspect += g.aspect; desc[c].waist += g.waist; desc[c].span += g.span;
  });
  // Does each code's page shape read as that code? (the average is far
  // cleaner than any one mark, so it reads well even on a rough page)
  const valid = new Uint8Array(nC);
  for (let c = 0; c < nC; c++) {
    if (count[c] < 3) continue;
    const p = unit(sum[c]);
    const sc = templates.map((vs) => vs.reduce((m, v) => Math.max(m, dot(v, p)), -1));
    let best = 0;
    for (let k = 1; k < nC; k++) if (sc[k] > sc[best]) best = k;
    const d = { aspect: desc[c].aspect / count[c], waist: desc[c].waist / count[c], span: desc[c].span / count[c] };
    if (applyRules(best, d, an.codes) === c) valid[c] = 1;
  }
  // Each mark against every page shape (its own taken out of its group's
  // average, so a mark never matches itself).
  const cache = gs.map((g, k) => {
    let best = -2, bestC = -1, second = -2;
    for (let c = 0; c < nC; c++) {
      if (!valid[c]) continue;
      const own = c === label[k];
      if (count[c] - (own ? 1 : 0) < 2) continue;
      const s = sum[c];
      let dd = 0, nn = 0;
      for (let i = 0; i < D; i++) {
        const v = own ? s[i] - g.vec[i] : s[i];
        dd += v * g.vec[i];
        nn += v * v;
      }
      const sim = dd / (Math.sqrt(nn) || 1);
      if (sim > best) { second = best; best = sim; bestC = c; } else if (sim > second) second = sim;
    }
    return { best, bestC, second };
  });
  const sims = [];
  gs.forEach((g, k) => {
    const r = cache[k];
    g.pageMatch = { sim: r.best, code: r.bestC, margin: r.best - r.second };
    if (r.bestC === g.tpl) sims.push(r.best);
  });
  // Page-relative bar: well inside how alike this page's marks of one code
  // usually are.
  sims.sort((a, b) => a - b);
  const typical = sims.length ? sims[sims.length >> 1] : 1;
  const simBar = Math.max(0.6, typical - 0.12);
  // A code in the key that (almost) never turned up has no page shape to
  // compare with: its marks may all have been misread as a look-alike. So a
  // mark that also reads a lot like such a code isn't sure.
  const partner = (c) => {
    const pairs = [['1', '4'], ['8', 'B'], ['1', 'I']];
    for (const [a, b] of pairs) {
      if (an.codes[c] === a) return an.codes.indexOf(b);
      if (an.codes[c] === b) return an.codes.indexOf(a);
    }
    return -1;
  };
  const looksAbsent = (g) => {
    const top = Math.max(...g.scores);
    for (let c = 0; c < nC; c++) {
      if (c === g.tpl || count[c] >= 3) continue;
      if (g.scores[c] >= top - 0.12 || c === partner(g.tpl)) return true;
    }
    return false;
  };
  // Same font, same size: each code's marks are all about as wide and tall.
  const medOf = (c, f) => {
    const v = gs.filter((g, k) => label[k] === c).map(f).sort((a, b) => a - b);
    return v[v.length >> 1];
  };
  const sizeW = [], sizeH = [];
  for (let c = 0; c < nC; c++) if (count[c]) { sizeW[c] = medOf(c, (g) => g.w); sizeH[c] = medOf(c, (g) => g.h); }
  gs.forEach((g, k) => {
    const r = cache[k];
    if (!valid[g.tpl] || r.bestC !== g.tpl) return;
    const mw = sizeW[g.tpl], mh = sizeH[g.tpl];
    if (Math.abs(g.w - mw) > Math.max(2, mw * 0.25) || Math.abs(g.h - mh) > Math.max(2, mh * 0.2)) return;
    if (g.scores && looksAbsent(g)) return;
    if (r.best < simBar) return;
    // a narrower lead is enough when the font reading agrees well too
    const lead = r.best - r.second;
    if (lead < 0.1 && !(lead >= 0.05 && g.tplScore >= 0.7 && r.best >= typical - 0.06)) return;
    sure.add(g);
  });
  return { sure, stats: { typical, simBar, valid: [...valid], count: [...count] } };
}
