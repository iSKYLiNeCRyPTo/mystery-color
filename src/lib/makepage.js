// Turns any picture into a color by number page: picks the colors, flattens
// the picture to them, merges shapes too small to hold a number, and traces
// the outlines as smooth curves. No DOM here: it runs in a worker.

export const PAGE_EDGE = 2400; // long edge of the finished page
const FINE_PAGE = 2800;        // ...of one with very small shapes or squares
export const WORK_EDGE = 800;  // the picture is worked on at this size
export const FINE_EDGE = 1200; // ...or at this one, where small things matter
export const DETAIL = {
  // r: smallest room for a number (page pixels); soft: how much shading is ironed out
  low: { r: 34, soft: 15, rounds: 4, vote: 4 },
  medium: { r: 22, soft: 11, rounds: 3, vote: 3 },
  high: { r: 14, soft: 8, rounds: 2, vote: 2 },
  max: { r: 8, soft: 5, rounds: 1, vote: 1 }, // (on the finer copy of the picture)
};
export const SQUARES = [20, 30, 40, 50, 70, 100, 150, 200]; // pixel and dot pages: how many along the long side
const LOOK_ALIKE = 9; // colors closer than this can't be told apart on the bar
const GRID_ALIKE = 6; // (squares show shading with close colors, and carry numbers)

// ---------------------------------------------------------------- color

