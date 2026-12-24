// Art media for coloring books: markers, watercolor and colored pencil that
// layer like the real thing (each pass darkens what's under it), and
// pattern fills. Everything works on RGBA pixel data of the paint canvas,
// which sits over white paper: unpainted pixels count as white.

const T = 256; // texture tiles repeat every T pixels

function noiseTile(seed, scale, octaves) {
  // smooth value noise, 0..1, tiling
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const out = new Float32Array(T * T);
  let amp = 1, total = 0;
  for (let o = 0; o < octaves; o++) {
    const n = Math.max(2, Math.round(T / scale)); // grid cells across the tile
    const g = new Float32Array(n * n);
    for (let i = 0; i < g.length; i++) g[i] = rnd();
    const cell = T / n;
    for (let y = 0; y < T; y++) {
      const gy = y / cell, y0 = Math.floor(gy) % n, y1 = (y0 + 1) % n, ty = gy - Math.floor(gy);
      const sy = ty * ty * (3 - 2 * ty);
      for (let x = 0; x < T; x++) {
        const gx = x / cell, x0 = Math.floor(gx) % n, x1 = (x0 + 1) % n, tx = gx - Math.floor(gx);
        const sx = tx * tx * (3 - 2 * tx);
        const a = g[y0 * n + x0] + (g[y0 * n + x1] - g[y0 * n + x0]) * sx;
        const b = g[y1 * n + x0] + (g[y1 * n + x1] - g[y1 * n + x0]) * sx;
        out[y * T + x] += (a + (b - a) * sy) * amp;
      }
    }
    total += amp; amp *= 0.5; scale /= 2;
  }
  for (let i = 0; i < out.length; i++) out[i] /= total;
  return out;
}

let tiles = null;
function tex() {
  if (!tiles) {
    tiles = {
      tooth: noiseTile(7, 3, 2),     // paper tooth for pencil: fine
      gran: noiseTile(21, 24, 3),    // watercolor granulation: blotchy
      streak: noiseTile(5, 48, 2),   // marker streaks: soft
      sparkle: noiseTile(99, 2, 1),  // glitter: per-pixel
    };
  }
  return tiles;
}
const at = (t, x, y) => t[((y & (T - 1)) * T) + (x & (T - 1))];

/** How each medium lays down color. */
export const MEDIA = {
  // alcohol marker: crisp edge, even and bold, every pass much darker
  marker: { label: 'Marker', opacity: 0.55, edge: 0.08 },
  // watercolor: pale and see-through, soft bleeding edge, pools darker at the rim
  watercolor: { label: 'Watercolor', opacity: 0.38, edge: 0.45, bleed: 0.18 },
  // colored pencil: grainy, follows the paper's tooth, fills in as you layer
  pencil: { label: 'Pencil', opacity: 0.6, edge: 0.3 },
  // spray: very soft, covers what's under it, builds up slowly
  spray: { label: 'Spray', opacity: 0.4, edge: 1 },
  eraser: { label: 'Eraser', edge: 0.3 },
};

const TILE = 64;

/**
 * One stroke's wet paint. Going back over a spot without lifting adds
 * another layer there (like a real marker), but the brush passing along
 * doesn't stack up on itself: a spot only gets a new layer once the brush
 * has moved well away from it and come back.
 */
export class WetStroke {
  constructor(medium) {
    this.medium = medium;
    this.tiles = new Map();
    this.dist = 0; // how far the brush has traveled
  }

  tile(tx, ty) {
    const k = tx * 65536 + ty;
    let t = this.tiles.get(k);
    if (!t) {
      t = { amt: new Float32Array(TILE * TILE), cur: new Float32Array(TILE * TILE), last: new Float32Array(TILE * TILE).fill(-1e9) };
      this.tiles.set(k, t);
    }
    return t;
  }

