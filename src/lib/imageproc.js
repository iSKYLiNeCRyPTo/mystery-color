import { floodFill } from './fill.js';

export const CODES = '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

export const FALLBACK_PALETTE = [
  '#222222', '#6b4f3a', '#c0392b', '#e67e22', '#f1c40f', '#27ae60',
  '#16a085', '#2980b9', '#8e44ad', '#e84393', '#bdc3c7', '#ffffff',
];

export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

export function paletteFromColors(colors) {
  return colors.map((color, i) => ({ code: CODES[i] ?? String(i + 1), color }));
}

/** Luminance (0-255) of every pixel. */
export function toGray(img) {
  const { data, width, height } = img;
  const g = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < g.length; i += 4, p++) {
    g[p] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return g;
}

/**
 * Line layer: the page with its faint scanned lines darkened by `k`.
 * It is drawn over the paint with "multiply", like a Procreate reference layer.
 */
export function makeLineImage(src, k, out) {
  const s = src.data, d = out.data;
  for (let i = 0; i < s.length; i += 4) {
    const r = s[i], g = s[i + 1], b = s[i + 2];
    d[i + 3] = 255;
    if (r + g + b >= 744) { d[i] = d[i + 1] = d[i + 2] = 255; continue; }
    // Leave clearly colored print (the color key, page numbers) as printed.
    if (Math.max(r, g, b) - Math.min(r, g, b) > 45) { d[i] = r; d[i + 1] = g; d[i + 2] = b; continue; }
    d[i] = 255 - (255 - r) * k;
    d[i + 1] = 255 - (255 - g) * k;
    d[i + 2] = 255 - (255 - b) * k;
    d[i + 3] = 255;
  }
  return out;
}

/** Square dilation of a 0/1 bitmap by radius r (in place). */
export function dilate(b, w, h, r) {
  if (r <= 0) return b;
  if (r <= 6) return dilateWords(b, w, h, r);
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let count = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) count += b[row + x];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = count > 0 ? 1 : 0;
      const add = x + r + 1, sub = x - r;
      if (add < w) count += b[row + add];
      if (sub >= 0) count -= b[row + sub];
    }
  }
  // the vertical pass row by row (a running count per column), which reads
  // memory in order: several times quicker on a big page than column by column
  const count = new Int32Array(w);
  for (let y = 0; y <= Math.min(r, h - 1); y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) count[x] += tmp[row + x];
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) b[row + x] = count[x] > 0 ? 1 : 0;
    const add = y + r + 1, sub = y - r;
    if (add < h) { const ra = add * w; for (let x = 0; x < w; x++) count[x] += tmp[ra + x]; }
    if (sub >= 0) { const rs = sub * w; for (let x = 0; x < w; x++) count[x] -= tmp[rs + x]; }
  }
  return b;
}

/** dilate for the small sizes used most: one pixel at a time, four pixels per step. */
function dilateWords(b, w, h, r) {
  const n = (w + 3) >> 2, bytes = new Uint8Array(n * 4);
  const cur = new Uint32Array(bytes.buffer);
  const size = n * h;
  let t = new Uint32Array(size), u = new Uint32Array(size);
  // a last word that's only partly used must not hand pixels past the edge back
  const end = w & 3 ? (1 << ((w & 3) * 8)) - 1 : 0xffffffff;
  for (let y = 0; y < h; y++) {
    bytes.set(b.subarray(y * w, y * w + w));
    const o = y * n;
    for (let k = 0; k < n; k++) {
      let v = cur[k];
      if (v & 0xfefefefe) { v |= (v >>> 4) & 0x0f0f0f0f; v |= (v >>> 2) & 0x3f3f3f3f; v |= (v >>> 1) & 0x7f7f7f7f; v &= 0x01010101; }
      t[o + k] = v;
    }
    for (let p = 0; p < r; p++) {
      let left = 0, v = t[o];
      for (let k = 0; k < n; k++) {
        const next = k + 1 < n ? t[o + k + 1] : 0;
        t[o + k] = v | (v << 8) | (v >>> 8) | (left >>> 24) | (next << 24);
        left = v; v = next;
      }
      t[o + n - 1] &= end;
    }
  }
  for (let p = 0; p < r; p++) {
    for (let y = 0; y < h; y++) {
      const o = y * n, a = y ? o - n : o, c = y < h - 1 ? o + n : o;
      for (let k = 0; k < n; k++) u[o + k] = t[o + k] | t[a + k] | t[c + k];
    }
    const x = t; t = u; u = x;
  }
  const out = new Uint8Array(t.buffer);
  for (let y = 0; y < h; y++) b.set(out.subarray(y * n * 4, y * n * 4 + w), y * w);
  return b;
}

/** 1 where a pixel is part of a line (blocks fills). */
export function makeBarrier(gray, w, h, threshold, gap) {
  const b = new Uint8Array(w * h);
  for (let i = 0; i < b.length; i++) b[i] = gray[i] < threshold ? 1 : 0;
  return dilate(b, w, h, gap);
}

/**
 * Find the color key strip printed at the bottom of a mystery coloring page
 * and return its swatch colors left to right. Scans rows near the bottom for
 * the row whose solid, evenly sized blocks cover the most width (rows that
 * cut through the white numbers inside the swatches score lower).
 */