const lin = new Float32Array(256);
for (let i = 0; i < 256; i++) { const c = i / 255; lin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
const cube = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

export function toLab(r, g, b) {
  const R = lin[r], G = lin[g], B = lin[b];
  const x = cube((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), y = cube(0.2126 * R + 0.7152 * G + 0.0722 * B), z = cube((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hexOf = (r, g, b) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** Iron out shading and grain but keep edges (a bilateral filter, repeated). */
function soften(lab, w, h, soft, rounds) {
  let src = lab, out = new Float32Array(lab.length);
  const R = 3, near = [];
  for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) if (x * x + y * y <= R * R + 1) near.push([x, y, Math.exp(-(x * x + y * y) / 9)]);
  const steps = 256, reach = 9 * soft * soft, fall = new Float32Array(steps + 1);
  for (let i = 0; i <= steps; i++) fall[i] = Math.exp(-((i / steps) * reach) / (2 * soft * soft));
  for (let k = 0; k < rounds; k++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3, l = src[i], a = src[i + 1], b = src[i + 2];
      let sl = 0, sa = 0, sb = 0, sw = 0;
      for (let q = 0; q < near.length; q++) {
        const n = near[q], X = x + n[0], Y = y + n[1];
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const j = (Y * w + X) * 3, e = (src[j] - l) ** 2 + (src[j + 1] - a) ** 2 + (src[j + 2] - b) ** 2;
        if (e >= reach) continue;
        const t = n[2] * fall[(e / reach * steps) | 0];
        sl += src[j] * t; sa += src[j + 1] * t; sb += src[j + 2] * t; sw += t;
      }
      out[i] = sl / sw; out[i + 1] = sa / sw; out[i + 2] = sb / sw;
    }
    const t = src === lab ? new Float32Array(lab.length) : src;
    src = out; out = t;
  }
  return src;
}

/** The k colors that describe the picture best, all clearly different. Returns Lab centers. */
function pickColors(lab, k, alike = LOOK_ALIKE, weight = null) {
  // the picture's colors, counted in small boxes; small vivid spots weigh
  // more than their size (eyes, a flower), or big skies would take them all
  const bins = new Map();
  for (let i = 0; i < lab.length; i += 3) {
    const key = ((lab[i] / 3) | 0) * 1e6 + (((lab[i + 1] + 130) / 4) | 0) * 1e3 + (((lab[i + 2] + 130) / 4) | 0);
    let b = bins.get(key);
    if (!b) bins.set(key, (b = [0, 0, 0, 0]));
    const t = weight ? weight[i / 3] : 1;
    b[0] += lab[i] * t; b[1] += lab[i + 1] * t; b[2] += lab[i + 2] * t; b[3] += t;
  }
  const total = lab.length / 3, pts = [];
  for (const b of bins.values()) if (b[3] > total * 2e-5) pts.push([b[0] / b[3], b[1] / b[3], b[2] / b[3], b[3] ** 0.7]);
  let cs = [pts.reduce((a, b) => (b[3] > a[3] ? b : a)).slice(0, 3)];
  const dist = pts.map((p) => d2(p, cs[0]));
  while (cs.length < Math.min(k + 10, pts.length)) {
    let bi = -1, bv = 0;
    for (let i = 0; i < pts.length; i++) { const v = dist[i] * pts[i][3]; if (v > bv) { bv = v; bi = i; } }
    if (bi < 0) break;
    cs.push(pts[bi].slice(0, 3));
    for (let i = 0; i < pts.length; i++) dist[i] = Math.min(dist[i], d2(pts[i], cs[cs.length - 1]));
  }
  let ws = [];
  const settle = (rounds) => {
    for (let r = 0; r < rounds; r++) {
      const s = cs.map(() => [0, 0, 0, 0]);
      for (const p of pts) {
        let b = 0, bd = Infinity;
        for (let c = 0; c < cs.length; c++) { const d = d2(p, cs[c]); if (d < bd) { bd = d; b = c; } }
        for (let q = 0; q < 3; q++) s[b][q] += p[q] * p[3];
        s[b][3] += p[3];
      }
      const kept = s.filter((x) => x[3] > 0);
      cs = kept.map((x) => [x[0] / x[3], x[1] / x[3], x[2] / x[3]]);
      ws = kept.map((x) => x[3]);
    }
  };
  settle(12);
  // join the two that matter least apart, until there are k and none look alike
  for (;;) {
    let best = null, like = null;
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
      const d = d2(cs[i], cs[j]), v = d * ((ws[i] * ws[j]) / (ws[i] + ws[j]));
      if (!best || v < best[2]) best = [i, j, v];
      if (d < alike ** 2 && (!like || d < like[2])) like = [i, j, d];
    }
    const m = like || (cs.length > k ? best : null);
    if (!m || cs.length < 3) break;
    const [i, j] = m, t = ws[i] + ws[j];
    cs[i] = cs[i].map((v, q) => (v * ws[i] + cs[j][q] * ws[j]) / t);
    ws[i] = t;
    cs.splice(j, 1); ws.splice(j, 1);
  }
  settle(4);
  return cs;
}

// ---------------------------------------------------------------- shapes

function nearestColors(lab, cs) {
  const out = new Uint8Array(lab.length / 3);
  for (let i = 0, p = 0; i < out.length; i++, p += 3) {
    let b = 0, bd = Infinity;
    for (let c = 0; c < cs.length; c++) {
      const q = cs[c], d = (lab[p] - q[0]) ** 2 + (lab[p + 1] - q[1]) ** 2 + (lab[p + 2] - q[2]) ** 2;
      if (d < bd) { bd = d; b = c; }
    }
    out[i] = b;
  }
  return out;
}

/** Each pixel takes the color most of its neighbourhood has: frayed edges and specks go. */
function vote(L, w, h, r, k) {
  const out = new Uint8Array(L.length), n = new Int32Array(k);
  for (let y = 0; y < h; y++) {
    n.fill(0);
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    const col = (x, s) => { if (x >= 0 && x < w) for (let Y = y0; Y <= y1; Y++) n[L[Y * w + x]] += s; };
    for (let x = 0; x < r; x++) col(x, 1);
    for (let x = 0; x < w; x++) {
      col(x + r, 1);
      let b = L[y * w + x];
      for (let c = 0; c < k; c++) if (n[c] > n[b]) b = c;
      out[y * w + x] = b;
      col(x - r, -1);
    }
  }
  return out;
}

/** Connected shapes of one color: { id (per pixel), list: [{ c, area, r, at }] }; r: room for a number, at: its roomiest pixel. */
function shapesOf(L, w, h) {
  const N = w * h, id = new Int32Array(N).fill(-1), stack = new Int32Array(N), list = [];
  for (let s = 0; s < N; s++) {
    if (id[s] >= 0) continue;
    const me = list.length, c = L[s];
    let top = 0, area = 0;
    stack[top++] = s; id[s] = me;
    while (top) {
      const i = stack[--top], x = i % w;
      area++;
      if (x > 0 && id[i - 1] < 0 && L[i - 1] === c) { id[i - 1] = me; stack[top++] = i - 1; }
      if (x < w - 1 && id[i + 1] < 0 && L[i + 1] === c) { id[i + 1] = me; stack[top++] = i + 1; }
      if (i >= w && id[i - w] < 0 && L[i - w] === c) { id[i - w] = me; stack[top++] = i - w; }
      if (i < N - w && id[i + w] < 0 && L[i + w] === c) { id[i + w] = me; stack[top++] = i + w; }
    }
    list.push({ c, area, r: 0, at: s });
  }
  // how far each pixel is from its shape's edge
  const d = new Float32Array(N), D = Math.SQRT2;
  const step = (i, j, v) => { const t = id[j] === id[i] ? d[j] + v : 0.5 * v; if (t < d[i]) d[i] = t; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    d[i] = Math.min(x, y, w - 1 - x, h - 1 - y) + 0.5;
    if (x > 0) step(i, i - 1, 1);
    if (y > 0) { step(i, i - w, 1); if (x > 0) step(i, i - w - 1, D); if (x < w - 1) step(i, i - w + 1, D); }
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (x < w - 1) step(i, i + 1, 1);
    if (y < h - 1) { step(i, i + w, 1); if (x < w - 1) step(i, i + w + 1, D); if (x > 0) step(i, i + w - 1, D); }
    const S = list[id[i]];
    if (d[i] > S.r) { S.r = d[i]; S.at = i; }
  }
  return { id, list, d };
}

/**
 * Where the numbers go: one in every roomy part of a shape. Parts that hang
 * together only by a narrow neck (under 2 x neck wide) look like shapes of
 * their own, so each gets the number.
 */
function numberSpots(L, w, h, d, neck, minR, list) {
  const N = w * h, seen = new Uint8Array(N), stack = new Int32Array(N), out = [];
  const main = new Set(list.map((s) => s.at));
  for (let s = 0; s < N; s++) {
    if (seen[s] || d[s] <= neck || L[s] === 255) continue;
    let top = 0, at = s, own = false;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const i = stack[--top], x = i % w;
      if (d[i] > d[at]) at = i;
      if (main.has(i)) own = true;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j >= 0 && j < N && !seen[j] && L[j] === L[s] && d[j] > neck) { seen[j] = 1; stack[top++] = j; }
      }
    }
    if (own || d[at] >= minR) out.push({ c: L[s], r: d[at], at });
  }
  return out;
}