  /** Brush from (x0, y0) to (x1, y1), w wide, at this level (0..1). */
  seg(x0, y0, x1, y1, w, level, W, H) {
    const r = w / 2, soft = Math.max(0.75, r * (MEDIA[this.medium]?.edge ?? 0.3));
    const dx = x1 - x0, dy = y1 - y0, len2 = dx * dx + dy * dy, len = Math.sqrt(len2);
    const gap = Math.max(3, 1.6 * r), cloud = this.medium === 'spray';
    const bx0 = Math.max(0, Math.floor(Math.min(x0, x1) - r - 1)), by0 = Math.max(0, Math.floor(Math.min(y0, y1) - r - 1));
    const bx1 = Math.min(W - 1, Math.ceil(Math.max(x0, x1) + r + 1)), by1 = Math.min(H - 1, Math.ceil(Math.max(y0, y1) + r + 1));
    for (let y = by0; y <= by1; y++) {
      const ty = (y / TILE) | 0, oy = (y - ty * TILE) * TILE;
      for (let x = bx0; x <= bx1; x++) {
        const px = x + 0.5 - x0, py = y + 0.5 - y0;
        let t = len2 ? (px * dx + py * dy) / len2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = px - t * dx, ey = py - t * dy, d = Math.sqrt(ex * ex + ey * ey);
        if (d >= r + 0.5) continue;
        let c = (r + 0.5 - d) / soft;
        if (c > 1) c = 1;
        if (cloud) c = c * c * (3 - 2 * c);
        const v = c * level;
        if (v <= 0.002) continue;
        const tl = this.tile((x / TILE) | 0, ty), i = oy + (x - ((x / TILE) | 0) * TILE);
        const here = this.dist + t * len;
        // back over a spot the brush had left: that's a new layer
        if (here - tl.last[i] > gap && tl.cur[i] > 0.02) { tl.amt[i] += tl.cur[i]; tl.cur[i] = 0; }
        if (v > tl.cur[i]) tl.cur[i] = v;
        tl.last[i] = here;
      }
    }
    this.dist += len;
  }

  /** Paint amount (1 = one full layer, 2 = two...) over a rect. */
  read(rx, ry, w, h) {
    const out = new Float32Array(w * h);
    for (let ty = (ry / TILE) | 0; ty * TILE < ry + h; ty++) {
      for (let tx = (rx / TILE) | 0; tx * TILE < rx + w; tx++) {
        const t = this.tiles.get(tx * 65536 + ty);
        if (!t) continue;
        const x0 = Math.max(rx, tx * TILE), x1 = Math.min(rx + w, tx * TILE + TILE);
        const y0 = Math.max(ry, ty * TILE), y1 = Math.min(ry + h, ty * TILE + TILE);
        for (let y = y0; y < y1; y++) {
          const ti = (y - ty * TILE) * TILE - tx * TILE, oi = (y - ry) * w - rx;
          for (let x = x0; x < x1; x++) out[oi + x] = t.amt[ti + x] + t.cur[ti + x];
        }
      }
    }
    return out;
  }
}

/** The gray level a stroke draws its coverage with, for this pen pressure. */
export function strokeLevel(medium, pressure, pen) {
  if (!pen) return medium === 'pencil' ? 0.75 : 1;
  const p = Math.max(0.05, Math.min(1, pressure || 0.5));
  if (medium === 'pencil') return 0.25 + 0.75 * p; // press harder, darker
  if (medium === 'spray') return 0.25 + 0.75 * p;
  if (medium === 'watercolor') return 0.45 + 0.55 * p; // more pigment
  return 0.8 + 0.2 * p; // markers are even
}

/**
 * Lay a stroke down: base (RGBA of the paint before the stroke), cov
 * (0..1 per pixel: how much of the stroke is on it), rgb the color.
 * ox, oy: where the area sits on the page (textures stay put as you layer).
 * paper: [r, g, b] on a drawing page (the paper is part of the paint there):
 *   the eraser brings it back, and on dark paper color covers instead of
 *   darkening, or nothing would show.
 * strength: 0..1, how strong the color goes on.
 * `wet`: the watercolor has settled (edges darken, pigment granulates).
 * Returns new RGBA.
 */
