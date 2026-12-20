// Read each shape's code from the book's answer picture (see answers.js):
// line the answer up with the page, learn the answer's printed colors from
// its own key strip, take each shape's color from its middle and pick the
// key color it clearly is. Used to settle numbers the reader wasn't sure of
// (8 or B), correct misreads, and give a number to shapes that had none.

import { findKeySwatches } from './key.js';
import { pageReads } from './codes.js';

// sRGB -> CIE Lab (D65), for color distances that match what eyes see
function lab(r, g, b) {
  const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const R = f(r), G = f(g), B = f(b);
  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const t = (v) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);
  return [116 * t(Y) - 16, 500 * (t(X) - t(Y)), 200 * (t(Y) - t(Z))];
}
const dE = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/**
 * The picture inside an answer tile. A tile is the picture (full width, from
 * the top) and, under a white gap, its key strip: the picture ends at the
 * last row above that gap.
 */
function pictureRect(img) {
  const { width: W, height: H, data } = img;
  // the picture ends at the first near-white run of rows in the tile's
  // bottom part (the gap above the key strip)
  for (let y = Math.floor(H * 0.85); y < H - 2; y++) {
    let white = true;
    for (let k = 0; k < 2 && white; k++) {
      let sum = 0;
      const r = (y + k) * W * 4;
      for (let x = 0; x < W; x++) sum += data[r + x * 4] + data[r + x * 4 + 1] + data[r + x * 4 + 2];
      if (sum / (3 * W) < 240) white = false;
    }
    if (white) return trimWhite(img, y);
  }
  return trimWhite(img, H);
}

/** The picture's top, left and right edges: where rows / columns stop being near white. */
function trimWhite(img, bottom) {
  const { width: W, data } = img;
  // paper is near white and grey-free; light parts of a picture are not
  const ink = (o) => Math.min(data[o], data[o + 1], data[o + 2]) < 244 || Math.max(data[o], data[o + 1], data[o + 2]) - Math.min(data[o], data[o + 1], data[o + 2]) > 14;
  const rowPic = (y) => { let n = 0; for (let x = 0; x < W; x += 2) if (ink((y * W + x) * 4)) n++; return n > W / 2 * 0.5; };
  const colPic = (x, y0, y1) => { let n = 0, t = 0; for (let y = y0; y < y1; y += 3) { t++; if (ink((y * W + x) * 4)) n++; } return n > t * 0.5; };
  // a run of 16 non-white rows (columns) starts the picture; a thin frame
  // line around the tile doesn't
  const run = 16;
  const darkRows = (y) => { for (let k = 0; k < run; k++) if (!rowPic(y + k)) return false; return true; };
  const darkCols = (x, dir) => { for (let k = 0; k < run; k++) if (!colPic(x + dir * k, top, bottom)) return false; return true; };
  let top = 0;
  while (top < bottom * 0.3 && !darkRows(top)) top++;
  let left = 0, right = W - 1;
  while (left < W * 0.3 && !darkCols(left, 1)) left++;
  while (right > W * 0.7 && !darkCols(right, -1)) right--;
  return { x: left, y: top, w: right - left + 1, h: bottom - top };
}

/**
 * tile: canvas of the answer picture (with its key strip).
 * page: { W, H, label (shape per pixel), regions, lineMask (1 = printed line) }
 * palette: [{ code, color }] in key order.
 * Returns { code: Int16Array per shape (-1 = unknown), how many read, fit }
 * or null when the answer can't be lined up.
 */