/** Shapes without room for a number join the neighbour most like them. Changes L. */
function joinSmall(L, w, h, cs, minR) {
  const minArea = Math.PI * minR * minR * 1.5;
  for (let pass = 0; pass < 14; pass++) {
    const { id, list } = shapesOf(L, w, h);
    const small = list.map((s) => s.r < minR || s.area < minArea);
    if (!small.some(Boolean) || list.length < 2) return;
    const touch = new Map();
    const add = (a, b) => { if (!small[a]) return; let m = touch.get(a); if (!m) touch.set(a, (m = new Map())); m.set(b, (m.get(b) || 0) + 1); };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, a = id[i];
      if (x < w - 1 && id[i + 1] !== a) { add(a, id[i + 1]); add(id[i + 1], a); }
      if (y < h - 1 && id[i + w] !== a) { add(a, id[i + w]); add(id[i + w], a); }
    }
    const now = list.map((s) => s.c);
    const order = [...touch.keys()].sort((a, b) => list[a].area - list[b].area);
    for (const a of order) {
      let best = -1, bv = -1;
      for (const [b, n] of touch.get(a)) {
        const v = n / (6 + Math.sqrt(d2(cs[list[a].c], cs[now[b]]))) * (small[b] ? 0.5 : 1);
        if (v > bv) { bv = v; best = b; }
      }
      now[a] = now[best];
    }
    for (let i = 0; i < L.length; i++) L[i] = now[id[i]];
  }
}

// ---------------------------------------------------------------- outlines

/**
 * The edges between shapes as smooth curves, each drawn once. Points are at
 * pixel corners; where three shapes meet (or an edge meets the frame) the
 * curves share that very point. Returns { coords, starts } in page pixels.
 */
function outlines(L, w, h, scale, inset) {
  const cw = w + 1, at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 255 : L[y * w + x]);
  // which of its 4 edges each corner has: 1 right, 2 down, 4 left, 8 up
  const e = new Uint8Array(cw * (h + 1));
  for (let y = 0; y <= h; y++) for (let x = 0; x <= w; x++) {
    const a = at(x - 1, y - 1), b = at(x, y - 1), c = at(x - 1, y), d = at(x, y);
    e[y * cw + x] = (b !== d ? 1 : 0) | (c !== d ? 2 : 0) | (a !== c ? 4 : 0) | (a !== b ? 8 : 0);
  }
  const move = { 1: 1, 2: cw, 4: -1, 8: -cw }, back = { 1: 4, 2: 8, 4: 1, 8: 2 };
  const plain = (m) => (m & (m - 1)) && !((m & (m - 1)) & ((m & (m - 1)) - 1)); // exactly two edges
  const left = e.slice(), chains = [];
  const follow = (start, dir) => {
    const pts = [start];
    let i = start, d = dir;
    for (;;) {
      left[i] &= ~d;
      i += move[d];
      left[i] &= ~back[d];
      pts.push(i);
      if (i === start || !plain(e[i]) || !left[i]) break;
      d = left[i];
    }
    chains.push(pts);
  };
  const corner = (i) => { const x = i % cw, y = (i / cw) | 0; return (x === 0 || x === w) && (y === 0 || y === h); };
  for (let i = 0; i < e.length; i++) if (e[i] && !plain(e[i])) for (const d of [1, 2, 4, 8]) if (left[i] & d) follow(i, d);
  for (let i = 0; i < e.length; i++) if (left[i] && corner(i)) for (const d of [1, 2]) if (left[i] & d) follow(i, d);
  for (let i = 0; i < e.length; i++) while (left[i]) follow(i, left[i] & -left[i]);

  const coords = [], starts = [0];
  const W = w * scale - inset, H = h * scale - inset;
  for (const c of chains) {
    let p = c.map((i) => [i % cw, (i / cw) | 0]);
    const loop = c[0] === c[c.length - 1];
    const frame = p.every(([x]) => x === 0) || p.every(([x]) => x === w) || p.every(([, y]) => y === 0) || p.every(([, y]) => y === h) || (loop && p.some(([x, y]) => x === 0 && y === 0));
    if (!frame) {
      // the stairs of the pixels, rounded off
      for (let k = 0; k < 7; k++) {
        const n = p.length;
        const q = p.map((v, i) => {
          if (!loop && (i === 0 || i === n - 1)) return v;
          const a = p[i === 0 ? n - 2 : i - 1], b = p[i === n - 1 ? 1 : i + 1];
          return [(a[0] + 2 * v[0] + b[0]) / 4, (a[1] + 2 * v[1] + b[1]) / 4];
        });
        p = q;
      }
    }
    p = thin(p, frame ? 0.01 : 0.12);
    for (const [x, y] of p) coords.push(Math.min(W, Math.max(inset, x * scale)), Math.min(H, Math.max(inset, y * scale)));
    starts.push(coords.length / 2);
  }
  return { coords: Float32Array.from(coords), starts: Uint32Array.from(starts) };
}

