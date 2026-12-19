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
  marker: { label: 'Marker', opacity: 0.62 },
  watercolor: { label: 'Watercolor', opacity: 0.42 },
  pencil: { label: 'Pencil', opacity: 0.6 },
  eraser: { label: 'Eraser' },
};

/** The gray level a stroke draws its coverage with, for this pen pressure. */
export function strokeLevel(medium, pressure, pen) {
  if (!pen) return medium === 'pencil' ? 0.75 : 1;
  const p = Math.max(0.05, Math.min(1, pressure || 0.5));
  if (medium === 'pencil') return 0.25 + 0.75 * p; // press harder, darker
  if (medium === 'watercolor') return 0.45 + 0.55 * p; // more pigment
  return 0.8 + 0.2 * p; // markers are even
}

/**
 * Lay a stroke down: base (RGBA of the paint before the stroke), cov
 * (0..1 per pixel: how much of the stroke is on it), rgb the color.
 * ox, oy: where the area sits on the page (textures stay put as you layer).
 * `wet`: the watercolor has settled (edges darken, pigment granulates).
 * Returns new RGBA.
 */
export function layStroke(base, cov, w, h, rgb, medium, ox, oy, wet = false) {
  const out = new Uint8ClampedArray(base);
  const t = tex();
  const m = MEDIA[medium] || MEDIA.marker;
  let pool = null;
  if (medium === 'watercolor' && wet) pool = edgePool(cov, w, h);
  const [cr, cg, cb] = rgb;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    let c = cov[i];
    if (c <= 0.003) continue;
    const o = i * 4, gx = ox + x, gy = oy + y;
    if (medium === 'eraser') {
      out[o + 3] = Math.round(out[o + 3] * (1 - Math.min(1, c)));
      continue;
    }
    let a = m.opacity * c;
    if (medium === 'marker') a *= 0.94 + 0.12 * at(t.streak, gx, gy);
    else if (medium === 'pencil') {
      // the pencil catches the tops of the paper's tooth
      const tooth = at(t.tooth, gx, gy);
      a *= Math.max(0, Math.min(1, (tooth - (1 - c) * 0.55) * 2.2));
    } else if (medium === 'watercolor') {
      a *= 0.8 + 0.45 * at(t.gran, gx, gy);
      if (pool) a = Math.min(1, a + pool[i] * 0.5);
    }
    if (a <= 0) continue;
    a = Math.min(1, a);
    // multiply onto what's there (white paper where nothing is): each layer darkens
    const painted = out[o + 3] / 255;
    const br = 255 + (out[o] - 255) * painted, bg = 255 + (out[o + 1] - 255) * painted, bb = 255 + (out[o + 2] - 255) * painted;
    out[o] = br * (1 - a + (a * cr) / 255);
    out[o + 1] = bg * (1 - a + (a * cg) / 255);
    out[o + 2] = bb * (1 - a + (a * cb) / 255);
    out[o + 3] = 255;
  }
  return out;
}

/** Watercolor pigment gathers at the wet edge: high just inside the stroke's edge. */
function edgePool(cov, w, h) {
  const r = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  const near = boxBlur(cov, w, h, r);
  const pool = new Float32Array(w * h);
  for (let i = 0; i < pool.length; i++) if (cov[i] > 0.05) pool[i] = Math.max(0, cov[i] - near[i]) * 2.2;
  return pool;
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
