// Cross stitch: a page of squares shown as needlepoint canvas. Each square
// still to do shows its number on the cloth; a colored one is a cross of
// thread, and a tap sews it in. The paint underneath is ordinary paint (a
// full square of color), so saving, undo and counting work as on any page:
// this only draws it another way.

const CLOTH = [243, 236, 220], HOLE = 'rgba(86,70,44,.5)', INK = '#3a3025';
const SEW_MS = 460;       // one cross
const SIZES = [6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256];

const css = (c) => `rgb(${c.map((v) => Math.max(0, Math.min(255, Math.round(v)))).join()})`;
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const WHITE = [255, 255, 255], BLACK = [0, 0, 0];

/** The bare cloth of one square, P pixels wide, at the origin. */
function weave(x, P, color = CLOTH) {
  x.fillStyle = css(color);
  x.fillRect(0, 0, P, P);
  if (P < 12) return;
  // threads over and under: soft bands both ways
  const n = P < 40 ? 4 : 6, t = P / n;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const over = (i + j) % 2, along = t * 0.16;
    x.fillStyle = 'rgba(120,98,60,.13)';
    if (over) x.fillRect(i * t, (j + 1) * t - along, t, along); else x.fillRect((i + 1) * t - along, j * t, along, t);
    x.fillStyle = 'rgba(255,255,255,.3)';
    if (over) x.fillRect(i * t, j * t + along, t, along); else x.fillRect(i * t + along, j * t, along, t);
  }
  // the holes the needle goes through, a quarter at each corner
  x.fillStyle = HOLE;
  for (const [cx, cy] of [[0, 0], [P, 0], [0, P], [P, P]]) {
    x.beginPath(); x.arc(cx, cy, P * 0.085, 0, 2 * Math.PI); x.fill();
  }
}

/**
 * One slanted stitch, drawn up to share `to` of its length: full in the
 * middle, narrowing into the holes. up: bottom left to top right, else top
 * left to bottom right.
 */
function leg(x, P, color, up, to = 1) {
  const A = P * 0.05, L = P * 0.9, len = L * to, dir = up ? -1 : 1, y0 = up ? P - A : A;
  // a spot `u` along the thread (in its full length) and `v` to its side
  const at = (u, v) => [A + u + v * 0.707, y0 + dir * u - dir * v * 0.707];
  const body = (half, style, off = 0) => {
    const e = Math.min(L * 0.2, len / 2), q = half * 0.34;
    x.fillStyle = style;
    x.beginPath();
    x.moveTo(...at(0, off * 0.4 - q));
    x.quadraticCurveTo(...at(e * 0.45, off - half), ...at(e, off - half));
    x.lineTo(...at(len - e, off - half));
    x.quadraticCurveTo(...at(len - e * 0.45, off - half), ...at(len, off * 0.4 - q));
    x.lineTo(...at(len, off * 0.4 + q));
    x.quadraticCurveTo(...at(len - e * 0.45, off + half), ...at(len - e, off + half));
    x.lineTo(...at(e, off + half));
    x.quadraticCurveTo(...at(e * 0.45, off + half), ...at(0, off * 0.4 + q));
    x.closePath();
    x.fill();
  };
  if (P < 14) { body(P * 0.23, css(color)); return; }
  body(P * 0.215, 'rgba(0,0,0,.26)', P * 0.012);
  body(P * 0.195, css(mix(color, BLACK, 0.3)));
  body(P * 0.165, css(color));
  if (P < 24) { body(P * 0.05, css(mix(color, WHITE, 0.28)), -P * 0.04); return; }
  // strands, and the twist across them
  body(P * 0.028, css(mix(color, WHITE, 0.42)), -P * 0.085);
  body(P * 0.014, css(mix(color, BLACK, 0.22)), -P * 0.01);
  body(P * 0.022, css(mix(color, WHITE, 0.22)), P * 0.07);
  x.lineCap = 'round';
  x.lineWidth = P * 0.014; x.strokeStyle = css(mix(color, BLACK, 0.26));
  x.beginPath();
  for (let u = L * 0.14; u < Math.min(len, L * 0.88); u += L * 0.09) { x.moveTo(...at(u - P * 0.035, -P * 0.11)); x.lineTo(...at(u + P * 0.035, P * 0.11)); }
  x.stroke();
}

function needle(x, P, up, at) {
  const dir = up ? -1 : 1, d = P * 0.05 + P * 0.9 * at, px = d, py = up ? P - d : d, n = P * 0.62;
  const pt = (k, off = 0) => [px + n * k * 0.707 + off * 0.707, py + dir * n * k * 0.707 - dir * off * 0.707];
  x.lineCap = 'round';
  for (const [w, c, o] of [[0.13, 'rgba(0,0,0,.3)', P * 0.05], [0.1, '#7d858e', 0], [0.05, '#eef2f6', -P * 0.012]]) {
    x.lineWidth = P * w; x.strokeStyle = c;
    x.beginPath(); x.moveTo(...pt(0.05, o)); x.lineTo(...pt(0.8, o)); x.stroke();
    x.lineWidth = P * w * 0.45;
    x.beginPath(); x.moveTo(...pt(0.8, o)); x.lineTo(...pt(1, o)); x.stroke();
  }
  // the eye
  x.lineWidth = P * 0.035; x.strokeStyle = '#3b4148';
  x.beginPath(); x.moveTo(...pt(0.1)); x.lineTo(...pt(0.24)); x.stroke();
}