/** Drop points that lie (nearly) on the line between their neighbours. */
function thin(p, tol) {
  const keep = new Uint8Array(p.length), todo = [];
  keep[0] = keep[p.length - 1] = 1;
  const n = p.length - 1;
  if (n > 3 && p[0][0] === p[n][0] && p[0][1] === p[n][1]) { const m = n >> 1; keep[m] = 1; todo.push([0, m], [m, n]); } else todo.push([0, n]);
  while (todo.length) {
    const [a, b] = todo.pop();
    const [x0, y0] = p[a], dx = p[b][0] - x0, dy = p[b][1] - y0, len = Math.hypot(dx, dy) || 1;
    let far = 0, at = -1;
    for (let i = a + 1; i < b; i++) { const d = Math.abs((p[i][0] - x0) * dy - (p[i][1] - y0) * dx) / len; if (d > far) { far = d; at = i; } }
    if (at > 0 && far > tol) { keep[at] = 1; todo.push([a, at], [at, b]); }
  }
  return p.filter((_, i) => keep[i]);
}

// ---------------------------------------------------------------- pixels

/** Thinner lines around small squares (size in page pixels), so the colors aren't lost between them. */
const lineFor = (size) => Math.max(2, Math.min(3, size * 0.055));

/** Averages of src (ch values a pixel, w x h) over (2r+1)-wide boxes, twice: a soft blur. */
function blur(src, w, h, ch, r) {
  let a = src;
  for (let pass = 0; pass < 2; pass++) for (const across of [true, false]) {
    const b = new Float32Array(a.length), len = across ? w : h, lines = across ? h : w, step = (across ? 1 : w) * ch, skip = (across ? w : 1) * ch;
    for (let l = 0; l < lines; l++) for (let q = 0; q < ch; q++) {
      const o = l * skip + q;
      let s = 0, n = 0;
      for (let i = 0; i < Math.min(r, len); i++) { s += a[o + i * step]; n++; }
      for (let i = 0; i < len; i++) {
        if (i + r < len) { s += a[o + (i + r) * step]; n++; }
        if (i - r - 1 >= 0) { s -= a[o + (i - r - 1) * step]; n--; }
        b[o + i * step] = s / n;
      }
    }
    a = b;
  }
  return a;
}

/** A dim or washed-out picture (rgba) with its light and dark pulled apart; a good one comes back as it is. */
function evenOut(data) {
  const count = new Uint32Array(256), n = data.length / 4;
  for (let p = 0; p < data.length; p += 4) count[(data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0]++;
  const at = (share) => { let s = 0, v = 0; while (v < 255 && (s += count[v]) < n * share) v++; return v; };
  const lo = at(0.01), hi = at(0.99), gain = Math.min(2.8, 195 / Math.max(1, hi - lo));
  if (gain <= 1.08) return data;
  const out = new Uint8ClampedArray(data), base = Math.min(lo, 22);
  for (let p = 0; p < data.length; p += 4) for (let q = 0; q < 3; q++) out[p + q] = (data[p + q] - lo) * gain + base;
  return out;
}

/** The lowest and highest of src within r pixels (on a coarse grid: close enough, and quick). */
function range(src, w, h, r) {
  const g = Math.max(1, r >> 1), cw = Math.ceil(w / g), ch = Math.ceil(h / g), lo = new Float32Array(cw * ch).fill(Infinity), hi = new Float32Array(cw * ch).fill(-Infinity);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const j = ((y / g) | 0) * cw + ((x / g) | 0), v = src[y * w + x]; if (v < lo[j]) lo[j] = v; if (v > hi[j]) hi[j] = v; }
  const L2 = new Float32Array(lo.length), H2 = new Float32Array(lo.length);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
    let a = Infinity, b = -Infinity;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= cw || Y >= ch) continue; const j = Y * cw + X; if (lo[j] < a) a = lo[j]; if (hi[j] > b) b = hi[j]; }
    L2[y * cw + x] = a; H2[y * cw + x] = b;
  }
  return (x, y) => { const j = ((y / g) | 0) * cw + ((x / g) | 0); return [L2[j], H2[j]]; };
}