export function detectLegend(img, tolerant = false, frame = null, info = null, area = null) {
  // frame: { top, height } when img is only a strip of a taller page
  // info: optional object that receives { y, med, runs, y0, y1 } of the key found
  // area: optional { y0, y1 } rows of img to look in, in place of the page's
  // bottom strip (loose: true when the person boxed the key themselves)
  //
  // The key is found as a band of swatches, not a single row: a row through
  // the white digits inside the swatches would cut each one in two, and a
  // light, textured or tightly packed swatch shouldn't drop out.
  const { width: W, data } = img;
  const top = frame ? frame.top : 0;
  const H = frame ? frame.height : img.height;
  const ya = area ? Math.max(0, Math.floor(area.y0)) : Math.max(0, Math.floor(H * 0.86) - top);
  const yb = area ? Math.min(img.height, Math.ceil(area.y1)) : Math.min(img.height, Math.floor(H * 0.997) - top);
  if (yb - ya < 8) return [];

  // Paper brightness: a high percentile of this area's darkest channel.
  const hist = new Uint32Array(256);
  for (let y = ya; y < yb; y += 2) for (let x = 0; x < W; x += 2) {
    const i = (y * W + x) * 4;
    hist[Math.min(data[i], data[i + 1], data[i + 2])]++;
  }
  let tot = 0; for (const v of hist) tot += v;
  let paper = 255;
  for (let v = 255, c = 0; v >= 0; v--) { c += hist[v]; if (c >= tot * 0.25) { paper = v; break; } }
  const dark = Math.min(paper - (tolerant ? 16 : 14), 236);
  const satMin = tolerant ? 26 : 20;
  const ink = (i) => {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const mn = Math.min(r, g, b), mx = Math.max(r, g, b);
    return mn < dark || mx - mn > satMin;
  };

  // 1) Rows: how much of each row is covered by swatch-sized runs of ink.
  const minW = 0.009 * W, maxW = 0.09 * W;
  const rowScore = new Float32Array(yb);
  for (let y = ya; y < yb; y++) {
    let x = 0, sc = 0;
    while (x < W) {
      if (!ink((y * W + x) * 4)) { x++; continue; }
      const s = x;
      while (x < W && ink((y * W + x) * 4)) x++;
      const w = x - s;
      if (w >= minW * 0.4 && w <= W * 0.95) sc += w;
    }
    rowScore[y] = sc;
  }
  // Smooth over a tall window (a thin frame line or a line of drawing
  // can't win) and list the best bands. A page drawn right down to its key
  // can score higher in its drawing than in its key, so each band is read
  // and the one that reads most like a key wins.
  const hw = Math.max(2, Math.round(H * 0.004));
  const nW = 2 * hw + 1;
  const sm = new Float32Array(yb);
  let acc = 0;
  for (let y = ya; y < yb; y++) {
    acc += rowScore[y];
    if (y - ya >= 2 * hw + 1) acc -= rowScore[y - 2 * hw - 1];
    if (y - ya >= 2 * hw) sm[y - hw] = acc / nW;
  }
  // Peaks of the smoothed score, strongest first.
  const peaks = [];
  for (let y = ya + hw; y < yb - hw; y++) {
    const v = sm[y];
    if (v < W * 0.05) continue;
    let top1 = true;
    for (let k = Math.max(ya, y - hw); k <= Math.min(yb - 1, y + hw); k++) {
      if (sm[k] > v || (sm[k] === v && k < y)) { top1 = false; break; }
    }
    if (top1) peaks.push({ y, v });
  }
  peaks.sort((a, b) => b.v - a.v);
  const centers = peaks.slice(0, 12).map((p) => p.y);
  // A key is one row of swatches no taller than they are wide: a band
  // that keeps going (into the drawing above) isn't one.
  const maxBand = Math.round(H * 0.06);
  const bands = [];
  for (const cy of centers) {
    const peak = Math.max(...rowScore.subarray(cy - hw, cy + hw + 1));
    let y0 = cy, y1 = cy;
    while (y0 > ya && rowScore[y0 - 1] >= peak * 0.45 && y1 - y0 < maxBand) y0--;
    while (y1 < yb - 1 && rowScore[y1 + 1] >= peak * 0.45 && y1 - y0 < maxBand) y1++;
    const bh = y1 - y0 + 1;
    if (bh < H * 0.006 || bh < 4 || bh > maxBand) continue;
    if (y0 === ya && centers.length > 1 && !area?.loose) continue; // runs on above the search area: drawing
    if (bands.some((b) => b.y0 === y0 && b.y1 === y1)) continue;
    bands.push({ y0, y1 });
  }
  let bestRead = null;
  const reads = [];
  for (const b of bands) {
    const r = readBand(b.y0, b.y1);
    if (!r) continue;
    // Real swatches are solid boxes; bits of drawing are mostly paper.
    r.score = r.runs.reduce((a, g) => a + Math.max(0, (g.fill - 0.6) / 0.4) ** 2, 0);
    for (const g of r.runs) { g.y0 = r.y0; g.y1 = r.y1; }
    reads.push(r);
    if (!bestRead || r.score > bestRead.score * 1.05) bestRead = r;
  }
  if (!bestRead) return [];
  // The key is one row of evenly spaced swatches: drop strays far off it.
  const tidy = (rs, med) => {
    // a page-number bubble or a signature off to one side, well apart from
    // the evenly spaced swatches, isn't one of them
    // (a swatch or two missing in between is fine: that gap is a whole
    // number of steps, and the item looks like the rest)
    const far = (end, gap, rest) => {
      if (gap > med * 4 && end.fill < 0.85) return true;
      if (rest.length < 3) return false;
      const gs = [], ps = [], fs = [], ws = [];
      for (let i = 1; i < rest.length; i++) { gs.push(rest[i].s - rest[i - 1].e); ps.push(rest[i].s - rest[i - 1].s); }
      for (const r of rest) { fs.push(r.fill); ws.push(r.e - r.s); }
      const mid = (v) => [...v].sort((x, y) => x - y)[v.length >> 1];
      const g = mid(gs), pitch = mid(ps), f = mid(fs), w = mid(ws);
      if (gap <= Math.max(med * 1.5, g * 2.5)) return false;
      const odd = f - end.fill > 0.15; // a number or a bubble: much less solid than a swatch
      const d = gap + (end.e - end.s), k = Math.round(d / pitch);
      const onBeat = k >= 2 && k <= 4 && Math.abs(d - k * pitch) <= pitch * 0.3 * k;
      return odd || !onBeat;
    };
    let rr = rs;
    if (rr.length >= 4 && far(rr[0], rr[1].s - rr[0].e, rr.slice(1))) rr = rr.slice(1);
    if (rr.length >= 4 && far(rr[rr.length - 1], rr[rr.length - 1].s - rr[rr.length - 2].e, rr.slice(0, -1))) rr = rr.slice(0, -1);
    return rr;
  };
  // A key printed in two or three rows: rows of the same size swatches
  // right above or below this one, as solid, read top row first.
  const rows = [bestRead];
  const each = (r) => r.score / r.runs.length;
  for (let added = true; added && rows.length < 3;) {
    added = false;
    const top = Math.min(...rows.map((r) => r.y0)), bot = Math.max(...rows.map((r) => r.y1));
    const xs = bestRead.runs[0].s, xe = bestRead.runs[bestRead.runs.length - 1].e, med0 = bestRead.med;
    let pick = null;
    for (const r0 of reads) {
      if (rows.includes(r0) || r0.y1 >= top && r0.y0 <= bot) continue;
      // a row of shaped swatches can come out in pieces: join them to the
      // size of this row's swatches before comparing
      const r = r0.med < med0 * 0.8 ? joinPieces(r0, med0) : r0;
      const gap = r.y0 > bot ? r.y0 - bot : top - r.y1;
      if (gap > (bestRead.y1 - bestRead.y0 + 1) * 1.2) continue;
      if (Math.abs(r.med - med0) > med0 * 0.25 || Math.abs((r.y1 - r.y0) - (bestRead.y1 - bestRead.y0)) > (bestRead.y1 - bestRead.y0) * 0.35) continue;
      if (each(r) < each(bestRead) * 0.6) continue;
      if (r.runs[0].s < xs - med0 * 3 || r.runs[r.runs.length - 1].e > xe + med0 * 3) continue;
      if (!pick || r.score > pick.score) pick = r;
    }
    if (pick) { rows.push(pick); reads[reads.indexOf(pick.src || pick)] = pick; added = true; }
  }
  rows.sort((a, b) => a.y0 - b.y0);
  function joinPieces(r, size) {
    const out = [];
    for (const g of r.runs) {
      const last = out[out.length - 1];
      if (last && g.s - last.e <= size * 0.35 && g.e - last.s <= size * 1.25
        && Math.hypot(g.color[0] - last.color[0], g.color[1] - last.color[1], g.color[2] - last.color[2]) < 70) {
        const wa = last.e - last.s, wb = g.e - g.s;
        last.color = last.color.map((v, c) => Math.round((v * wa + g.color[c] * wb) / (wa + wb)));
        last.e = g.e; last.fill = Math.max(last.fill, g.fill);
      } else out.push({ ...g, color: [...g.color] });
    }
    const ws = out.map((g) => g.e - g.s).sort((a, b) => a - b);
    const j = { ...r, runs: out, med: ws[ws.length >> 1], src: r };
    j.score = out.reduce((a, g) => a + Math.max(0, (g.fill - 0.6) / 0.4) ** 2, 0);
    return j;
  }
  const med = bestRead.med;
  const y0 = rows[0].y0, y1 = rows[rows.length - 1].y1;
  const kept = rows.flatMap((r) => fillGaps(tidy(r.runs, r.med), r.y0, r.y1));
  // A swatch the paper's color (white, the palest cream) doesn't stand out
  // and is missed, and every code after it would shift. Keys are evenly
  // spaced: a gap two (or more) steps wide has swatches in it, so they're
  // put back with the color of their slot.
  function fillGaps(rs, ry0, ry1) {
    if (rs.length < 4) return rs;
    const steps = [];
    for (let i = 1; i < rs.length; i++) steps.push(rs[i].s - rs[i - 1].s);
    const pitch = [...steps].sort((a, b) => a - b)[steps.length >> 1];
    const out = [rs[0]];
    for (let i = 1; i < rs.length; i++) {
      const d = rs[i].s - rs[i - 1].s, k = Math.round(d / pitch);
      if (k >= 2 && k <= 4 && Math.abs(d - k * pitch) <= pitch * 0.2 * k) {
        const w = Math.round((rs[i - 1].e - rs[i - 1].s + rs[i].e - rs[i].s) / 2);
        for (let j = 1; j < k; j++) {
          const s0 = Math.round(rs[i - 1].s + j * (d / k));
          const slot = sampleSlot(s0, s0 + w, ry0, ry1);
          if (slot) out.push({ s: s0, e: s0 + w, color: slot, fill: 1, y0: ry0, y1: ry1, filled: true });
        }
      }
      out.push(rs[i]);
    }
    return out;
  }
  // The slot's color, if something is printed there (its outline or label).
  function sampleSlot(xs, xe, sy0, sy1) {
    const ch = [[], [], []];
    let printed = 0, n = 0;
    for (let y = sy0; y <= sy1; y++) for (let x = Math.max(0, xs); x < Math.min(W, xe); x++) {
      const i = (y * W + x) * 4;
      n++;
      if (Math.min(data[i], data[i + 1], data[i + 2]) < paper - 60) printed++;
      const inner = x > xs + (xe - xs) * 0.2 && x < xe - (xe - xs) * 0.2 && y > sy0 + (sy1 - sy0) * 0.15 && y < sy1 - (sy1 - sy0) * 0.15;
      if (inner) for (let c = 0; c < 3; c++) ch[c].push(data[i + c]);
    }
    if (!n || printed / n < 0.01 || !ch[0].length) return null;
    return ch.map((v) => v.sort((a, b) => a - b)[Math.floor(v.length * 0.7)]);
  }
  const yMid = Math.round((y0 + y1) / 2);
  if (info) Object.assign(info, { y: yMid + top, med, runs: kept, y0: y0 + top, y1: y1 + top });
  return kept.map((g) => rgbToHex(...g.color));

  function readBand(y0, y1) {
  const bandH = y1 - y0 + 1;

  // 2) Columns: share of the band's rows that are ink, and the column's
  // middle color (a median, so the white digits barely move it).
  const colInk = new Float32Array(W);
  const colRGB = new Float32Array(W * 3);
  const edgeH = Math.max(1, Math.round(bandH * 0.2));
  const tmp = [new Uint8Array(bandH), new Uint8Array(bandH), new Uint8Array(bandH)];
  for (let x = 0; x < W; x++) {
    let n = 0, ne = 0;
    for (let y = y0; y <= y1; y++) {
      const i = (y * W + x) * 4, j = y - y0;
      // only the swatch's top and bottom edges: the digits never reach them
      if (j < edgeH || j > bandH - 1 - edgeH) { ne++; if (ink(i)) n++; }
      tmp[0][j] = data[i]; tmp[1][j] = data[i + 1]; tmp[2][j] = data[i + 2];
    }
    colInk[x] = n / ne;
    // A big digit can reach the swatch's top and bottom too: leave out the
    // near-black (or near-white) pixels when most of the column is something
    // else, so the digit's columns keep the swatch's color.
    let keepIdx = null;
    {
      const idx = [];
      for (let j = 0; j < bandH; j++) if (j < edgeH || j > bandH - 1 - edgeH) idx.push(j);
      const lum = (j) => (tmp[0][j] * 77 + tmp[1][j] * 150 + tmp[2][j] * 29) >> 8;
      const notDark = idx.filter((j) => lum(j) > 70);
      const mid = notDark.filter((j) => Math.min(tmp[0][j], tmp[1][j], tmp[2][j]) < 232);
      if (mid.length >= idx.length * 0.4) keepIdx = mid;
      else if (notDark.length >= idx.length * 0.4) keepIdx = notDark;
      else keepIdx = idx;
    }
    for (let c = 0; c < 3; c++) {
      const e = keepIdx.map((j) => tmp[c][j]).sort((a, b) => a - b);
      colRGB[x * 3 + c] = e[e.length >> 1];
    }
  }
  const win = (a, b) => { // mean color of columns a..b and its largest step
    const m = [0, 0, 0];
    for (let k = a; k <= b; k++) for (let c = 0; c < 3; c++) m[c] += colRGB[k * 3 + c];
    for (let c = 0; c < 3; c++) m[c] /= b - a + 1;
    let dev = 0;
    for (let k = a; k <= b; k++) dev = Math.max(dev, Math.hypot(colRGB[k * 3] - m[0], colRGB[k * 3 + 1] - m[1], colRGB[k * 3 + 2] - m[2]));
    return { m, dev };
  };
  const L = Math.max(3, Math.round(W * 0.003));

  // 3) Spans of solid columns, split where the color steps from one steady
  // color to another (swatches that touch).
  const spans = [];
  let x = 0;
  while (x < W) {
    if (colInk[x] < 0.55) { x++; continue; }
    let s = x;
    while (x < W && colInk[x] >= 0.55) {
      if (x - s >= L + 1 && x + L + 1 < W && colInk[x + L + 1] >= 0.55) {
        const l = win(x - L - 1, x - 2), r = win(x + 2, x + L + 1);
        const d = Math.hypot(l.m[0] - r.m[0], l.m[1] - r.m[1], l.m[2] - r.m[2]);
        if (d > 30 && l.dev < 14 && r.dev < 14) {
          spans.push({ s, e: x });
          s = x + 1; x += L;
          continue;
        }
      }
      x++;
    }
    spans.push({ s, e: x });
  }
  // Wide spans stay for now: on a scan (JPEG) the step between touching
  // swatches can blur too much to split on, leaving a run of several.
  // Shaped swatches (stars, flowers): the points come out as separate
  // pieces of the same color with paper between them. Join pieces that
  // together are no wider than the band is tall.
  // (a star's height, not the band's: the band can be just its middle)
  const yMidB = (y0 + y1) >> 1;
  const tallAt = (x) => {
    let a = yMidB, b = yMidB;
    const lim = bandH * 3;
    while (a > Math.max(0, yMidB - lim) && ink(((a - 1) * W + x) * 4)) a--;
    while (b < Math.min(img.height - 1, yMidB + lim) && ink(((b + 1) * W + x) * 4)) b++;
    return b - a + 1;
  };
  const sizeOf = (g) => Math.max(bandH, tallAt((g.s + g.e) >> 1));
  for (let i = 0; i + 1 < spans.length;) {
    const g = spans[i], h = spans[i + 1];
    const gap = h.s - g.e;
    const size = Math.max(sizeOf(g), sizeOf(h), bandH, tallAt((g.s + h.e) >> 1));
    if (gap >= 1 && gap <= size * 0.35 && h.e - g.s <= size * 1.25 && h.e - g.s > Math.max(g.e - g.s, h.e - h.s)) {
      const a = win(g.s, g.e - 1).m, b = win(h.s, h.e - 1).m;
      if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 70) { spans.splice(i, 2, { s: g.s, e: h.e, shaped: true }); continue; }
    }
    i++;
  }
  let cand = spans.filter((g) => g.e - g.s >= minW * 0.4);
  const single = (arr) => arr.filter((g) => g.e - g.s <= maxW);
  const medOf = (arr) => [...arr.map((g) => g.e - g.s)].sort((a, b) => a - b)[arr.length >> 1];
  // A key whose swatches all touch can come out with no single swatch at
  // all: its swatches are about square, so the band's height stands in for
  // their width until single ones show up.
  const wide = (arr) => arr.some((g) => g.e - g.s > maxW);
  if (single(cand).length < 3 && !wide(cand)) return null;
  let guessed = single(cand).length < 3;
  let med = guessed ? bandH : medOf(single(cand));
  // Two touching halves (a split at a digit) make one swatch.
  const joined = [];
  for (let i = 0; i < cand.length; i++) {
    const g = cand[i], h = cand[i + 1];
    // (a white letter's stem can run the swatch's full height, leaving a
    // thin gap between the halves: same color on both sides)
    const near = h && h.s - g.e <= Math.max(2, 0.15 * med) && (h.s - g.e <= 2 || (() => {
      const a = win(g.s, g.e - 1).m, b = win(h.s, h.e - 1).m;
      return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 40;
    })());
    if (near && g.e - g.s < 0.75 * med && h.e - h.s < 0.75 * med && h.e - g.s <= 1.3 * med) {
      joined.push({ s: g.s, e: h.e }); i++;
    } else joined.push(g);
  }
  cand = joined.filter((g) => g.e - g.s >= minW);
  if (single(cand).length >= 3) { med = medOf(single(cand)); guessed = false; } else if (!wide(cand)) return null;
  // Touching swatches that didn't split come out as one piece several
  // swatches wide: the key is evenly spaced, so cut it where the color
  // steps, looking near each even share of its width.
  const step = (x) => { // color change across column x
    const a = Math.max(0, x - 3), b = Math.min(W - 1, x + 3);
    const l = [0, 0, 0], r = [0, 0, 0];
    for (let k = a; k < x; k++) for (let c = 0; c < 3; c++) l[c] += colRGB[k * 3 + c] / (x - a);
    for (let k = x + 1; k <= b; k++) for (let c = 0; c < 3; c++) r[c] += colRGB[k * 3 + c] / (b - x);
    return Math.hypot(l[0] - r[0], l[1] - r[1], l[2] - r[2]);
  };
  const cutInto = (g, k) => {
    const w = g.e - g.s, cuts = [g.s];
    let sharp = 0, total = 0;
    for (let i = 1; i < k; i++) {
      const guess = Math.round(g.s + (w * i) / k), r = Math.max(1, Math.round((w / k) * 0.25));
      let bx = guess, bv = -1;
      for (let x = guess - r; x <= guess + r; x++) { const v = step(x); if (v > bv) { bv = v; bx = x; } }
      if (bv > 20) sharp++;
      total += bv;
      cuts.push(Math.max(cuts[cuts.length - 1] + 1, bx));
    }
    cuts.push(g.e);
    return { cuts, sharp, total };
  };
  cand = cand.flatMap((g) => {
    const w = g.e - g.s;
    let k = Math.round(w / med), best = null;
    if (guessed) {
      // No single swatch to measure: try each count near the guess and
      // keep the one whose cuts land on real color steps.
      for (let kk = Math.max(2, Math.floor(w / (med * 1.3))); kk <= Math.min(60, Math.ceil(w / (med * 0.75))); kk++) {
        const c = cutInto(g, kk);
        const rate = c.sharp / (kk - 1);
        if (!best || rate > best.rate + 0.02 || (Math.abs(rate - best.rate) <= 0.02 && c.total / (kk - 1) > best.avg)) best = { ...c, k: kk, rate, avg: c.total / (kk - 1) };
      }
      if (!best) return [g];
      k = best.k;
    } else if (k < 2 || k > 60 || Math.abs(w - k * med) > 0.15 * med * k) return [g];
    const { cuts, sharp } = best || cutInto(g, k);
    // Past a few, it has to step color at nearly every cut: one long flat
    // stretch (a table edge, a dark floor in a photo) isn't a row of keys.
    if (k > 4 && sharp < (k - 1) * 0.75) return [g];
    return cuts.slice(1).map((e, i) => ({ s: cuts[i], e }));
  }).filter((g) => g.e - g.s <= maxW);
  if (guessed && cand.length) med = medOf(cand);
  cand = cand.filter((g) => g.e - g.s >= 0.6 * med && g.e - g.s <= 1.5 * med);

  // 4) Each swatch: filled box, one color (digits and print texture allowed).
  const runs = [];
  for (const g of cand) {
    const m = Math.max(1, Math.floor((g.e - g.s) * 0.12)), mv = Math.max(1, Math.floor(bandH * 0.12));
    const px = [];
    let n = 0, k = 0;
    for (let y = y0 + mv; y <= y1 - mv; y++) for (let xx = g.s + m; xx < g.e - m; xx++) {
      const i = (y * W + xx) * 4;
      n++;
      if (ink(i)) { k++; px.push(data[i], data[i + 1], data[i + 2]); }
    }
    if (!n || k / n < 0.5) continue; // a letter or the page number, not a swatch
    const cnt = px.length / 3;
    const med3 = [0, 1, 2].map((c) => {
      const v = new Uint8Array(cnt);
      for (let j = 0; j < cnt; j++) v[j] = px[j * 3 + c];
      v.sort();
      return v[cnt >> 1];
    });
    // spread: share of the ink pixels close to the middle color
    let near = 0;
    for (let j = 0; j < cnt; j++) {
      if (Math.abs(px[j * 3] - med3[0]) + Math.abs(px[j * 3 + 1] - med3[1]) + Math.abs(px[j * 3 + 2] - med3[2]) < 90) near++;
    }
    if (near / cnt < 0.6) continue; // a bit of drawing, not one flat color
    runs.push({ s: g.s, e: g.e, color: med3, fill: k / n });
  }
  if (runs.length < 3) return null;
  return { runs, med, y0, y1 };
  }
}

