// Reading numbers printed too small for the usual reader, using the color
// key's own lettering.
//
// On a small image (a page saved from the web, a far-off photo) the printed
// codes can be only 4 to 6 pixels high. A font drawn at that size looks
// little like the book's print, but the key at the bottom of the same page
// is printed in the book's own font, a few times bigger. So each key label
// is shrunk to the size of the page's numbers (one size for the whole page,
// found by trying a range) and every mark is compared with each shrunken
// label in two ways: pixel by pixel at the mark's real size, and by its
// shape (the usual 20x28 description). A mark counts as read only when both
// agree and both leave the other codes well behind; the rest stay as
// printed, as before.

import { describeGlyph, dot } from './codes.js';

/** Area resample of a float image. */
export function resample(src, sw, sh, dw, dh) {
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

/** Crop an ink image to its ink (values above 30% of the strongest). */
export function cropToInk(ink, w, h) {
  let mx = 0;
  for (const v of ink) if (v > mx) mx = v;
  if (!mx) return null;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (ink[y * w + x] <= mx * 0.3) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return null;
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const out = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) out[y * cw + x] = ink[(y + y0) * w + x + x0] / mx;
  return { ink: out, w: cw, h: ch };
}

/**
 * The label printed in each key swatch, as ink (how far each pixel is from
 * the swatch's own color), cropped to the label. img: ImageData; boxes:
 * [{ x, y, w, h, color: [r, g, b] }]. f: scale to resample by (1 = as is).
 */
export function keyLabelInks(img, boxes, f = 1) {
  const { width: W, data } = img;
  return boxes.map((b) => {
    const mx = Math.max(1, Math.floor(b.w * 0.12)), my = Math.max(1, Math.floor(b.h * 0.08));
    const w = b.w - 2 * mx, h = b.h - 2 * my;
    if (w < 3 || h < 3) return null;
    let ink = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = ((b.y + my + y) * W + b.x + mx + x) * 4;
      const d = Math.hypot(data[p] - b.color[0], data[p + 1] - b.color[1], data[p + 2] - b.color[2]);
      ink[y * w + x] = d > 40 ? d : 0;
    }
    let iw = w, ih = h;
    if (f !== 1) {
      iw = Math.max(3, Math.round(w * f)); ih = Math.max(3, Math.round(h * f));
      ink = resample(ink, w, h, iw, ih);
    }
    return cropToInk(ink, iw, ih);
  });
}

/** A label shrunk by s, drawn from (ox, oy) of a pixel: area sampling. */
function shrink(l, s, ox, oy) {
  const tw = Math.ceil(l.w * s + ox) + 1, th = Math.ceil(l.h * s + oy) + 1;
  const t = new Float32Array(tw * th);
  for (let y = 0; y < l.h; y++) for (let x = 0; x < l.w; x++) {
    const v = l.ink[y * l.w + x];
    if (!v) continue;
    const X0 = x * s + ox, X1 = X0 + s, Y0 = y * s + oy, Y1 = Y0 + s;
    for (let ty = Math.floor(Y0); ty < Math.ceil(Y1); ty++) for (let tx = Math.floor(X0); tx < Math.ceil(X1); tx++) {
      const a = (Math.min(X1, tx + 1) - Math.max(X0, tx)) * (Math.min(Y1, ty + 1) - Math.max(Y0, ty));
      if (a > 0) t[ty * tw + tx] += v * a;
    }
  }
  let mass = 0;
  for (const v of t) mass += v;
  return { t, w: tw, h: th, mass };
}

/**
 * Best normalized correlation of a template slid over a mark's window,
 * measured over the whole window (ink the template doesn't explain counts
 * against it). A placement that leaves much of the template outside the
 * window doesn't count.
 */
function bestFit(win, T) {
  let best = -1;
  const n = win.w * win.h;
  let sa = 0, saa = 0;
  for (const a of win.ink) { sa += a; saa += a * a; }
  const va = saa - (sa * sa) / n;
  if (va <= 0) return -1;
  for (let py = -2; py <= win.h - T.h + 2; py++) for (let px = -2; px <= win.w - T.w + 2; px++) {
    let sb = 0, sbb = 0, sab = 0;
    for (let ty = Math.max(0, -py); ty < Math.min(T.h, win.h - py); ty++) {
      const wy = ty + py;
      for (let tx = Math.max(0, -px); tx < Math.min(T.w, win.w - px); tx++) {
        const b = T.t[ty * T.w + tx];
        if (!b) continue;
        sb += b; sbb += b * b; sab += b * win.ink[wy * win.w + tx + px];
      }
    }
    if (sb < T.mass * 0.85) continue;
    const vb = sbb - (sb * sb) / n;
    if (vb <= 0) continue;
    const c = (sab - (sa * sb) / n) / Math.sqrt(va * vb);
    if (c > best) best = c;
  }
  return best;
}

const OFFS = [[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]];

function templatesAt(labels, s) {
  return labels.map((l) => {
    if (!l) return null;
    const pix = OFFS.map(([ox, oy]) => shrink(l, s, ox, oy));
    const vecs = [];
    for (const T of pix) {
      const pad = 1, w = T.w + 2 * pad, h = T.h + 2 * pad;
      const ink = new Float32Array(w * h);
      for (let y = 0; y < T.h; y++) for (let x = 0; x < T.w; x++) ink[(y + pad) * w + x + pad] = T.t[y * T.w + x];
      const d = describeGlyph(ink, w, h);
      if (d) vecs.push(d.vec);
    }
    return { pix, vecs };
  });
}