/**
 * A photo ready to become squares `size` pixels wide: light and dark that
 * differ from what's around them (eyes in dark fur, a nose on a pale face)
 * are brought out, and grain smaller than a square is calmed. Never lighter
 * than the lightest thing close by, or a pale glow would ring dark shapes.
 * Returns { lab, weight }: weight says how much each pixel matters when the
 * colors are picked, more where there's something to see.
 */
function bringOut(lab, w, h, size) {
  const n = w * h, calm = blur(lab, w, h, 3, Math.max(1, Math.round(size / 8)));
  const around = blur(calm, w, h, 3, Math.max(6, Math.round(size * 2.5))), out = new Float32Array(lab.length), weight = new Float32Array(n);
  const light = new Float32Array(n);
  for (let i = 0; i < n; i++) light[i] = calm[i * 3];
  const limits = range(light, w, h, Math.max(4, Math.round(size * 1.5)));
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const d = calm[p] - around[p], [lo, hi] = limits(i % w, (i / w) | 0);
    out[p] = Math.max(0, lo - 10, Math.min(100, hi, calm[p] + 0.85 * d));
    for (let q = 1; q < 3; q++) out[p + q] = calm[p + q] + 0.15 * (calm[p + q] - around[p + q]);
    weight[i] = 1 + Math.min(4, Math.sqrt(d * d + (calm[p + 1] - around[p + 1]) ** 2 + (calm[p + 2] - around[p + 2]) ** 2) / 6);
  }
  return { lab: out, weight };
}

/**
 * The color of each cell. of: each pixel's cell (or -1), near(i): the cells
 * around cell i. Not simply the color most of it has, which loses whatever is
 * smaller than a cell: among the colors that cover a fair part of it, the one
 * closest to its average pushed away from its neighbours' average.
 */
function cellColors(lab, L, cs, of, count, near) {
  const k = cs.length, n = new Uint32Array(count * k), sum = new Float64Array(count * 4), grid = new Uint8Array(count);
  for (let i = 0, p = 0; i < L.length; i++, p += 3) {
    const c = of[i];
    if (c < 0) continue;
    n[c * k + L[i]]++;
    for (let q = 0; q < 3; q++) sum[c * 4 + q] += lab[p + q];
    sum[c * 4 + 3]++;
  }
  const mean = (c, q) => sum[c * 4 + q] / (sum[c * 4 + 3] || 1);
  for (let c = 0; c < count; c++) {
    const ns = near(c), want = [0, 1, 2].map((q) => {
      const m = mean(c, q);
      let s = 0, lo = m, hi = m;
      for (const j of ns) { const v = mean(j, q); s += v; if (v < lo) lo = v; if (v > hi) hi = v; }
      return ns.length ? Math.max(lo - 9, Math.min(hi, m + (m - s / ns.length))) : m;
    });
    let best = 0, bd = Infinity;
    for (let j = 0; j < k; j++) {
      const share = n[c * k + j] / (sum[c * 4 + 3] || 1);
      if (share < 0.18) continue;
      const d = Math.sqrt(d2(cs[j], want)) - 14 * share; // (between two that fit, the one there's more of)
      if (d < bd) { bd = d; best = j; }
    }
    if (bd === Infinity) for (let j = 1; j < k; j++) if (n[c * k + j] > n[c * k + best]) best = j;
    grid[c] = best;
  }
  return grid;
}

/** The squares over a picture w x h, `cells` along the long side: { cols, rows, of (per pixel), near }. */
function squares(w, h, cells) {
  const long = Math.max(w, h), cols = Math.max(1, Math.round((w / long) * cells)), rows = Math.max(1, Math.round((h / long) * cells));
  const of = new Int32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) of[y * w + x] = Math.min(rows - 1, (((y + 0.5) * rows) / h) | 0) * cols + Math.min(cols - 1, (((x + 0.5) * cols) / w) | 0);
  const near = (i) => {
    const c = i % cols, r = (i / cols) | 0, out = [];
    for (let y = Math.max(0, r - 1); y <= Math.min(rows - 1, r + 1); y++) for (let x = Math.max(0, c - 1); x <= Math.min(cols - 1, c + 1); x++) if (x !== c || y !== r) out.push(y * cols + x);
    return out;
  };
  return { cols, rows, of, near, n: cols * rows };
}

/** The lines between squares, and around them: none inside white parts. size: a square in page pixels. */
function gridLines(grid, cols, rows, size, width) {
  const coords = [], starts = [0], W = cols * size, H = rows * size, half = width / 2;
  const white = (c, r) => c < 0 || r < 0 || c >= cols || r >= rows || grid[r * cols + c] === 255;
  const line = (x0, y0, x1, y1) => {
    for (const [x, y] of [[x0, y0], [x1, y1]]) coords.push(Math.min(W - half, Math.max(half, x)), Math.min(H - half, Math.max(half, y)));
    starts.push(coords.length / 2);
  };
  for (let r = 0; r <= rows; r++) for (let c = 0, from = -1; c <= cols; c++) {
    const on = c < cols && (r === 0 || r === rows || !white(c, r - 1) || !white(c, r));
    if (on && from < 0) from = c;
    if (!on && from >= 0) { line(from * size, r * size, c * size, r * size); from = -1; }
  }
  for (let c = 0; c <= cols; c++) for (let r = 0, from = -1; r <= rows; r++) {
    const on = r < rows && (c === 0 || c === cols || !white(c - 1, r) || !white(c, r));
    if (on && from < 0) from = r;
    if (!on && from >= 0) { line(c * size, from * size, c * size, r * size); from = -1; }
  }
  return { coords: Float32Array.from(coords), starts: Uint32Array.from(starts) };
}