export function fitAnswer(tile, page) {
  const TW = tile.width, TH = tile.height;
  const img = tile.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, TW, TH);
  const pic = pictureRect(img);
  if (!pic) return { fail: 'no picture found in the answer' };
  const { W, H, label, regions, lineMask } = page;
  // the shapes of the page and the picture should be about the same
  if (Math.abs(pic.w / pic.h - W / H) > 0.06) return { fail: 'shape differs', pic, a: pic.w / pic.h, b: W / H };

  // Fine-tune the fit: the answer changes color across the page's lines, so
  // try small shifts and scales and keep the one where the answer's color
  // edges sit best on the lines.
  // the answer's print is a texture of ink dots: smooth it so a flat color
  // reads as one color (a 7x7 box, rows then columns)
  const td = new Uint8ClampedArray(img.data.length);
  {
    const src = img.data, tmp = new Float32Array(img.data.length), r = 3, n = 2 * r + 1;
    for (let y = 0; y < TH; y++) for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let x = -r - 1; x < TW + r; x++) {
        const xa = Math.min(TW - 1, Math.max(0, x + r)), xb = Math.min(TW - 1, Math.max(0, x - r - 1));
        if (x === -r - 1) { acc = 0; for (let k = -r; k <= r; k++) acc += src[(y * TW + Math.min(TW - 1, Math.max(0, k))) * 4 + c]; continue; }
        acc += src[(y * TW + xa) * 4 + c] - src[(y * TW + xb) * 4 + c];
        if (x >= 0 && x < TW) tmp[(y * TW + x) * 4 + c] = acc / n;
      }
    }
    for (let x = 0; x < TW; x++) for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) acc += tmp[(Math.min(TH - 1, Math.max(0, k)) * TW + x) * 4 + c];
      for (let y = 0; y < TH; y++) {
        td[(y * TW + x) * 4 + c] = acc / n;
        const ya = Math.min(TH - 1, y + r + 1), yb = Math.max(0, y - r);
        acc += tmp[(ya * TW + x) * 4 + c] - tmp[(yb * TW + x) * 4 + c];
      }
    }
    for (let i = 3; i < td.length; i += 4) td[i] = 255;
  }
  const grad = new Float32Array(TW * TH);
  for (let y = 1; y < TH - 1; y++) for (let x = 1; x < TW - 1; x++) {
    const o = (y * TW + x) * 4;
    let g = 0;
    for (let c = 0; c < 3; c++) g += Math.abs(td[o + 4 + c] - td[o - 4 + c]) + Math.abs(td[o + TW * 4 + c] - td[o - TW * 4 + c]);
    grad[y * TW + x] = g;
  }
  const ptsAll = [];
  const step = Math.max(1, Math.floor(Math.sqrt((W * H) / 60000)));
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) if (lineMask[y * W + x]) ptsAll.push(x, y);
  // points in the middle of shapes (4+ pixels from any line): with the right
  // fit they land on flat color in the answer
  const inAll = [];
  for (let y = 4; y < H - 4; y += step * 2) for (let x = 4; x < W - 4; x += step * 2) {
    let ok = !lineMask[y * W + x];
    for (let k = 1; k <= 4 && ok; k++) if (lineMask[y * W + x - k] || lineMask[y * W + x + k] || lineMask[(y - k) * W + x] || lineMask[(y + k) * W + x]) ok = false;
    if (ok) inAll.push(x, y);
  }
  const subOf = (all, n) => {
    const out = [], k = Math.max(1, Math.floor(all.length / 2 / n));
    for (let i = 0; i < all.length; i += 2 * k) out.push(all[i], all[i + 1]);
    return out;
  };
  const sub = (n) => {
    const out = [], k = Math.max(1, Math.floor(ptsAll.length / 2 / n));
    for (let i = 0; i < ptsAll.length; i += 2 * k) out.push(ptsAll[i], ptsAll[i + 1]);
    return out;
  };
  const score = (pts, ox, oy, sx, sy) => {
    let s = 0, n = 0;
    for (let k = 0; k < pts.length; k += 2) {
      const tx = (ox + pts[k] * sx) | 0, ty = (oy + pts[k + 1] * sy) | 0;
      if (tx < 1 || ty < 1 || tx >= TW - 1 || ty >= TH - 1) continue;
      s += grad[ty * TW + tx]; n++;
    }
    return n > pts.length / 4 ? s / n : 0;
  };
  // Find the fit: lined up right, the middle of every shape is one color in
  // the answer. Sample a few points in the middle of a few hundred shapes
  // spread over the page, and keep the position and size where the most
  // shapes come out one color: coarse over a wide range, then fine.
  const probe = [];
  {
    const cand = [];
    for (let r = 1; r < regions.length; r++) {
      const Rg = regions[r];
      if (Rg && Rg.area > 400) cand.push(r);
    }
    const every = Math.max(1, Math.floor(cand.length / 450));
    for (let c = 0; c < cand.length; c += every) {
      const r = cand[c], Rg = regions[r], pts = [];
      const st = Math.max(1, Math.floor(Math.sqrt(Rg.area / 60)));
      for (let y = Rg.y0; y <= Rg.y1 && pts.length < 16; y += st) for (let x = Rg.x0; x <= Rg.x1 && pts.length < 16; x += st) {
        const i = y * W + x;
        if (label[i] !== r) continue;
        let ok = true;
        for (let k = 1; k <= 4 && ok; k++) if (lineMask[i - k] || lineMask[i + k] || lineMask[i - k * W] || lineMask[i + k * W]) ok = false;
        if (ok) pts.push(x, y);
      }
      if (pts.length >= 6) {
        const n = pts.length / 2, take = Math.min(6, n), out = [];
        for (let j = 0; j < take; j++) { const k = Math.floor((j * n) / take) * 2; out.push(pts[k], pts[k + 1]); }
        probe.push(out);
      }
    }
  }
  const oneColor = (ox, oy, sx, sy) => {
    let good = 0;
    for (const pts of probe) {
      let r0 = -1, g0 = 0, b0 = 0, ok = true;
      for (let k = 0; k < pts.length && ok; k += 2) {
        const tx = (ox + pts[k] * sx) | 0, ty = (oy + pts[k + 1] * sy) | 0;
        if (tx < 0 || ty < 0 || tx >= TW || ty >= TH) { ok = false; break; }
        const o = (ty * TW + tx) * 4;
        if (r0 < 0) { r0 = td[o]; g0 = td[o + 1]; b0 = td[o + 2]; continue; }
        if (Math.abs(td[o] - r0) + Math.abs(td[o + 1] - g0) + Math.abs(td[o + 2] - b0) > 60) ok = false;
      }
      if (ok) good++;
    }
    return good / (probe.length || 1);
  };
  if (probe.length < 30) return { fail: 'too few shapes to line up' };
  const s0 = pic.w / W, a0 = (pic.h / H) / s0;
  let fit = null;
  const pcx = pic.x + pic.w / 2, pcy = pic.y + pic.h / 2;
  const spanX = Math.round(TW * 0.08), spanY = Math.round(TH * 0.06);
  for (let ds = 0.93; ds <= 1.0701; ds += 0.01) for (const da of [0.985, 1, 1.015]) {
    const sx = s0 * ds, sy = s0 * a0 * ds * da;
    for (let dy = -spanY; dy <= spanY; dy += 8) for (let dx = -spanX; dx <= spanX; dx += 8) {
      const ox = pcx + dx - (W * sx) / 2, oy = pcy + dy - (H * sy) / 2;
      const v = oneColor(ox, oy, sx, sy);
      if (!fit || v > fit.v) fit = { v, ox, oy, sx, sy };
    }
  }
  let best = fit;
  for (const ds of [0.994, 0.997, 1, 1.003, 1.006]) for (const da of [0.995, 1, 1.005]) {
    const sx = fit.sx * ds, sy = fit.sy * ds * da;
    const ccx = fit.ox + (W * fit.sx) / 2, ccy = fit.oy + (H * fit.sy) / 2;
    for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) {
      const ox = ccx + dx - (W * sx) / 2, oy = ccy + dy - (H * sy) / 2;
      const v = oneColor(ox, oy, sx, sy);
      if (v > best.v) best = { v, ox, oy, sx, sy };
    }
  }
  fit = best;
  return { fit, img, td, TW, TH, pic };
}

