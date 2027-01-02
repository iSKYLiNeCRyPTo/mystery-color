// Pages made from a picture (see makepage.js): drawing and keeping them, and
// telling the coloring screen what it knows about them. Nothing on such a page
// has to be read: its lines, shapes and numbers are known exactly.

import { dbGet, dbPut } from './db.js';
import { pack, unpack } from './pack.js';
import { createPhotoBook, addPhotoPage, listBooks } from './pages.js';
import { saveAnswer, saveColored } from './answers.js';
import { MOST_MARKS, markFor, numberHeight, toLab } from './makepage.js';
import { stitchesOf } from './stitch.js';

const madeKey = (bookId, n) => `${bookId}:made:${n}`;
export const isMade = (book, n) => !!book?.photoInfo?.[n]?.made;

/** A livelier version of a color: a bit more vivid, darks and lights further apart. */
export function brighter(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [L, A, B] = toLab(r, g, b);
  const gray = 0.299 * r + 0.587 * g + 0.114 * b;
  // true grays stay gray; anything with a tint gets more of it
  const k = 1 + 0.75 * Math.min(1, Math.hypot(A, B) / 12), lift = L > 25 && L < 90 ? 1.1 : 1;
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round((gray + (v - gray) * k) * lift))).toString(16).padStart(2, '0')).join('');
}

/** The finished picture (every shape in its color), w x h of the working size. */
export function drawColored(page, colors, lines = true, k = 2) {
  if (page.stitch) {
    const s = pattern(page);
    for (let c = 0; c < s.code.length; c++) if (s.code[c] >= 0) s.sewn[c] = (0xff000000 | parseInt(colors[s.code[c]].slice(1), 16)) >>> 0;
    const made = s.picture(1600 * Math.min(1, page.trace.W / page.trace.H), false);
    s.forget();
    return made;
  }
  const small = document.createElement('canvas');
  small.width = page.w; small.height = page.h;
  const sx = small.getContext('2d'), img = sx.createImageData(page.w, page.h), px = new Uint32Array(img.data.buffer);
  const pal = colors.map((c) => (0xff000000 | (parseInt(c.slice(5, 7), 16) << 16) | (parseInt(c.slice(3, 5), 16) << 8) | parseInt(c.slice(1, 3), 16)) >>> 0);
  // (dots and honeycomb cells are drawn in their true shape below; only a
  // honeycomb's edges show what is drawn here)
  for (let i = 0; i < px.length; i++) px[i] = page.tile?.kind === 'dot' || page.labels[i] === 255 ? 0xffffffff : pal[page.labels[i]];
  sx.putImageData(img, 0, 0);
  const c = document.createElement('canvas');
  c.width = page.w * k; c.height = page.h * k;
  const x = c.getContext('2d');
  x.imageSmoothingEnabled = false;
  x.drawImage(small, 0, 0, c.width, c.height);
  if (page.tile) {
    const s = c.width / page.trace.W, r = page.tile.r * s, far = (r * 2) / Math.sqrt(3);
    for (const q of page.spots) {
      x.fillStyle = x.strokeStyle = colors[q.i];
      x.beginPath();
      if (page.tile.kind === 'dot') x.arc(q.x * s, q.y * s, r, 0, 2 * Math.PI);
      else for (let k = 0; k < 6; k++) { const a = ((k + 0.5) * Math.PI) / 3; x.lineTo(q.x * s + far * Math.cos(a), q.y * s + far * Math.sin(a)); }
      x.fill();
    }
  }
  if (lines) strokeLines(x, page.trace, c.width / page.trace.W, 'rgba(40,40,40,.75)');
  small.width = 0;
  return c;
}

function strokeLines(x, { coords: p, starts, width }, k, style) {
  x.save();
  x.scale(k, k);
  x.lineWidth = width; x.lineCap = x.lineJoin = 'round'; x.strokeStyle = style;
  x.beginPath();
  for (let s = 0; s < starts.length - 1; s++) {
    x.moveTo(p[starts[s] * 2], p[starts[s] * 2 + 1]);
    for (let j = starts[s] + 1; j < starts[s + 1]; j++) x.lineTo(p[j * 2], p[j * 2 + 1]);
  }
  x.stroke();
  x.restore();
}

const pattern = (page) => stitchesOf(page, Array.from({ length: MOST_MARKS }, (_, i) => markFor(i)));

/** A cross stitch page before its first stitch: the cloth with the pattern on it. */
export function drawPattern(page, long) {
  const s = pattern(page);
  s.glow = false;
  const c = s.picture(long * Math.min(1, page.trace.W / page.trace.H));
  s.forget();
  return c;
}

/** The page to color: lines and numbers on white. long: its long edge (default: full size). */
export function drawPage(page, long = 0) {
  const { W, H } = page.trace, k = long ? long / Math.max(W, H) : 1;
  const c = document.createElement('canvas');
  c.width = Math.round(W * k); c.height = Math.round(H * k);
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  strokeLines(x, page.trace, k, '#222');
  x.fillStyle = '#444'; x.textAlign = 'center'; x.textBaseline = 'middle';
  for (const s of page.spots) {
    const t = markFor(s.i);
    x.font = `bold ${(numberHeight(s.r, t.length) / 0.72) * k}px Arial, sans-serif`;
    x.fillText(t, s.x * k, s.y * k);
  }
  return c;
}