/** A ring around each dot that gets a color. spots: their middles; r: radius. */
function rings(spots, r) {
  // (the screen draws curves through the middles between points: starting and
  // ending on such a middle closes the ring without a corner)
  const n = 24, step = (2 * Math.PI) / n, near = r * Math.cos(step / 2);
  const coords = new Float32Array(spots.length * (n + 2) * 2), starts = new Uint32Array(spots.length + 1);
  spots.forEach((s, i) => {
    for (let k = 0; k <= n + 1; k++) {
      const end = k === 0 || k > n, a = end ? 0 : (k - 0.5) * step, o = (i * (n + 2) + k) * 2, q = end ? near : r;
      coords[o] = s.x + q * Math.cos(a); coords[o + 1] = s.y + q * Math.sin(a);
    }
    starts[i + 1] = (i + 1) * (n + 2);
  });
  return { coords, starts };
}

/**
 * A honeycomb over a picture w x h, `cells` along the long side. a: a cell's
 * width; x(i), y(i): its middle; W, H: the room it takes (about w x h);
 * at(x, y): the cell there, or -1 in the notches around the edge.
 */
function honeycomb(w, h, cells) {
  const a = Math.max(w, h) / cells, s = a / Math.sqrt(3), pitch = 1.5 * s;
  const cols = Math.max(1, Math.round(w / a - 0.5)), rows = Math.max(1, Math.round((h - 2 * s) / pitch) + 1);
  const x = (i) => ((i % cols) + 0.5 + (((i / cols) | 0) % 2) / 2) * a, y = (i) => s + ((i / cols) | 0) * pitch;
  const W = (cols + 0.5) * a, H = (rows - 1) * pitch + 2 * s;
  // every other row stops half a cell short of a side: its last cell there is
  // longer and reaches the side. The slivers along the top and bottom go to
  // the cell beside them.
  const at = (px, py) => {
    if (px < 0 || py < 0 || px > W || py > H) return -1;
    const r0 = Math.round((py - s) / pitch);
    for (let r = Math.max(0, r0 - 1); r <= Math.min(rows - 1, r0 + 1); r++) {
      const c = Math.floor(px / a - (r % 2) / 2);
      const i = r * cols + Math.min(cols - 1, Math.max(0, c)), dx = Math.abs(px - (c + 0.5 + (r % 2) / 2) * a), dy = Math.abs(py - y(i));
      if (dx <= a / 2 && dy <= s && dx + dy * Math.sqrt(3) <= a) return i;
    }
    const r = py < H / 2 ? 0 : rows - 1;
    return r * cols + Math.min(cols - 1, Math.max(0, Math.floor(px / a - (r % 2) / 2)));
  };
  return { a, s, n: cols * rows, cols, rows, x, y, at, W, H };
}

/** Each pixel's cell of a honeycomb over a picture w x h (-1: none), and the cells around a cell. */
function combOver(comb, w, h) {
  const of = new Int32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) of[y * w + x] = comb.at(((x + 0.5) * comb.W) / w, ((y + 0.5) * comb.H) / h);
  const near = (i) => {
    const out = [];
    for (let k = 0; k < 6; k++) { const j = comb.at(comb.x(i) + comb.a * Math.cos((k * Math.PI) / 3), comb.y(i) + comb.a * Math.sin((k * Math.PI) / 3)); if (j >= 0 && j !== i) out.push(j); }
    return out;
  };
  return { of, near, n: comb.n };
}

