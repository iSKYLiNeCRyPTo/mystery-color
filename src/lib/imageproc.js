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
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = 0; y <= Math.min(r, h - 1); y++) count += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      b[y * w + x] = count > 0 ? 1 : 0;
      const add = y + r + 1, sub = y - r;
      if (add < h) count += tmp[add * w + x];
      if (sub >= 0) count -= tmp[sub * w + x];
    }
  }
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
export function detectLegend(img, tolerant = false, frame = null, info = null) {
  // frame: { top, height } when img is only a strip of a taller page
  // info: optional object that receives { y, med, runs } of the key row found
  const { width: W, data } = img;
  const top = frame ? frame.top : 0;
  const H = frame ? frame.height : img.height;
  const thr = tolerant ? 236 : 244;
  const stdMax = tolerant ? 22 : 10;
  const minW = 0.012 * W, maxW = 0.08 * W;
  const y0 = Math.max(0, Math.floor(H * 0.88) - top), y1 = Math.min(img.height - 3, Math.floor(H * 0.995) - 3 - top);
  const nw = new Uint8Array(W);
  let best = { score: 0, runs: null };

  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < W; x++) {
      let ok = 1;
      for (let r = 0; r < 3; r++) {
        const i = ((y + r) * W + x) * 4;
        if (data[i] + data[i + 1] + data[i + 2] >= thr * 3) { ok = 0; break; }
      }
      nw[x] = ok;
    }
    let good = [];
    let x = 0;
    while (x < W) {
      if (!nw[x]) { x++; continue; }
      const s = x;
      while (x < W && nw[x]) x++;
      const e = x, w = e - s;
      if (w < minW || w > maxW) continue;
      const st = runStats(data, W, y, s, e);
      if (st.maxStd > stdMax) continue;
      good.push({ s, e, color: st.mean });
    }
    if (good.length < 3) continue;
    const widths = good.map((g) => g.e - g.s).sort((a, b) => a - b);
    const med = widths[widths.length >> 1];
    good = good.filter((g) => g.e - g.s >= 0.75 * med && g.e - g.s <= 1.33 * med);
    if (good.length < 3) continue;
    const score = good.reduce((a, g) => a + g.e - g.s, 0);
    if (score > best.score) best = { score, runs: good, y, med };
  }
  if (!best.runs) return [];

  // Second pass on the winning row with relaxed rules, to pick up swatches
  // that are very light, very dark or have print texture.
  const { y, med } = best;
  const lthr = (thr + 6) * 3;
  for (let x = 0; x < W; x++) {
    let ok = 1;
    for (let r = 0; r < 3; r++) {
      const i = ((y + r) * W + x) * 4;
      if (data[i] + data[i + 1] + data[i + 2] >= lthr) { ok = 0; break; }
    }
    nw[x] = ok;
  }
  const relaxed = [];
  let x = 0;
  while (x < W) {
    if (!nw[x]) { x++; continue; }
    const s = x;
    while (x < W && nw[x]) x++;
    const e = x, w = e - s;
    if (w < 0.75 * med || w > 1.33 * med) continue;
    const st = runStats(data, W, y, s, e);
    if (st.maxStd > stdMax * 3) continue;
    relaxed.push({ s, e, color: st.mean });
  }
  const runs = relaxed.length >= best.runs.length ? relaxed : best.runs;
  if (info) Object.assign(info, { y: y + top, med, runs });
  return runs.map((g) => rgbToHex(...g.color));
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