export function layStroke(base, cov, w, h, rgb, medium, ox, oy, wet = false, strength = 1, paper = null) {
  const out = new Uint8ClampedArray(base);
  const t = tex();
  const m = MEDIA[medium] || MEDIA.marker;
  let pool = null;
  if (medium === 'watercolor' && wet) pool = edgePool(cov, w, h);
  const [cr, cg, cb] = rgb;
  const covers = medium === 'spray' || (paper && paper[0] * 0.299 + paper[1] * 0.587 + paper[2] * 0.114 < 120);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const k = cov[i]; // layers of paint here (2 = went over it twice)
    if (k <= 0.003) continue;
    const c = Math.min(1, k), layers = Math.max(1, k);
    const o = i * 4, gx = ox + x, gy = oy + y;
    if (medium === 'eraser') {
      if (paper) { const e = c * strength; for (let q = 0; q < 3; q++) out[o + q] += (paper[q] - out[o + q]) * e; continue; }
      out[o + 3] = Math.round(out[o + 3] * (1 - c * strength));
      continue;
    }
    let a = m.opacity * c * strength;
    if (medium === 'marker') a *= 0.93 + 0.14 * at(t.streak, gx, gy);
    else if (medium === 'pencil') {
      // the pencil catches the tops of the paper's tooth; more layers fill the dips
      const tooth = at(t.tooth, gx, gy), ck = Math.min(2, k);
      a *= Math.max(0, Math.min(1, (tooth - (1 - ck) * 0.55) * 2.2));
    } else if (medium === 'watercolor') {
      a *= 0.7 + 0.6 * at(t.gran, gx, gy);
      if (pool) a = Math.min(1, a + pool[i] * 0.6);
    }
    if (a <= 0) continue;
    a = Math.min(1, a);
    // multiply onto what's there (white paper where nothing is): each layer darkens
    const painted = out[o + 3] / 255;
    const br = 255 + (out[o] - 255) * painted, bg = 255 + (out[o + 1] - 255) * painted, bb = 255 + (out[o + 2] - 255) * painted;
    if (covers) {
      const s = 1 - Math.pow(1 - a, layers);
      out[o] = br + (cr - br) * s; out[o + 1] = bg + (cg - bg) * s; out[o + 2] = bb + (cb - bb) * s; out[o + 3] = 255;
      continue;
    }
    const f = (v) => (layers > 1 ? Math.pow(1 - a + (a * v) / 255, layers) : 1 - a + (a * v) / 255);
    out[o] = br * f(cr);
    out[o + 1] = bg * f(cg);
    out[o + 2] = bb * f(cb);
    out[o + 3] = 255;
  }
  return out;
}

/** Watercolor pigment gathers at the wet edge: high just inside the stroke's edge. */
function edgePool(cov, w, h) {
  const r = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  const near = boxBlur(cov, w, h, r);
  const pool = new Float32Array(w * h);
  for (let i = 0; i < pool.length; i++) if (cov[i] > 0.05) pool[i] = Math.max(0, Math.min(1, cov[i]) - Math.min(1, near[i])) * 2.2;
  return pool;
}

/**
 * Blend: a clean finger dragged through the color. It carries some of what
 * it touched and leaves it further on. d: RGBA of the area at (ox, oy), w
 * wide, changed in place; stamps: [{ x, y, r, k }] in page pixels, close
 * together; load: what the finger carries (pass the same one all stroke);
 * inside(x, y): may this pixel change?
 */
export function smudge(d, w, h, ox, oy, stamps, load, inside) {
  for (const { x, y, r, k } of stamps) {
    const R = Math.ceil(r), n = 2 * R + 1;
    if (load.n !== n) { load.n = n; load.c = null; }
    const cx = Math.round(x), cy = Math.round(y), fresh = !load.c;
    const c = load.c || (load.c = new Float32Array(n * n * 4));
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const gx = cx - R + i, gy = cy - R + j, dist = Math.hypot(i - R, j - R);
      const o = ((gy - oy) * w + gx - ox) * 4, q = (j * n + i) * 4;
      if (dist > r || gx < ox || gy < oy || gx >= ox + w || gy >= oy + h || !inside(gx, gy)) { if (fresh) c[q] = c[q + 1] = c[q + 2] = c[q + 3] = 0; continue; }
      const al = d[o + 3] / 255, p0 = d[o] * al, p1 = d[o + 1] * al, p2 = d[o + 2] * al, p3 = d[o + 3];
      if (fresh) { c[q] = p0; c[q + 1] = p1; c[q + 2] = p2; c[q + 3] = p3; continue; }
      const edge = Math.min(1, (r - dist) / Math.max(1, r * 0.5)), t = k * edge;
      const n0 = p0 + (c[q] - p0) * t, n1 = p1 + (c[q + 1] - p1) * t, n2 = p2 + (c[q + 2] - p2) * t, n3 = p3 + (c[q + 3] - p3) * t;
      // the finger picks up a little of what's here
      c[q] += (p0 - c[q]) * 0.12; c[q + 1] += (p1 - c[q + 1]) * 0.12; c[q + 2] += (p2 - c[q + 2]) * 0.12; c[q + 3] += (p3 - c[q + 3]) * 0.12;
      if (n3 < 3) { d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; continue; }
      d[o] = Math.round((n0 * 255) / n3); d[o + 1] = Math.round((n1 * 255) / n3); d[o + 2] = Math.round((n2 * 255) / n3); d[o + 3] = Math.round(n3);
    }
  }
}