export function readAnswer(tile, page, palette) {
  const F = fitAnswer(tile, page);
  if (F.fail) return F;
  const { fit, img, td, TW, TH } = F;
  const { W, H, label, regions, lineMask } = page;

  // The answer's own printed key colors (same order as the page's key);
  // otherwise the page key's colors.
  let keyLab = palette.map((s) => lab(...hexRgb(s.color)));
  let keyFrom = 'page';
  try {
    const sw = findKeySwatches(img);
    // the answer's key, in the same order (it may show more colors than were
    // read from the page's key: the first ones line up)
    if (sw.length >= palette.length) {
      const ans = sw.slice(0, palette.length).map((b) => lab(...b.color));
      const mean = ans.reduce((t, c, i) => t + dE(c, keyLab[i]), 0) / ans.length;
      if (mean < 15) { keyLab = ans; keyFrom = 'answer'; }
    }
    else keyFrom = 'page (answer key had ' + sw.length + ')';
  } catch { /* keep the page key's colors */ }
  const diag = { keyFrom, d1: [], gap: [], tooMixed: 0, few: 0 };

  // Each shape's color from its middle: pixels at least 2 page pixels (and
  // 1.5 answer pixels) away from any line.
  const far = new Uint8Array(W * H);
  const d = Math.max(4, Math.ceil(3 / Math.min(fit.sx, fit.sy))); // well in from the lines: a slightly-off fit never reads a neighbour
  for (let y = d; y < H - d; y++) for (let x = d; x < W - d; x++) {
    let ok = !lineMask[y * W + x];
    for (let k = 1; k <= d && ok; k++) if (lineMask[y * W + x - k] || lineMask[y * W + x + k] || lineMask[(y - k) * W + x] || lineMask[(y + k) * W + x]) ok = false;
    far[y * W + x] = ok ? 1 : 0;
  }
  const code = new Int16Array(regions.length).fill(-1);
  const shapeLab = new Float32Array(regions.length * 3).fill(NaN);
  let read = 0;
  for (let r = 1; r < regions.length; r++) {
    const Rg = regions[r];
    if (!Rg) continue;
    const st = Math.max(1, Math.floor(Math.sqrt(Rg.area / 150)));
    const cs = [[], [], []];
    for (let y = Rg.y0; y <= Rg.y1; y += st) for (let x = Rg.x0; x <= Rg.x1; x += st) {
      const i = y * W + x;
      if (label[i] !== r || !far[i]) continue;
      const tx = Math.round(fit.ox + x * fit.sx), ty = Math.round(fit.oy + y * fit.sy);
      if (tx < 0 || ty < 0 || tx >= TW || ty >= TH) continue;
      const o = (ty * TW + tx) * 4;
      cs[0].push(td[o]); cs[1].push(td[o + 1]); cs[2].push(td[o + 2]);
    }
    if (cs[0].length < 4) { diag.few++; continue; }
    const med = cs.map((a) => { a.sort((u, v) => u - v); return a[a.length >> 1]; });
    // the shape must be one color in the answer, not a mix across a seam
    const L = lab(...med);
    let off = 0, n = 0;
    for (let k = 0; k < cs[0].length; k += Math.max(1, Math.floor(cs[0].length / 30))) {
      n++;
      if (dE(lab(cs[0][k], cs[1][k], cs[2][k]), L) > 25) off++;
    }
    diag.tested = (diag.tested || 0) + 1;
    if (off > n * 0.25) { diag.tooMixed++; continue; }
    shapeLab[r * 3] = L[0]; shapeLab[r * 3 + 1] = L[1]; shapeLab[r * 3 + 2] = L[2];
    let b1 = -1, d1 = Infinity, d2 = Infinity;
    for (let k = 0; k < keyLab.length; k++) {
      const e = dE(L, keyLab[k]);
      if (e < d1) { d2 = d1; d1 = e; b1 = k; } else if (e < d2) d2 = e;
    }
    diag.d1.push(Math.round(d1)); diag.gap.push(Math.round(d2 - d1));
    // a code from the color alone only when it clearly stands out
    if (d1 < 15 && d2 - d1 > 8) {
      let near = false;
      for (let k = 0; k < keyLab.length && !near; k++) if (k !== b1 && dE(keyLab[k], keyLab[b1]) < 20) near = true;
      if (!near) { code[r] = b1; read++; }
    }
  }
  // Lined up right, nearly every shape is one color in the answer; lined up
  // wrong, many straddle two colors. Then the answer isn't used.
  if (diag.tested && diag.tooMixed / diag.tested > 0.08) return { fail: 'answer does not line up', mixed: diag.tooMixed / diag.tested, fit };
  /**
   * Of the codes a printed number might be (`cands`, indexes into the key),
   * the one the shape's answer color clearly matches, or -1.
   */
  const pick = (r, cands, minGap = 6, maxD = 20) => {
    // cands: the codes the printed number might be, best reading first
    if (!(r > 0) || Number.isNaN(shapeLab[r * 3])) return -1;
    const L = [shapeLab[r * 3], shapeLab[r * 3 + 1], shapeLab[r * 3 + 2]];
    const ks = cands.filter((k) => k >= 0 && k < keyLab.length);
    if (!ks.length) return -1;
    const d = new Map(ks.map((k) => [k, dE(L, keyLab[k])]));
    let b = ks[0];
    for (const k of ks) if (d.get(k) < d.get(b)) b = k;
    if (!(d.get(b) < maxD)) return -1;
    // the color settles which group of look-alike colors it is (two browns
    // can't be told apart by color); the reading picks within the group
    const group = ks.filter((k) => dE(keyLab[k], keyLab[b]) < 20);
    const others = ks.filter((k) => !group.includes(k));
    if (others.some((k) => d.get(k) - d.get(b) < minGap)) return -1;
    return group[0]; // ks is in reading order
  };
  const dist = (r, k) => (Number.isNaN(shapeLab[r * 3]) ? NaN : dE([shapeLab[r * 3], shapeLab[r * 3 + 1], shapeLab[r * 3 + 2]], keyLab[k]));
  return { code, read, fit, diag, pick, dist, keyLab };
}