function runStats(data, W, y, s, e) {
  const w = e - s;
  const m = Math.max(1, Math.floor(w / 5));
  let n = 0;
  const sum = [0, 0, 0], sq = [0, 0, 0];
  for (let r = 0; r < 3; r++) {
    for (let xx = s + m; xx < e - m; xx++) {
      const i = ((y + r) * W + xx) * 4;
      for (let c = 0; c < 3; c++) { sum[c] += data[i + c]; sq[c] += data[i + c] * data[i + c]; }
      n++;
    }
  }
  const mean = sum.map((v) => v / Math.max(1, n));
  let maxStd = 0;
  for (let c = 0; c < 3; c++) maxStd = Math.max(maxStd, Math.sqrt(Math.max(0, sq[c] / Math.max(1, n) - mean[c] * mean[c])));
  return { mean, maxStd: n ? maxStd : Infinity };
}

// ---------------------------------------------------------------------------
// Photo import helpers
// ---------------------------------------------------------------------------

/** Guess the four page corners in a photo: [TL, TR, BR, BL] in source px. */
export function guessQuad(canvas) {
  const W = canvas.width, H = canvas.height;
  const fallback = [[W * 0.04, H * 0.04], [W * 0.96, H * 0.04], [W * 0.96, H * 0.96], [W * 0.04, H * 0.96]];
  const s = 480 / Math.max(W, H);
  const w = Math.max(16, Math.round(W * s)), h = Math.max(16, Math.round(H * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const gray = toGray(ctx.getImageData(0, 0, w, h));

  // Otsu threshold: paper vs background.
  const hist = new Array(256).fill(0);
  for (const v of gray) hist[v]++;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];
  let wB = 0, sumB = 0, bestVar = -1, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = gray.length - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sumAll - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > bestVar) { bestVar = v; thr = t; }
  }
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < dark.length; i++) dark[i] = gray[i] > thr ? 0 : 1;
  const block = dark;
  const label = new Int32Array(w * h);
  let bestLabel = 0, bestCount = 0, next = 1;
  for (let i = 0; i < label.length; i++) {
    if (block[i] === 0 && label[i] === 0) {
      const r = floodFill(block, label, w, h, i % w, (i / w) | 0, next);
      if (r.count > bestCount) { bestCount = r.count; bestLabel = next; }
      next++;
    }
  }
  if (bestCount < w * h * 0.15) return fallback;

  // The page also contains dark artwork; take the hull extremes of the paper.
  let tl = null, tr = null, br = null, bl = null;
  let tlv = Infinity, trv = -Infinity, brv = -Infinity, blv = Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (label[y * w + x] !== bestLabel) continue;
      const a = x + y, d = x - y;
      if (a < tlv) { tlv = a; tl = [x, y]; }
      if (a > brv) { brv = a; br = [x, y]; }
      if (d > trv) { trv = d; tr = [x, y]; }
      if (d < blv) { blv = d; bl = [x, y]; }
    }
  }
  const quad = [tl, tr, br, bl].map(([x, y]) => [x / s, y / s]);
  // Reject degenerate results.
  const area = Math.abs(polyArea(quad));
  if (area < W * H * 0.15) return fallback;
  return quad;
}