export function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let s = 0;
    const row = y * w;
    for (let x = -r; x <= r; x++) s += src[row + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = s / n;
      s += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  const col = new Float32Array(w);
  for (let y = -r; y <= r; y++) { const row = Math.min(h - 1, Math.max(0, y)) * w; for (let x = 0; x < w; x++) col[x] += tmp[row + x]; }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) out[row + x] = col[x] / n;
    const add = Math.min(h - 1, y + r + 1) * w, sub = Math.max(0, y - r) * w;
    for (let x = 0; x < w; x++) col[x] += tmp[add + x] - tmp[sub + x];
  }
  return out;
}

// ------------------------------------------------------------- patterns

export const PATTERNS = [
  { id: 'dots', label: 'Dots' },
  { id: 'stripes', label: 'Stripes' },
  { id: 'hearts', label: 'Hearts' },
  { id: 'stars', label: 'Stars' },
  { id: 'checks', label: 'Checks' },
  { id: 'glitter', label: 'Glitter' },
  { id: 'fade', label: 'Fade' },
];

const mixRgb = (c, k, to) => c.map((v) => Math.round(v + (to - v) * k));

/**
 * The color of pattern `kind` in color rgb at page pixel (x, y). size: the
 * pattern's step in pixels; box: the shape's box (for the fade).
 */
export function patternColor(kind, rgb, x, y, size, box) {
  const light = mixRgb(rgb, 0.55, 255), dark = mixRgb(rgb, 0.35, 0);
  const s = size, u = ((x % s) + s) % s / s, v = ((y % s) + s) % s / s;
  switch (kind) {
    case 'dots': {
      // rows offset by half a step, like real polka dots
      const row = Math.floor(y / s) & 1;
      const uu = (((x + (row ? s / 2 : 0)) % s) + s) % s / s;
      return Math.hypot(uu - 0.5, v - 0.5) < 0.22 ? light : rgb;
    }
    case 'stripes': return (((x + y) % s) + s) % s < s * 0.5 ? rgb : light;
    case 'checks': return ((Math.floor(x / s) + Math.floor(y / s)) & 1) ? rgb : light;
    case 'hearts': {
      // a heart centred in each cell
      const px = (u - 0.5) * 2.6, py = (0.45 - v) * 2.6;
      const q = px * px + py * py - 1;
      return q * q * q - px * px * py * py * py < 0 ? light : rgb;
    }
    case 'stars': {
      const px = u - 0.5, py = v - 0.5, r = Math.hypot(px, py), a = Math.atan2(py, px);
      const edge = 0.16 + 0.1 * Math.cos(5 * (a + Math.PI / 2));
      return r < edge ? light : rgb;
    }
    case 'glitter': {
      const t = tex().sparkle, n = at(t, x, y), m = at(t, x * 7 + 3, y * 5 + 1);
      if (n > 0.86) return mixRgb(rgb, 0.85, 255);
      if (m > 0.8) return mixRgb(rgb, 0.4, 255);
      if (n < 0.14) return dark;
      return rgb;
    }
    case 'fade': {
      const k = box ? (y - box.y) / Math.max(1, box.h) : v;
      return mixRgb(rgb, 0.65 * (1 - k), 255);
    }
    default: return rgb;
  }
}