/**
 * Settle a page's numbers with its answer (res from readAnswer):
 *  - each printed number takes the code, among its best few readings, that
 *    its shape's answer color clearly matches;
 *  - a shape big enough for a number that has none gets one, typed in where
 *    there's most room, when its answer color clearly picks a code.
 * an: the page's analysis (changed in place). barrier: 1 = line or print.
 * Returns { settled, changed, added }.
 */
export function settleWithAnswer(an, res, part, barrier, W, H) {
  let settled = 0, changed = 0, added = 0;
  // numbers the page's own shapes read for sure (see codes.js)
  let pageSure = new Set();
  try { pageSure = pageReads(an).sure; } catch { /* none */ }
  const changes = {}; // 'from>to' -> count (for checking)
  for (const g of an.glyphs) {
    if (!g.scores || !g.region) continue;
    // its current reading first (look-alike rules already applied), then
    // its next best readings
    const order = g.scores.map((s, k) => [s, k]).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
    const cands = [g.tpl, ...order.filter((k) => k !== g.tpl)].filter((k) => k != null).slice(0, 3);
    // a number read clearly is only overruled by an overwhelming color
    // a number printed up against a line may sit in the wrong shape: then
    // its shape's answer color says little about it
    let own = 0, ring = 0;
    {
      const m = Math.max(2, Math.round(g.h * 0.35));
      const x0 = Math.max(0, g.x - m), y0 = Math.max(0, g.y - m), x1 = Math.min(W - 1, g.x + g.w + m), y1 = Math.min(H - 1, g.y + g.h + m);
      for (let x = x0; x <= x1; x += 2) for (const y of [y0, y1]) { ring++; if (part.label[y * W + x] === g.region) own++; }
      for (let y = y0; y <= y1; y += 2) for (const x of [x0, x1]) { ring++; if (part.label[y * W + x] === g.region) own++; }
    }
    const edgy = ring && own / ring < 0.7;
    const clear = (g.tplScore >= 0.8 && g.tplMargin >= 0.1 && !g.ruled) || pageSure.has(g) || edgy;
    let k = res.pick(g.region, cands);
    if (k >= 0 && k !== g.tpl && clear) k = res.pick(g.region, cands, 14, 10) === k ? k : g.tpl;
    if (k < 0) continue;
    settled++;
    if (k !== g.tpl) { const key = `${an.codes[g.tpl] ?? '?'}>${an.codes[k]}`; changes[key] = (changes[key] || 0) + 1; (an.answerChanged ||= []).push({ x: g.x, y: g.y, w: g.w, h: g.h, key, dFrom: Math.round(res.dist(g.region, g.tpl)), dTo: Math.round(res.dist(g.region, k)), score: +(g.tplScore || 0).toFixed(2), margin: +(g.tplMargin || 0).toFixed(2) }); g.tpl = k; changed++; }
    g.byAnswer = true;
  }
  // shapes with no number
  const hs = an.glyphs.map((g) => g.h).sort((a, b) => a - b);
  const medH = hs.length ? hs[hs.length >> 1] : 0;
  if (!medH) return { settled, changed, added, changes };
  // distance to the nearest line or print (city block), for where a number fits
  const dist = new Uint16Array(W * H);
  for (let i = 0; i < W * H; i++) dist[i] = barrier[i] ? 0 : 65535;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (!dist[i]) continue;
    let d = dist[i];
    if (x > 0 && dist[i - 1] + 1 < d) d = dist[i - 1] + 1;
    if (y > 0 && dist[i - W] + 1 < d) d = dist[i - W] + 1;
    dist[i] = d;
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x; if (!dist[i]) continue;
    let d = dist[i];
    if (x < W - 1 && dist[i + 1] + 1 < d) d = dist[i + 1] + 1;
    if (y < H - 1 && dist[i + W] + 1 < d) d = dist[i + W] + 1;
    dist[i] = d;
  }
  const L = part.label;
  for (let r = 1; r < an.regions.length; r++) {
    const R = an.regions[r];
    if (!R || R.glyphs.length || res.code[r] < 0) continue;
    const pr = part.regions[r];
    if (!pr || (pr.openArea ?? pr.area) < medH * medH * 3) continue;
    // where there's most room
    let best = -1, bd = 0;
    for (let y = pr.y0; y <= pr.y1; y++) for (let x = pr.x0; x <= pr.x1; x++) {
      const i = y * W + x;
      if (L[i] === r && dist[i] > bd) { bd = dist[i]; best = i; }
    }
    if (best < 0 || bd < medH * 0.6) continue;
    const cx = best % W, cy = (best / W) | 0, h = medH, w = Math.round(medH * 0.7);
    const g = { id: -1, x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), w, h, region: r, tpl: res.code[r], byAnswer: true, synthetic: true, scores: null };
    R.glyphs.push(g);
    an.glyphs.push(g);
    added++;
  }
  return { settled, changed, added, changes };
}