function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Width/height ratio implied by a quad. */
export function quadAspect(q) {
  const wTop = dist(q[0], q[1]), wBot = dist(q[3], q[2]);
  const hL = dist(q[0], q[3]), hR = dist(q[1], q[2]);
  return (wTop + wBot) / (hL + hR);
}

/** Solve the 3x3 homography mapping dst rect corners -> src quad. */
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = dst[i], [x, y] = src[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  }
  // Gaussian elimination with partial pivoting.
  const n = 8;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const hv = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * hv[k];
    hv[r] = s / A[r][r];
  }
  return hv;
}

/**
 * Straighten the page inside `quad` into an outW x outH canvas.
 * opts.sharp: bicubic sampling, for small clean images being enlarged (keeps
 * tiny printed numbers crisp instead of smearing them).
 */
export function warpQuad(srcCanvas, quad, outW, outH, opts = {}) {
  const sw = srcCanvas.width, sh = srcCanvas.height;
  const sdata = srcCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
  const hm = homography(quad, [[0, 0], [outW, 0], [outW, outH], [0, outH]]);
  const out = new ImageData(outW, outH);
  const d = out.data;
  const sharp = !!opts.sharp;
  const wx = new Float32Array(4), wy = new Float32Array(4);
  const cubic = (t, w) => { // Catmull-Rom weights
    const t2 = t * t, t3 = t2 * t;
    w[0] = (-t3 + 2 * t2 - t) / 2;
    w[1] = (3 * t3 - 5 * t2 + 2) / 2;
    w[2] = (-3 * t3 + 4 * t2 + t) / 2;
    w[3] = (t3 - t2) / 2;
  };
  for (let v = 0; v < outH; v++) {
    const vv = v + 0.5;
    for (let u = 0; u < outW; u++) {
      const uu = u + 0.5;
      const den = hm[6] * uu + hm[7] * vv + 1;
      let x = (hm[0] * uu + hm[1] * vv + hm[2]) / den - 0.5;
      let y = (hm[3] * uu + hm[4] * vv + hm[5]) / den - 0.5;
      const o = (v * outW + u) * 4;
      if (x < 0) x = 0; else if (x > sw - 1.001) x = sw - 1.001;
      if (y < 0) y = 0; else if (y > sh - 1.001) y = sh - 1.001;
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
      if (sharp) {
        cubic(fx, wx); cubic(fy, wy);
        let r = 0, g = 0, b = 0;
        for (let j = 0; j < 4; j++) {
          const yy = Math.min(sh - 1, Math.max(0, y0 + j - 1)), row = yy * sw;
          let rr = 0, gg = 0, bb = 0;
          for (let i = 0; i < 4; i++) {
            const p = (row + Math.min(sw - 1, Math.max(0, x0 + i - 1))) * 4;
            rr += sdata[p] * wx[i]; gg += sdata[p + 1] * wx[i]; bb += sdata[p + 2] * wx[i];
          }
          r += rr * wy[j]; g += gg * wy[j]; b += bb * wy[j];
        }
        d[o] = r; d[o + 1] = g; d[o + 2] = b; // ImageData clamps
      } else {
        const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
        for (let c = 0; c < 3; c++) {
          const top = sdata[i00 + c] + (sdata[i10 + c] - sdata[i00 + c]) * fx;
          const bot = sdata[i01 + c] + (sdata[i11 + c] - sdata[i01 + c]) * fx;
          d[o + c] = top + (bot - top) * fy;
        }
      }
      d[o + 3] = 255;
    }
  }
  const c = document.createElement('canvas');
  c.width = outW; c.height = outH;
  c.getContext('2d', { willReadFrequently: true }).putImageData(out, 0, 0);
  return c;
}