/** The finished page of a honeycomb whose cells have these colors (255: stays white). */
function combPage(comb, grid, palette, lost, edge) {
  const k = edge / Math.max(comb.W, comb.H), f = WORK_EDGE / Math.max(comb.W, comb.H);
  const w = Math.round(comb.W * f), h = Math.round(comb.H * f), labels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = comb.at((x + 0.5) / f, (y + 0.5) / f); labels[y * w + x] = i < 0 ? 255 : grid[i]; }
  const a = comb.a * k, s = comb.s * k, width = lineFor(a), spots = [], coords = [], starts = [0], drawn = new Set();
  const W = Math.round(comb.W * k), H = Math.round(comb.H * k), half = width / 2;
  const pts = [[0, -s], [a / 2, -s / 2], [a / 2, s / 2], [0, s], [-a / 2, s / 2], [-a / 2, -s / 2]];
  for (let i = 0; i < comb.n; i++) {
    if (grid[i] === 255) continue;
    const cx = comb.x(i) * k, cy = comb.y(i) * k;
    spots.push({ x: cx, y: cy, r: a * 0.4, i: grid[i] });
    // the side this cell is longer on, if any: 1 right, -1 left
    const row = (i / comb.cols) | 0, col = i % comb.cols;
    const side = row % 2 ? (col === 0 ? -1 : 0) : col === comb.cols - 1 ? 1 : 0;
    const long = side && [[[side * a, -s], [side * a, s]]];
    if (side && row === 0) long.push([[0, -s], [side * a, -s]]);
    if (side && row === comb.rows - 1) long.push([[0, s], [side * a, s]]);
    if (side) for (const line of long) {
      for (const v of line) coords.push(Math.min(W - half, Math.max(half, cx + v[0])), Math.min(H - half, Math.max(half, cy + v[1])));
      starts.push(coords.length / 2);
    }
    pts.forEach((p, e) => {
      const q = pts[(e + 1) % 6];
      const mid = p[1] + q[1];
      if (side && (p[0] + q[0]) * side > 0 && (Math.abs(mid) < s / 2 || (row === 0 && mid < 0) || (row === comb.rows - 1 && mid > 0))) return;
      const key = `${Math.round(cx + (p[0] + q[0]) / 2)},${Math.round(cy + (p[1] + q[1]) / 2)}`;
      // an edge between two cells once (rounding can put its middle a pixel off)
      const [mx, my] = key.split(',').map(Number);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (drawn.has(`${mx + dx},${my + dy}`)) return;
      drawn.add(key);
      for (const v of [p, q]) coords.push(Math.min(W - half, Math.max(half, cx + v[0])), Math.min(H - half, Math.max(half, cy + v[1])));
      starts.push(coords.length / 2);
    });
  }
  const trace = { v: 0, tiny: a * a * 0.15, W, H, width, coords: Float32Array.from(coords), starts: Uint32Array.from(starts), keep: new Uint32Array(0), stats: {} };
  return { w, h, scale: edge / Math.max(w, h), labels, palette, lost, trace, spots, tile: { kind: 'hex', r: a / 2 }, shapes: spots.length };
}

// ---------------------------------------------------------------- all together

/** A picture's pixels (rgba) as Lab. */
function labOf(data) {
  const lab = new Float32Array((data.length / 4) * 3);
  for (let p = 0, q = 0; p < data.length; p += 4, q += 3) {
    const a = data[p + 3] / 255, mix = (v) => Math.round(255 + (v - 255) * a); // see-through = paper
    const t = toLab(mix(data[p]), mix(data[p + 1]), mix(data[p + 2]));
    lab[q] = t[0]; lab[q + 1] = t[1]; lab[q + 2] = t[2];
  }
  return lab;
}

/**
 * A maker for one picture (rgba: its pixels at working size; fine: the same at
 * the finer size). make(options):
 *   n: how many colors, or colors: ['#rrggbb', ...] to use exactly those
 *   detail: 'low' | 'medium' | 'high' | 'max'
 *   cells: a pixel page instead, with this many squares along its long side
 *   kind: what the squares are instead: 'dot' or 'hex' (a honeycomb). The page's
 *     tile: { kind, r } says so, r being half a dot's or cell's width. Or
 *     'stitch': squares shown as cross stitch (stitch: true, see stitch.js)
 * Returns { w, h, scale, labels (per working pixel: palette index, 255 = stays
 * white), palette: ['#..'], lost (asked-for colors that ended up unused),
 * trace, spots: [{ x, y, r, i }] (page pixels), shapes }.
 */