const ranked = (sc) => {
  let b = -1, s2 = -1;
  for (let i = 0; i < sc.length; i++) {
    if (b < 0 || sc[i] > sc[b]) { if (b >= 0) s2 = Math.max(s2, sc[b]); b = i; } else if (sc[i] > s2) s2 = sc[i];
  }
  return { best: b, score: sc[b], margin: sc[b] - s2 };
};

function readOne(win, T) {
  const pixS = T.map((t) => (t ? Math.max(...t.pix.map((p) => bestFit(win, p))) : -1));
  const d = describeGlyph(win.ink, win.w, win.h);
  const vecS = T.map((t) => (t && d ? t.vecs.reduce((m, v) => Math.max(m, dot(v, d.vec)), -1) : -1));
  return { pix: ranked(pixS), shape: ranked(vecS), vecScores: vecS, desc: d };
}

// How clear a read has to be. Set on made-up pages printed small in two fonts
// with the right answers known: at these bars about 1 read in 200 was wrong, so
// most marks stay as printed and only the plainly clear ones are read.
export const BARS = { pixMargin: 0.08, pixScore: 0, shapeMargin: 0.15, shapeScore: 0 };

/**
 * labels: key label inks (keyLabelInks), in the same resolution as the marks.
 * marks: [{ ink, w, h, bw?, bh? }] windows (bw, bh: the mark's own size) around each mark (ink: bigger = darker,
 * zero outside the mark). Returns { scale, reads: [{ code index or -1, sure,
 * ... }] }.
 */
export function readMarks(labels, marks, { bars = BARS, scales = null } = {}) {
  const ok = labels.filter(Boolean);
  if (ok.length < 3 || !marks.length) return null;
  // One size for the whole page: the shrink that fits a sample of the marks best.
  const keyH = ok.map((l) => l.h).sort((a, b) => b - a)[Math.floor(ok.length * 0.25)];
  const markH = marks.map((m) => m.h).sort((a, b) => a - b);
  const mh = markH[Math.floor(markH.length * 0.75)];
  const guess = (mh - 2) / keyH;
  const tries = scales || [0.7, 0.78, 0.86, 0.94, 1.02, 1.1, 1.2, 1.32].map((k) => guess * k);
  const sample = marks.filter((_, i) => i % Math.max(1, Math.floor(marks.length / 50)) === 0);
  let scale = tries[0], bestFitAll = -Infinity;
  if (tries.length > 1) {
    for (const s of tries) {
      if (s <= 0) continue;
      const T = templatesAt(labels, s);
      let tot = 0;
      for (const m of sample) tot += Math.max(...T.map((t) => (t ? Math.max(...t.pix.map((p) => bestFit(m, p))) : -1)));
      if (tot > bestFitAll) { bestFitAll = tot; scale = s; }
    }
  }
  const T = templatesAt(labels, scale);
  const reads = marks.map((m) => {
    const r = readOne(m, T);
    const agree = r.pix.best === r.shape.best;
    // A mark much taller or wider than the shrunken label is something else
    // (a bit of line, two marks touching).
    const l = agree ? labels[r.pix.best] : null;
    const fits = !l || m.bh == null ||
      (Math.abs(m.bh - l.h * scale) <= 2 && Math.abs(m.bw - l.w * scale) <= 2.5);
    const sure = agree && fits && r.pix.margin >= bars.pixMargin && r.pix.score >= bars.pixScore &&
      r.shape.margin >= bars.shapeMargin && r.shape.score >= bars.shapeScore;
    return { code: agree ? r.pix.best : -1, sure, pix: r.pix, shape: r.shape, scores: r.vecScores, desc: r.desc };
  });
  return { scale, reads };
}

/**
 * Read the clearest numbers of a page whose numbers are too small for the
 * usual reader. p: the Painter (its full page, crop and print); an: the
 * page's analysis; nCodes: how many codes the palette has; srcScale: the
 * size of the image the page came from against the page as shown (below 1
 * when a small image was enlarged). Each clear read is set on its glyph as a
 * sure read; the rest are left as they were. Returns how many were read.
 */
export function readSmallPage(p, an, keyBoxesFn, nCodes, srcScale) {
  if (!p?.pageData || !p.printGray || !an?.glyphs?.length) return 0;
  const boxes = keyBoxesFn(p.pageData);
  if (boxes.length !== nCodes) return 0; // the key's order must match the palette's
  const f = Math.min(1, srcScale || 1);
  const labels = keyLabelInks(p.pageData, boxes, f);
  const W = p.W, H = p.H, gray = p.printGray;
  const pad = Math.max(1, Math.round(2 / f)), grow = Math.max(1, Math.round(1 / f));
  const marks = an.glyphs.map((g) => {
    const x0 = g.x - pad, y0 = g.y - pad, w = g.w + 2 * pad, h = g.h + 2 * pad;
    const ink = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const X = x0 + x, Y = y0 + y;
      if (X < g.x - grow || X >= g.x + g.w + grow || Y < g.y - grow || Y >= g.y + g.h + grow) continue;
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
      ink[y * w + x] = Math.max(0, 250 - gray[Y * W + X]);
    }
    const dw = Math.max(3, Math.round(w * f)), dh = Math.max(3, Math.round(h * f));
    return { ink: f === 1 ? ink : resample(ink, w, h, dw, dh), w: dw, h: dh, bw: g.w * f, bh: g.h * f };
  });
  const res = readMarks(labels, marks);
  if (!res) return 0;
  let n = 0;
  res.reads.forEach((r, i) => {
    if (!r.sure) return;
    const g = an.glyphs[i];
    g.tpl = r.code;
    g.ruled = false;
    g.tplScore = Math.max(0.8, r.shape.score);
    g.tplMargin = Math.max(0.06, r.shape.margin);
    g.scores = Array.from(r.scores);
    g.byKey = true;
    n++;
  });
  return n;
}