/**
 * Is this a clean digital page (a saved image or screenshot of a page)
 * rather than a camera photo? Digital pages have pure white paper all over;
 * photos never do (shading, grain, color cast). Digital pages are treated
 * like a scanned book page: enlarged sharply, not darkened or blurred.
 */
export function isDigitalPage(canvas) {
  const W = canvas.width, H = canvas.height;
  const s = Math.min(1, 600 / Math.max(W, H));
  const w = Math.max(8, Math.round(W * s)), h = Math.max(8, Math.round(H * s));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  c.width = c.height = 0;
  // Paper cells: split into a 6x8 grid; every cell must be mostly pure white.
  const GX = 6, GY = 8;
  const white = new Float32Array(GX * GY), tot = new Float32Array(GX * GY);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4, k = Math.min(GY - 1, (y * GY / h) | 0) * GX + Math.min(GX - 1, (x * GX / w) | 0);
    tot[k]++;
    if (Math.min(d[p], d[p + 1], d[p + 2]) >= 246) white[k]++;
  }
  let all = 0, good = 0;
  for (let k = 0; k < GX * GY; k++) { all += white[k]; if (white[k] / tot[k] >= 0.35) good++; }
  return all / (w * h) >= 0.55 && good >= GX * GY * 0.85;
}

/**
 * Digital pages are often printed in very light gray (lines around 205, the
 * numbers lighter still), which reads as faint and makes the small numbers
 * hard to tell apart. Stretch the gray print so the lines are near black and
 * the paper stays white. Colored print and everything from `stopY` down (the
 * color key) is left alone.
 */
