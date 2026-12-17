// The book's answer pages: many mystery coloring books end with "Solutions"
// pages showing every picture colored in, a few to a page, in the same order
// as the coloring pages. Find those pictures, match them to the coloring
// pages, and hand out the one for a page (as a reference picture, and for
// reading each shape's real color).

import { dbGet, dbPut, dbDel } from './db.js';
import { loadPageCanvas, isColoringPage } from './pages.js';
import { openPdf, renderPdfRegion } from './pdf.js';
import { canvasToBlob, fileToCanvas, guessQuad, quadAspect, warpQuad, flattenPaper } from './imageproc.js';

const ANSWERS_VERSION = 3;
const DETECT_EDGE = 1000;  // long edge used to find the pictures on an answer page
const SHOW_EDGE = 3000;    // long edge an answer page is drawn at for showing one picture

const key = (bookId) => `${bookId}:answers`;
const jobs = new Map(); // bookId -> promise of the answer list

/**
 * The coloring pages of the book in order, and the answer pictures in order.
 * Answer pages are the colorful pages after the last coloring page; on each,
 * the pictures are the big blocks of print (picture and its key strip),
 * read left to right, top to bottom. Pages with no such blocks (a back cover)
 * are skipped. Returns { tiles: [{ page, x, y, w, h }] (shares of the page),
 * coloring: [page numbers] } or null when the book has no answers.
 */
export function bookAnswers(book) {
  if (book.kind !== 'pdf' || !book.pageInfo) return Promise.resolve(null);
  if (!jobs.has(book.id)) {
    const p = (async () => {
      const coloring = [];
      for (let n = 1; n <= book.pageCount; n++) if (book.pageInfo[n] && isColoringPage(book, n)) coloring.push(n);
      if (!coloring.length) return null;
      const sig = `${ANSWERS_VERSION}:${coloring.length}:${coloring[0]}:${coloring[coloring.length - 1]}`;
      const cached = await dbGet('thumbs', key(book.id)).catch(() => null);
      if (cached?.sig === sig) return cached.tiles ? { tiles: cached.tiles, coloring } : null;
      const tiles = [];
      const last = coloring[coloring.length - 1];
      for (let n = last + 1; n <= book.pageCount; n++) {
        const info = book.pageInfo[n];
        if (!info || info.coloring) continue;
        const c = await loadPageCanvas(book, n, DETECT_EDGE);
        try {
          for (const t of findTiles(c)) tiles.push({ page: n, ...t });
        } finally { c.width = c.height = 0; }
      }
      const ok = tiles.length >= Math.min(4, coloring.length);
      await dbPut('thumbs', key(book.id), { sig, tiles: ok ? tiles : null }).catch(() => {});
      return ok ? { tiles, coloring } : null;
    })().catch((e) => { console.warn('Could not read the answer pages', e); jobs.delete(book.id); return null; });
    jobs.set(book.id, p);
  }
  return jobs.get(book.id);
}

/** The answer picture for coloring page n: { page, x, y, w, h } or null. */
export async function answerTile(book, n) {
  const a = await bookAnswers(book);
  if (!a) return null;
  const k = a.coloring.indexOf(n);
  return k >= 0 && k < a.tiles.length ? a.tiles[k] : null;
}

/**
 * The answer picture for coloring page n as a canvas (or null). With
 * `edge`, only the picture is drawn, as sharp as the page drawn at that long
 * edge (for reading its colors closely).
 */
export async function answerCanvas(book, n, edge = 0) {
  const t = await answerTile(book, n);
  if (!t) return null;
  if (edge) {
    const blob = await dbGet('files', book.id);
    const doc = await openPdf(book.id, blob);
    return renderPdfRegion(doc, t.page, t, edge);
  }
  const page = await loadPageCanvas(book, t.page, SHOW_EDGE);
  const W = page.width, H = page.height;
  const x = Math.round(t.x * W), y = Math.round(t.y * H), w = Math.round(t.w * W), h = Math.round(t.h * H);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').drawImage(page, x, y, w, h, 0, 0, w, h);
  page.width = page.height = 0;
  return c;
}

const mineKey = (bookId, n) => `${bookId}:answer:${n}`;

/**
 * The answer picture for page n as { src: image URL, mine } or null. An
 * answer you added yourself (mine) comes first; otherwise a PDF book's own
 * answer pages are used.
 */