export function pageMaker({ data, w, h, fine }) {
  const base = { data, w, h, lab: null }, close = fine ? { ...fine, lab: null } : base;
  let even = null; // for pages of squares, dots or cells: { data, lab }
  const softened = {}, lifted = {};
  return ({ n = 16, detail = 'medium', colors = null, cells = 0, kind = 'square' }) => {
    const D = DETAIL[detail] || DETAIL.medium, max = !cells && detail === 'max';
    const from = cells || max ? close : base, { w, h } = from, lab = from.lab || (from.lab = labOf(from.data));
    const edge = max || cells > 100 ? FINE_PAGE : PAGE_EDGE, scale = edge / Math.max(w, h);
    if (cells && !even) { const d = evenOut(from.data); even = { data: d, lab: d === from.data ? lab : labOf(d) }; }
    const data = cells ? even.data : from.data;
    const look = cells ? lifted[cells] || (lifted[cells] = bringOut(even.lab, w, h, Math.max(w, h) / cells)) : null;
    const flat = look ? look.lab : softened[detail] || (softened[detail] = soften(lab, w, h, D.soft, D.rounds));
    const cs = colors ? colors.map((c) => toLab(...rgbOf(c))) : look ? pickColors(flat, n, GRID_ALIKE, look.weight) : pickColors(flat, n, max ? GRID_ALIKE : LOOK_ALIKE);
    let L = nearestColors(flat, cs);
    const comb = cells && kind === 'hex' ? honeycomb(w, h, cells) : null, dots = kind === 'dot';
    const px = cells ? (comb ? combOver(comb, w, h) : squares(w, h, cells)) : null;
    if (px) px.grid = cellColors(flat, L, cs, px.of, px.n, px.near);
    const own = px ? L.slice() : null; // what each pixel is by itself
    if (px) {
      // (back onto the picture, so the colors are averaged from it below)
      for (let i = 0; i < L.length; i++) if (px.of[i] >= 0) L[i] = px.grid[px.of[i]];
    } else {
      for (let k = 0; k < 2; k++) L = vote(L, w, h, D.vote, cs.length);
      joinSmall(L, w, h, cs, D.r / scale);
    }

    // each color as it really is in the picture (the average of its pixels)
    const sum = cs.map(() => [0, 0, 0, 0]);
    for (let i = 0, p = 0; i < L.length; i++, p += 4) { if (own && own[i] !== L[i]) continue; const s = sum[L[i]]; // (a square's odd pixels would muddy its color
      s[0] += data[p]; s[1] += data[p + 1]; s[2] += data[p + 2]; s[3]++; }
    let used = cs.map((c, i) => ({ i, lab: c, n: sum[i][3], hex: colors ? colors[i] : hexOf(sum[i][0] / (sum[i][3] || 1), sum[i][1] / (sum[i][3] || 1), sum[i][2] / (sum[i][3] || 1)) }));
    const lost = colors ? used.filter((u) => !u.n).map((u) => u.hex) : [];
    // paper-white shapes stay white: nothing to color, no number
    if (look && !colors) for (const u of used) if (u.n) u.lab = toLab(...rgbOf(u.hex)); // (as it really is, not brought out)
    const white = (u) => u.lab[0] > 95.5 && Math.hypot(u.lab[1], u.lab[2]) < 5;
    const map = new Uint8Array(256).fill(255);
    used = used.filter((u) => u.n && !white(u));
    if (!colors) used.sort((a, b) => b.lab[0] - a.lab[0]); // light to dark
    used.forEach((u, k) => { map[u.i] = k; });
    if (comb) return combPage(comb, px.grid.map((v) => map[v]), used.map((u) => u.hex), lost, edge);
    if (px) {
      // whole pixels per square, so every square is the same size
      const { cols, rows } = px, grid = px.grid.map((v) => map[v]), S = Math.max(1, Math.floor(WORK_EDGE / Math.max(cols, rows)));
      const pw = cols * S, ph = rows * S, k = edge / Math.max(pw, ph), size = S * k, line = lineFor(size), spots = [], round = dots ? size * 0.45 : 0;
      const labels = new Uint8Array(pw * ph);
      for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
        const inside = !dots || ((x % S) + 0.5 - S / 2) ** 2 + ((y % S) + 0.5 - S / 2) ** 2 <= (S * 0.45) ** 2;
        labels[y * pw + x] = inside ? grid[((y / S) | 0) * cols + ((x / S) | 0)] : 255; // (paper between the dots)
      }
      grid.forEach((i, at) => { if (i !== 255) spots.push({ x: ((at % cols) + 0.5) * size, y: (((at / cols) | 0) + 0.5) * size, r: size * (dots ? 0.36 : 0.4), i }); });
      const trace = { v: 0, tiny: size * size * 0.15, W: Math.round(pw * k), H: Math.round(ph * k), width: line, ...(dots ? rings(spots, round) : gridLines(grid, cols, rows, size, line)), keep: new Uint32Array(0), stats: {} };
      return { w: pw, h: ph, scale: k, labels, palette: used.map((u) => u.hex), lost, trace, spots, tile: dots ? { kind: 'dot', r: round } : null, stitch: kind === 'stitch', shapes: spots.length };
    }
    const labels = L.map((v) => map[v]);
    const width = max ? 2.6 : detail === 'high' ? 3.4 : 4;
    const trace = { v: 0, W: Math.round(w * scale), H: Math.round(h * scale), width, ...outlines(labels, w, h, scale, width / 2), keep: new Uint32Array(0), stats: {} };
    const { list, d } = shapesOf(labels, w, h);
    const spots = numberSpots(labels, w, h, d, Math.min(9, D.r) / scale, Math.min(D.r, 18) / scale, list)
      .map((s) => ({ x: ((s.at % w) + 0.5) * scale, y: (((s.at / w) | 0) + 0.5) * scale, r: s.r * scale, i: s.c }));
    return { w, h, scale, labels, palette: used.map((u) => u.hex), lost, trace, spots, shapes: list.filter((s) => s.c !== 255).length };
  };
}

/**
 * What is printed for color i: 1 to 9, then letters, so a mark is always one
 * character and stays big in a small shape. (No I or O: they look like 1 and 0.)
 */
const MARKS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const MOST_MARKS = MARKS.length;
export const markFor = (i) => MARKS[i] ?? String(i + 1);

/** How tall a number with this many digits can be in a spot with room r. */
export const numberHeight = (r, digits) => Math.max(Math.min(9, r * 1.25), Math.min(34, r * (digits > 1 ? 1.1 : 1.35)));