export function deepenLightPrint(canvas, stopY = canvas.height) {
  const W = canvas.width, H = Math.min(canvas.height, Math.max(0, Math.round(stopY)));
  if (!H) return canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const hist = new Uint32Array(256);
  let ink = 0;
  for (let i = 0; i < d.length; i += 4) {
    const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
    if (mx - mn > 45 || mx >= 246) continue;
    hist[mx]++; ink++;
  }
  if (ink < W * H * 0.002) return canvas;
  // How dark the print really is: a dark percentile of the ink pixels.
  let acc = 0, lo = 0;
  for (; lo < 256; lo++) { acc += hist[lo]; if (acc >= ink * 0.03) break; }
  const hi = 246;
  if (lo < 90 || hi - lo < 12) return canvas; // already dark enough
  const map = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) map[v] = v >= hi ? 255 : v <= lo ? 0 : Math.round(((v - lo) / (hi - lo)) ** 1.15 * 255);
  for (let i = 0; i < d.length; i += 4) {
    const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
    if (mx - mn > 45) continue;
    d[i] = map[d[i]]; d[i + 1] = map[d[i + 1]]; d[i + 2] = map[d[i + 2]];
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * Even out shadows and color cast in a photographed page: estimate the paper
 * brightness everywhere (a heavily blurred max filter that ignores the thin
 * lines and small swatches) and divide it out so paper becomes pure white.
 */
export function flattenPaper(canvas) {
  const W = canvas.width, H = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const sw = Math.max(8, Math.round(W / 40)), sh = Math.max(8, Math.round(H / 40));
  const small = document.createElement('canvas');
  small.width = sw; small.height = sh;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(canvas, 0, 0, sw, sh);
  const sImg = sctx.getImageData(0, 0, sw, sh);
  const sd = sImg.data;

  const filt = (fn, r) => {
    for (let c = 0; c < 3; c++) {
      const ch = new Float32Array(sw * sh);
      for (let i = 0; i < ch.length; i++) ch[i] = sd[i * 4 + c];
      const tmp = new Float32Array(sw * sh);
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        let acc = fn === 'max' ? 0 : 0, n = 0;
        for (let k = -r; k <= r; k++) {
          const xx = Math.min(sw - 1, Math.max(0, x + k));
          const v = ch[y * sw + xx];
          if (fn === 'max') acc = Math.max(acc, v); else { acc += v; n++; }
        }
        tmp[y * sw + x] = fn === 'max' ? acc : acc / n;
      }
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        let acc = 0, n = 0;
        for (let k = -r; k <= r; k++) {
          const yy = Math.min(sh - 1, Math.max(0, y + k));
          const v = tmp[yy * sw + x];
          if (fn === 'max') acc = Math.max(acc, v); else { acc += v; n++; }
        }
        sd[(y * sw + x) * 4 + c] = fn === 'max' ? acc : acc / n;
      }
    }
  };
  filt('max', 3);
  filt('avg', 2);
  filt('avg', 2);
  sctx.putImageData(sImg, 0, 0);

  const bg = document.createElement('canvas');
  bg.width = W; bg.height = H;
  const bctx = bg.getContext('2d', { willReadFrequently: true });
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(small, 0, 0, W, H);
  const bd = bctx.getImageData(0, 0, W, H).data;
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  // Paper grain is cleaned later by strengthenPhotoLines (after a blur), so
  // faint line pixels survive here.
  for (let i = 0; i < d.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = ((d[i + c] * 255) / Math.max(40, bd[i + c])) * 1.05; // push paper slightly past white
      d[i + c] = v > 255 ? 255 : v;
    }
  }
  ctx.putImageData(img, 0, 0);
  bg.width = bg.height = 0;
  return canvas;
}