/**
 * Put a made page in a book (the shelf's own book of made pages when none is
 * given). photo: a canvas of the picture it was made from, kept as the page's
 * answer. Returns { bookId, n }.
 */
export async function saveMade(page, colors, bookId, photo) {
  let id = bookId;
  if (!id) id = (await listBooks()).find((b) => b.made)?.id;
  if (!id) {
    const book = await createPhotoBook('Our pictures');
    await dbPut('books', book.id, { ...book, made: true, tidied: true });
    id = book.id;
  }
  // The coloring screen tells numbers apart by their exact color: two that
  // came out the same are set one hair apart.
  const taken = new Set();
  colors = colors.map((c) => {
    let v = parseInt(c.slice(1), 16);
    const step = (v & 255) < 128 ? 1 : -1;
    while (taken.has(v)) v += step;
    taken.add(v);
    return '#' + v.toString(16).padStart(6, '0');
  });
  const palette = colors.map((color, i) => ({ code: markFor(i), color }));
  const { labels, w, h, scale, trace, spots, tile = null, stitch = false } = page;
  // what the page is made of first: a page without it would open as a plain photo
  const n = (await dbGet('books', id)).pageCount + 1;
  await dbPut('files', madeKey(id, n), await pack({ w, h, scale, labels, spots, tile, stitch, palette, trace }));
  const sheet = drawPage(page);
  const got = await addPhotoPage(id, sheet, palette, { digital: true, made: true });
  sheet.width = sheet.height = 0;
  if (got !== n) throw new Error('Another page was added at the same time. Try again.');
  const done = drawColored(page, colors);
  await saveAnswer(id, n, photo).catch((e) => console.warn('No answer picture kept', e));
  await saveColored(id, n, done).catch((e) => console.warn('No colored-in picture kept', e));
  done.width = done.height = 0;
  return { bookId: id, n };
}

export async function loadMade(bookId, n) {
  const rec = await dbGet('files', madeKey(bookId, n));
  if (!rec) throw new Error('This page is missing its drawing. Try making it again.');
  return unpack(rec);
}

/**
 * What readNumbers finds on a printed page, known here: every shape on the
 * page open in painter p with its number.
 */
export function madeAnalysis(p, made) {
  const { W, H } = p, L = p.part.label, nR = p.part.regions.length, C = made.palette.length;
  // which color each shape is, by its pixels in the picture
  const votes = new Uint32Array(nR * (C + 1));
  const mx = new Int32Array(W);
  for (let x = 0; x < W; x++) mx[x] = Math.min(made.w - 1, (x / made.scale) | 0);
  for (let y = 0; y < H; y += 2) {
    const row = Math.min(made.h - 1, (y / made.scale) | 0) * made.w;
    for (let x = 0; x < W; x += 2) { const v = made.labels[row + mx[x]]; votes[L[y * W + x] * (C + 1) + (v === 255 ? C : v)]++; }
  }
  const regions = p.part.regions.map((r) => (r ? { ...r, glyphs: [] } : null)), glyphs = [];
  const color = regions.map((R, r) => {
    if (!R) return C;
    let b = C;
    for (let c = 0; c < C; c++) if (votes[r * (C + 1) + c] > votes[r * (C + 1) + b]) b = c;
    return b;
  });
  // dots and honeycomb cells: surely the color of their spot (a bit of the
  // paper around one may have joined it and outvoted it)
  if (made.tile) for (const s of made.spots) {
    const r = L[Math.max(0, Math.round(s.y - made.tile.r * 0.8)) * W + Math.min(W - 1, Math.round(s.x))];
    if (regions[r]) color[r] = s.i;
  }
  const put = (r, x, y, room) => {
    const h = numberHeight(room, made.palette[color[r]].code.length), w = h * 0.7 * made.palette[color[r]].code.length;
    const g = { id: -1, x: Math.round(x - w / 2), y: Math.round(y - h / 2), w: Math.round(w), h: Math.round(h), region: r, tpl: color[r], byAnswer: true, synthetic: true, scores: null };
    regions[r].glyphs.push(g);
    glyphs.push(g);
  };
  for (const s of made.spots) {
    const r = L[Math.min(H - 1, Math.round(s.y)) * W + Math.min(W - 1, Math.round(s.x))];
    if (regions[r] && color[r] === s.i) put(r, s.x, s.y, s.r);
  }
  // A shape pinched off by the thickness of the lines: its number goes where there's most room.
  const bare = new Set();
  regions.forEach((R, r) => { if (R && color[r] < C && !R.glyphs.length) bare.add(r); });
  for (const r of bare) {
    const R = regions[r], w = R.x1 - R.x0 + 3, h = R.y1 - R.y0 + 3, d = new Uint16Array(w * h);
    let best = 0, at = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = (y + R.y0 - 1) * W + x + R.x0 - 1;
      if (L[i] === r && !p.barrier[i]) d[y * w + x] = Math.min(d[y * w + x - 1], d[(y - 1) * w + x]) + 1;
    }
    for (let y = h - 2; y > 0; y--) for (let x = w - 2; x > 0; x--) {
      const i = y * w + x;
      if (!d[i]) continue;
      d[i] = Math.min(d[i], d[i + 1] + 1, d[i + w] + 1);
      if (d[i] > best) { best = d[i]; at = i; }
    }
    put(r, (at % w) + R.x0 - 1, ((at / w) | 0) + R.y0 - 1, best * 0.8);
  }
  return { W, H, region: L, regions, glyphs, codes: made.palette.map((q) => q.code) };
}