export async function answerUrl(book, n) {
  const own = await dbGet('files', mineKey(book.id, n)).catch(() => null);
  if (own) return { src: URL.createObjectURL(own), mine: true };
  if (book.kind !== 'pdf') return null;
  const c = await answerCanvas(book, n);
  if (!c) return null;
  const blob = await canvasToBlob(c, 'image/jpeg', 0.9);
  c.width = c.height = 0;
  return { src: URL.createObjectURL(blob), mine: false };
}

/**
 * A photo (or saved image) of an answer, ready to keep: straightened to the
 * paper it shows, and if that paper holds several pictures (a whole
 * "Solutions" page), each picture on its own so the right one can be picked.
 * Returns [canvas] (one or more).
 */
export async function answerChoices(file) {
  const src = await fileToCanvas(file, 3000);
  const q = guessQuad(src);
  const a = quadAspect(q);
  const outH = Math.round(Math.min(2600, Math.max(src.width, src.height)));
  const outW = Math.round(outH * a);
  const page = warpQuad(src, q, outW, outH);
  src.width = src.height = 0;
  // find the pictures on an evened-out copy (the kept picture keeps its colors)
  const probe = document.createElement('canvas');
  const s = 1000 / Math.max(outW, outH);
  probe.width = Math.round(outW * s); probe.height = Math.round(outH * s);
  probe.getContext('2d').drawImage(page, 0, 0, probe.width, probe.height);
  flattenPaper(probe);
  const tiles = findTiles(probe);
  probe.width = probe.height = 0;
  if (tiles.length < 2) return [page];
  const out = tiles.map((t) => {
    const c = document.createElement('canvas');
    const x = Math.round(t.x * outW), y = Math.round(t.y * outH), w = Math.round(t.w * outW), h = Math.round(t.h * outH);
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(page, x, y, w, h, 0, 0, w, h);
    return c;
  });
  page.width = page.height = 0;
  return out;
}

/** Keep a picture as the answer for page n of a book. */
export async function saveAnswer(bookId, n, canvas) {
  const blob = await canvasToBlob(canvas, 'image/jpeg', 0.9);
  await dbPut('files', mineKey(bookId, n), blob);
}

/** Forget the answer you added for page n. */
export async function removeAnswer(bookId, n) {
  await dbDel('files', mineKey(bookId, n));
}

/**
 * The pictures on one answer page: big blocks of print, each a picture with
 * its key strip under it (joined across the small gap between them), as
 * shares of the page, in reading order.
 */
function findTiles(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  // Work on a small grid: a cell is "print" if it holds clearly non-white ink.
  const S = 4, gw = Math.ceil(W / S), gh = Math.ceil(H / S);
  const cell = new Uint8Array(gw * gh);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4, r = d[o], g = d[o + 1], b = d[o + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx < 225 || mx - mn > 35) cell[((y / S) | 0) * gw + ((x / S) | 0)]++;
  }
  // The pictures sit in a grid with blank gutters between them: find the
  // runs of columns and rows that hold print (small gaps, like the one
  // between a picture and its key strip, are bridged), drop thin runs
  // (headings, captions), and take each grid cell's block of print.
  const isOn = (v) => v >= 3;
  const runs = (prof, len, other, minShare) => {
    const out = [], bridge = Math.max(1, Math.round(len * 0.012));
    let start = -1, lastOn = -1e9;
    for (let i = 0; i <= len; i++) {
      const on = i < len && prof[i] > other * 0.03;
      if (on) { if (start < 0 || i - lastOn > bridge) { if (start >= 0) out.push([start, lastOn]); start = i; } lastOn = i; }
    }
    if (start >= 0) out.push([start, lastOn]);
    return out.filter(([a, b]) => b - a + 1 >= len * minShare);
  };
  const colP = new Uint32Array(gw), rowP = new Uint32Array(gh);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) if (isOn(cell[y * gw + x])) { colP[x]++; rowP[y]++; }
  const cols = runs(colP, gw, gh, 0.2), rws = runs(rowP, gh, gw, 0.15);
  const out = [];
  for (const [ry0, ry1] of rws) {
    for (const [cx0, cx1] of cols) {
      let x0 = gw, y0 = gh, x1 = -1, y1 = -1, n = 0;
      for (let y = ry0; y <= ry1; y++) for (let x = cx0; x <= cx1; x++) {
        if (!isOn(cell[y * gw + x])) continue;
        n++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (x1 < 0 || n < bw * bh * 0.3) continue;
      const a = bw / bh;
      if (a < 0.45 || a > 1.1) continue;
      out.push({ x: (x0 * S) / W, y: (y0 * S) / H, w: (bw * S) / W, h: (bh * S) / H });
    }
  }
  return out.length >= 2 ? out : [];
}