/**
 * Photographed lines come out faint and broken (lens blur, JPEG noise), which
 * makes fills leak. Smooth with a 3x3 box blur so dashes join up, then deepen
 * the gray line pixels. Colored print (the key) is left alone.
 */
export function strengthenPhotoLines(canvas, k = 6) {
  const W = canvas.width, H = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, W, H);
  const s = img.data;
  const src = new Uint8ClampedArray(s);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - 1), y1 = Math.min(H - 1, y + 1);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - 1), x1 = Math.min(W - 1, x + 1);
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy <= y1; yy++) {
        let i = (yy * W + x0) * 4;
        for (let xx = x0; xx <= x1; xx++, i += 4) { r += src[i]; g += src[i + 1]; b += src[i + 2]; n++; }
      }
      r /= n; g /= n; b /= n;
      const o = (y * W + x) * 4;
      if (r + g + b >= 756) { s[o] = s[o + 1] = s[o + 2] = 255; continue; }
      if (Math.max(r, g, b) - Math.min(r, g, b) > 45) { s[o] = r; s[o + 1] = g; s[o + 2] = b; continue; }
      s[o] = 255 - (255 - r) * k;
      s[o + 1] = 255 - (255 - g) * k;
      s[o + 2] = 255 - (255 - b) * k;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * Scanned PDF pages print their lines and numbers as faint dotted gray.
 * Clean that up before coloring: a 3x3 blur joins the dots, then the result
 * is deepened so lines and numbers are solid and dark. Colored print (the
 * key's swatches) is left alone. Returns a new ImageData.
 */
export function cleanScan(img, k = 12, margin = 7) {
  const { width: W, height: H, data: src } = img;
  const out = new ImageData(new Uint8ClampedArray(src), W, H);
  const s = out.data;
  // Local paper brightness: brightest pixel in each 16px block, spread to
  // the neighbouring blocks. Anything within `margin` of it is paper (scan
  // speckle included); only clearly darker pixels count as print.
  const B = 16, bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const bmax = new Uint8Array(bw * bh);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4, v = (src[o] * 77 + src[o + 1] * 150 + src[o + 2] * 29) >> 8;
    const bi = ((y / B) | 0) * bw + ((x / B) | 0);
    if (v > bmax[bi]) bmax[bi] = v;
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
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - 1), y1 = Math.min(H - 1, y + 1);
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (Math.max(src[o], src[o + 1], src[o + 2]) - Math.min(src[o], src[o + 1], src[o + 2]) > 45) continue;
      const x0 = Math.max(0, x - 1), x1 = Math.min(W - 1, x + 1);
      let v = 0, n = 0;
      for (let yy = y0; yy <= y1; yy++) {
        let i = (yy * W + x0) * 4;
        for (let xx = x0; xx <= x1; xx++, i += 4) { v += src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29; n++; }
      }
      v = v / n / 256;
      const ref = paper[((y / B) | 0) * bw + ((x / B) | 0)] - margin;
      s[o] = s[o + 1] = s[o + 2] = v >= ref ? 255 : 255 - (ref - v) * k;
    }
  }
  // Paper speckle would become dark specks (little walls fills stop at).
  // Remove dark blobs too small to be a line or a printed number.
  const N = W * H, maxSpeck = Math.max(6, Math.round(N * 0.000004));
  const seen = new Uint8Array(N), stack = new Int32Array(N), blob = [];
  const dark = (i) => s[i * 4] < 240 && s[i * 4] === s[i * 4 + 1] && s[i * 4] === s[i * 4 + 2];
  for (let i = 0; i < N; i++) {
    if (seen[i] || !dark(i)) continue;
    let sp = 0; stack[sp++] = i; seen[i] = 1; blob.length = 0;
    while (sp) {
      const q = stack[--sp], qx = q % W;
      if (blob.length <= maxSpeck) blob.push(q);
      for (let dy = -W; dy <= W; dy += W) for (let dx = -1; dx <= 1; dx++) {
        const nq = q + dy + dx;
        if (nq < 0 || nq >= N || (dx === -1 && qx === 0) || (dx === 1 && qx === W - 1)) continue;
        if (!seen[nq] && dark(nq)) { seen[nq] = 1; stack[sp++] = nq; }
      }
    }
    if (blob.length <= maxSpeck) for (const q of blob) s[q * 4] = s[q * 4 + 1] = s[q * 4 + 2] = 255;
  }
  return out;
}