export class Stitches {
  /** size: a square's width; spots: [{ x, y, i }]; marks: what is printed for each color; all in page pixels. */
  constructor({ W, H, size, spots, marks }) {
    this.W = W; this.H = H; this.size = size; this.marks = marks;
    this.cols = Math.round(W / size); this.rows = Math.round(H / size);
    this.code = new Int16Array(this.cols * this.rows).fill(-1);
    for (const s of spots) { const c = this.at(s.x, s.y); if (c >= 0) this.code[c] = s.i; }
    this.sewn = new Uint32Array(this.cols * this.rows); // the thread in each square (0: none yet)
    this.going = new Map(); // squares being sewn -> when theirs starts
    this.sprites = new Map();
    this.want = -1;   // the color in use
    this.glow = true; // its squares stand out
    this.hint = null; // squares pointed out
  }

  at(x, y) {
    const c = Math.floor(x / this.size), r = Math.floor(y / this.size);
    return c < 0 || r < 0 || c >= this.cols || r >= this.rows ? -1 : r * this.cols + c;
  }

  middle(cell) { return [((cell % this.cols) + 0.5) * this.size, (((cell / this.cols) | 0) + 0.5) * this.size]; }

  /** The squares touching a rectangle of the page, a square more all round: { c0, r0, c1, r1 } (ends left out). */
  span({ x0, y0, x1, y1 }, pad = 0) {
    const z = this.size;
    return { c0: Math.max(0, Math.floor(x0 / z) - pad), r0: Math.max(0, Math.floor(y0 / z) - pad), c1: Math.min(this.cols, Math.ceil(x1 / z) + pad), r1: Math.min(this.rows, Math.ceil(y1 / z) + pad) };
  }

  /** Look at the paint again (rect: only there). from: sewn from this spot outward, one after another. */
  read(ctx, rect = null, from = null) {
    const q = rect || { x: 0, y: 0, w: this.W, h: this.H };
    const x0 = Math.max(0, q.x), y0 = Math.max(0, q.y), w = Math.min(this.W, q.x + q.w) - x0, h = Math.min(this.H, q.y + q.h) - y0;
    if (w <= 0 || h <= 0) return;
    const d = ctx.getImageData(x0, y0, w, h).data, s = this.span({ x0, y0, x1: x0 + w, y1: y0 + h }), fresh = [];
    for (let r = s.r0; r < s.r1; r++) for (let c = s.c0; c < s.c1; c++) {
      const x = Math.floor((c + 0.5) * this.size) - x0, y = Math.floor((r + 0.5) * this.size) - y0;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const o = (y * w + x) * 4, cell = r * this.cols + c;
      const v = d[o + 3] > 127 ? (0xff000000 | (d[o] << 16) | (d[o + 1] << 8) | d[o + 2]) >>> 0 : 0;
      if (v === this.sewn[cell]) continue;
      this.sewn[cell] = v;
      this.going.delete(cell);
      if (v && from) fresh.push(cell);
    }
    if (!fresh.length) return;
    const now = performance.now(), away = (cell) => { const [x, y] = this.middle(cell); return Math.hypot(x - from.x, y - from.y) / this.size; };
    const far = fresh.reduce((m, c) => Math.max(m, away(c)), 1), pace = Math.min(70, 1400 / far);
    for (const cell of fresh) this.going.set(cell, now + away(cell) * pace * (fresh.length > 1 ? 1 : 0));
  }

  /** Sew one square in by itself (while a finger drags over the cloth), or pick it out. */
  sew(cell, rgb) {
    this.sewn[cell] = rgb ? (0xff000000 | (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]) >>> 0 : 0;
    if (rgb) this.going.set(cell, performance.now()); else this.going.delete(cell);
  }

  /** The page rectangle being sewn right now, or null. Finished ones are let go. */
  busyRect(now) {
    let b = null;
    for (const [cell, t] of this.going) {
      const c = cell % this.cols, r = (cell / this.cols) | 0;
      if (b) { b.c0 = Math.min(b.c0, c); b.r0 = Math.min(b.r0, r); b.c1 = Math.max(b.c1, c + 1); b.r1 = Math.max(b.r1, r + 1); } else b = { c0: c, r0: r, c1: c + 1, r1: r + 1 };
      if (now - t >= SEW_MS) this.going.delete(cell);
    }
    return b && { x: b.c0 * this.size, y: b.r0 * this.size, w: (b.c1 - b.c0) * this.size, h: (b.r1 - b.r0) * this.size };
  }

  /** A picture of one square, kept for the next time. */
  sprite(key, P, draw) {
    const k = `${key}|${P}`;
    let c = this.sprites.get(k);
    if (!c) {
      if (this.sprites.size > 260) this.forget();
      c = document.createElement('canvas');
      c.width = c.height = P;
      draw(c.getContext('2d'));
      this.sprites.set(k, c);
    }
    return c;
  }