/**
 * Where the answer picture shows color k, in page pixels (1 = yes). Used for
 * the outlines (the 1s): the answer shows them as one smooth band, while the
 * page's own shapes cut them into pieces. res: readAnswer's result.
 */
export function answerColorMask(tile, res, W, H, k) {
  // (returns the mask, with .alike: the codes that look like k in print)
  const { fit, keyLab } = res;
  if (!fit || !keyLab || !(k >= 0 && k < keyLab.length)) return null;
  const TW = tile.width, TH = tile.height;
  const src = tile.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, TW, TH).data;
  // the answer's print is a texture of dots: a small blur makes a flat color one color
  const r = Math.max(1, Math.round(Math.min(fit.sx, fit.sy) * 0.6));
  const lut = new Map();
  const isK = (rr, gg, bb) => {
    const key = ((rr >> 2) << 12) | ((gg >> 2) << 6) | (bb >> 2);
    let v = lut.get(key);
    if (v !== undefined) return v;
    const L = lab(rr, gg, bb);
    let b1 = -1, d1 = Infinity, d2 = Infinity;
    for (let q = 0; q < keyLab.length; q++) {
      const e = dE(L, keyLab[q]);
      if (e < d1) { d2 = d1; d1 = e; b1 = q; } else if (e < d2) d2 = e;
    }
    // colors that look alike in print (two near-blacks) count as one: the
    // shapes around decide which it is
    v = d1 < 30 && (b1 === k || dE(keyLab[b1], keyLab[k]) < 20) ? 1 : 0;
    lut.set(key, v);
    return v;
  };
  const out = new Uint8Array(W * H);
  out.alike = keyLab.map((c, q) => q !== k && dE(c, keyLab[k]) < 20).map((b, q) => (b ? q : -1)).filter((q) => q >= 0);
  for (let y = 0; y < H; y++) {
    const ty = Math.round(fit.oy + y * fit.sy);
    if (ty < r || ty >= TH - r) continue;
    for (let x = 0; x < W; x++) {
      const tx = Math.round(fit.ox + x * fit.sx);
      if (tx < r || tx >= TW - r) continue;
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let dy = -r; dy <= r; dy += r) for (let dx = -r; dx <= r; dx += r) {
        const o = ((ty + dy) * TW + tx + dx) * 4;
        sr += src[o]; sg += src[o + 1]; sb += src[o + 2]; n++;
      }
      out[y * W + x] = isK(sr / n, sg / n, sb / n);
    }
  }
  return out;
}