/** Load an image File into a canvas, long edge capped at maxEdge. */
export async function fileToCanvas(file, maxEdge = 3200) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const s = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * s);
    c.height = Math.round(img.naturalHeight * s);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function canvasToBlob(canvas, type = 'image/png', quality) {
  return new Promise((resolve, reject) => {
    // (short of memory, iPad may never answer)
    setTimeout(() => reject(new Error('Could not encode image in time')), 20000);
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), type, quality);
  });
}

export async function blobToCanvas(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Small JPEG of a canvas for page grids. */
export async function makeThumb(canvas, width = 320) {
  const s = width / canvas.width;
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.round(canvas.height * s);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  return canvasToBlob(c, 'image/jpeg', 0.8);
}

/** Share of strongly colored pixels in the middle of a page (answer pages are full color). */
export function colorfulShare(img) {
  const { width: W, height: H, data } = img;
  let n = 0, c = 0;
  for (let y = Math.floor(H * 0.1); y < H * 0.85; y += 2) {
    for (let x = Math.floor(W * 0.1); x < W * 0.9; x += 2) {
      const p = (y * W + x) * 4;
      const mx = Math.max(data[p], data[p + 1], data[p + 2]), mn = Math.min(data[p], data[p + 1], data[p + 2]);
      if (mx - mn > 60) c++;
      n++;
    }
  }
  return n ? c / n : 0;
}