  cross(v, P) {
    const color = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    return this.sprite(`x${v}`, P, (x) => {
      weave(x, P, mix(CLOTH, color, 0.55)); // (the color shines on the cloth around it)
      leg(x, P, color, true); leg(x, P, color, false);
    });
  }

  bare(i, P, on, tint, mark = true) {
    return this.sprite(`b${i}${on ? tint : ''}${mark}`, P, (x) => {
      const lit = on ? [1, 3, 5].map((q) => parseInt(tint.slice(q, q + 2), 16)) : null;
      weave(x, P, lit ? mix(CLOTH, lit, 0.34) : CLOTH);
      if (i < 0 || !mark || P < 8) return;
      x.fillStyle = on || !this.glow ? INK : 'rgba(58,48,37,.62)';
      x.font = `bold ${P * 0.62}px Arial, sans-serif`;
      x.textAlign = 'center'; x.textBaseline = 'middle';
      x.fillText(this.marks[i], P / 2, P * 0.53);
    });
  }

  /**
   * Draw the squares in `span` (default: all). The page's corner is at
   * (ox, oy) and a page pixel is k wide, in ctx's own pixels. todo: show the
   * numbers and the pattern's lines; now: the time, for the stitches being sewn.
   */
  draw(ctx, { ox = 0, oy = 0, k = 1, span = null, todo = true, tint = '#ffffff', now = 0 }) {
    const { c0, r0, c1, r1 } = span || { c0: 0, r0: 0, c1: this.cols, r1: this.rows };
    const z = this.size * k, P = SIZES.find((v) => v >= z) || SIZES[SIZES.length - 1], needles = [];
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const line = Math.max(1, Math.round(z * 0.05));
    for (let r = r0; r < r1; r++) {
      const y = Math.round(oy + r * z), h = Math.round(oy + (r + 1) * z) - y;
      for (let c = c0; c < c1; c++) {
        const x = Math.round(ox + c * z), w = Math.round(ox + (c + 1) * z) - x;
        const cell = r * this.cols + c, v = this.sewn[cell], i = this.code[cell], t = now && v ? this.going.get(cell) : undefined;
        if (v && t === undefined) { ctx.drawImage(this.cross(v, P), x, y, w, h); continue; }
        const on = todo && this.glow && i >= 0 && i === this.want;
        ctx.drawImage(this.bare(todo ? i : -1, P, on, tint, !v), x, y, w, h);
        if (todo) {
          // squares, and a stronger line every ten, as on a printed pattern
          ctx.fillStyle = 'rgba(70,58,40,.22)';
          if (z > 7) { ctx.fillRect(x, y, w, 1); ctx.fillRect(x, y, 1, h); }
          ctx.fillStyle = 'rgba(70,58,40,.55)';
          if (c && c % 10 === 0) ctx.fillRect(x, y, line, h);
          if (r && r % 10 === 0) ctx.fillRect(x, y, w, line);
        }
        if (t !== undefined) needles.push([x, y, w, h, v, Math.min(1, (now - t) / SEW_MS)]);
      }
    }
    for (const [x, y, w, h, v, t] of needles) {
      if (t <= 0) continue;
      const color = [(v >> 16) & 255, (v >> 8) & 255, v & 255], ease = (q) => (q <= 0 ? 0 : q >= 1 ? 1 : q * q * (3 - 2 * q));
      const a = ease(t / 0.46), b = ease((t - 0.5) / 0.46);
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(w / P, h / P);
      if (a > 0) leg(ctx, P, color, true, a);
      if (b > 0) leg(ctx, P, color, false, b);
      if (needles.length < 30 && z > 14) { if (t < 0.48) needle(ctx, P, true, a); else if (t < 0.97) needle(ctx, P, false, b); }
      ctx.restore();
    }
    if (this.hint && now) {
      ctx.lineWidth = Math.max(3, z * 0.1); ctx.strokeStyle = '#ff2d55';
      for (const cell of this.hint) {
        const [x, y] = this.middle(cell);
        ctx.beginPath(); ctx.arc(ox + x * k, oy + y * k, Math.max(18, z * 0.95), 0, 2 * Math.PI); ctx.stroke();
      }
    }
  }

  /** The whole piece as a picture w wide. */
  picture(w, todo = true, tint) {
    const c = document.createElement('canvas');
    c.width = Math.round(w); c.height = Math.round((w * this.H) / this.W);
    this.draw(c.getContext('2d'), { k: c.width / this.W, todo, tint });
    return c;
  }

  forget() {
    for (const c of this.sprites.values()) c.width = c.height = 0;
    this.sprites.clear();
  }
}

/** The stitches of a page made from a picture, on a page W wide (default: its own size). */
export function stitchesOf(made, marks, W = made.trace.W) {
  const k = W / made.trace.W;
  return new Stitches({ W, H: made.trace.H * k, size: Math.sqrt(made.trace.tiny / 0.15) * k, marks, spots: k === 1 ? made.spots : made.spots.map((s) => ({ x: s.x * k, y: s.y * k, i: s.i })) });
}
