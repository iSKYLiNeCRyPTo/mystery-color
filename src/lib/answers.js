// The book's answer pages: many mystery coloring books end with "Solutions"
// pages showing every picture colored in, a few to a page, in the same order
// as the coloring pages. Find those pictures, match them to the coloring
// pages, and hand out the one for a page (as a reference picture, and for
// reading each shape's real color).

import { dbGet, dbPut, dbDel } from './db.js';
import { loadPageCanvas, isColoringPage, needsScan } from './pages.js';
import { openPdf, renderPdfRegion } from './pdf.js';
import { canvasToBlob, fileToCanvas, guessQuad, quadAspect, warpQuad, flattenPaper } from './imageproc.js';

const ANSWERS_VERSION = 8; // 6: pictures of different sizes laid out like a magazine page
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
  if (book.kind !== 'pdf' || !book.pageInfo || book.style === 'free') return Promise.resolve(null);
  // Until every page has been sorted, which pages are coloring pages isn't
  // known: don't look yet (and don't remember "none").
  if (needsScan(book)) return Promise.resolve(null);
  if (!jobs.has(book.id)) {
    const p = (async () => {
      const coloring = [];
      for (let n = 1; n <= book.pageCount; n++) if (book.pageInfo[n] && isColoringPage(book, n)) coloring.push(n);
      if (!coloring.length) return null;
      const sig = `${ANSWERS_VERSION}:${coloring.length}:${coloring[0]}:${coloring[coloring.length - 1]}`;
      const cached = await dbGet('thumbs', key(book.id)).catch(() => null);
      const drop = (list, tail) => (tail?.length ? list.filter((n) => !tail.includes(n)) : list);
      if (cached?.sig === sig) return cached.tiles ? { tiles: cached.tiles, coloring: drop(coloring, cached.tail) } : null;
      // The last "coloring pages" can be answer pages read wrong (a gray,
      // grainy scan of the answers, with a color key under every picture):
      // walk back from the end while they hold several pictures.
      const tail = [];
      for (let i = coloring.length - 1; i > 0 && tail.length < 12; i--) {
        const n = coloring[i];
        const c = await loadPageCanvas(book, n, DETECT_EDGE);
        let many = false;
        try {
          const t = findTiles(c);
          if (t.length >= 2) {
            // and they're filled-in pictures, not line drawings (mostly paper)
            const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
            let ink = 0, all = 0;
            for (const q of t) {
              const x0 = Math.floor(q.x * c.width), y0 = Math.floor(q.y * c.height);
              const x1 = Math.floor((q.x + q.w) * c.width), y1 = Math.floor((q.y + q.h) * c.height);
              for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) {
                const o = (y * c.width + x) * 4, mx = Math.max(d[o], d[o + 1], d[o + 2]), mn = Math.min(d[o], d[o + 1], d[o + 2]);
                all++;
                if (mx < 190 || mx - mn > 45) ink++;
              }
            }
            many = all > 0 && ink > all * 0.45;
          }
        } finally { c.width = c.height = 0; }
        if (!many) break;
        tail.push(n);
      }
      const real = drop(coloring, tail);
      if (!real.length) return null;
      // Usually the answers follow the last coloring page. But a page after
      // them can look like a coloring page (an ad, a notes page), so when
      // nothing turns up there, look at every other page after the first
      // coloring page too.
      const first = real[0], last = real[real.length - 1];
      const read = async (from, to) => {
        const found = [];
        for (let n = from; n <= to; n++) {
          const info = book.pageInfo[n];
          if (!info || (info.coloring && !tail.includes(n)) || n === book.pageCount) continue; // the last page is the back cover
          const c = await loadPageCanvas(book, n, DETECT_EDGE);
          try {
            const t = findTiles(c);
            if (t.length) found.push({ page: n, tiles: t, ar: c.width / c.height });
          } finally { c.width = c.height = 0; }
        }
        return found;
      };
      // A page whose pictures all ran together in pairs: cut them by the
      // size the book's other answer pictures have.
      const evenOut = (found) => {
        const all = found.flatMap((f) => f.tiles).filter((q) => !q.solid);
        if (all.length < 6) return found;
        const mid = (arr) => [...arr].sort((a, b) => a - b)[arr.length >> 1];
        const mw = mid(all.map((q) => q.w)), mh = mid(all.map((q) => q.h));
        // (pictures found as separate blocks are never cut: a big one is just big)
        return found.map((f) => (f.tiles.some((q) => q.solid) ? f : { ...f, tiles: cutBy(f.tiles, mw, mh) }));
      };
      const pick = (found0) => {
        const found = evenOut(found0);
        // Pages with several pictures are answer pages for sure; a page with
        // one picture counts only in a run of them (one answer per page).
        const multi = found.filter((f) => f.tiles.length >= 2);
        const use = multi.length ? multi : found.length >= 4 ? found : [];
        return use.flatMap((f) => f.tiles.map((t) => ({ page: f.page, ar: f.ar, ...t })));
      };
      const enough = (t) => t.length >= Math.min(4, real.length);
      let tiles = pick(await read(last + 1, book.pageCount));
      if (!enough(tiles)) tiles = pick(await read(first + 1, book.pageCount));
      // Some books print a picture across two pages (left half on one page,
      // right half on the next) and show it whole, wide, in the answers.
      // When that makes the count come out right, each wide picture is two
      // answers: its left half and its right half.
      const wide = tiles.filter((t) => (t.w * (t.ar || 0.7)) / t.h > 1.2);
      if (wide.length && Math.abs(real.length - (tiles.length + wide.length)) < Math.abs(real.length - tiles.length)) {
        tiles = tiles.flatMap((t) => (wide.includes(t) ? [{ ...t, w: t.w / 2, half: 'left' }, { ...t, x: t.x + t.w / 2, w: t.w / 2, half: 'right' }] : [t]));
      }
      const ok = enough(tiles);
      await dbPut('thumbs', key(book.id), { sig, tiles: ok ? tiles : null, tail }).catch(() => {});
      return ok ? { tiles, coloring: real } : null;
    })().catch((e) => { console.warn('Could not read the answer pages', e); jobs.delete(book.id); return null; });
    jobs.set(book.id, p);
  }
  return jobs.get(book.id);
}

// Which answer picture goes with which page. By default the k-th coloring
// page gets the k-th picture, but a book can throw that count off (a picture
// on the first answer page that isn't an answer, a coloring page read as
// something else): each page's picture is then checked against the page
// itself (see matchAnswer), and a shift found on one page carries on to the
// pages after it.
const mapKey = (bookId) => `${bookId}:answermap`;
const maps = new Map(); // bookId -> { pages: { n: tile index }, shifts: [[from page, shift]] }

async function answerMap(bookId) {
  if (!maps.has(bookId)) {
    const m = await dbGet('thumbs', mapKey(bookId)).catch(() => null);
    // a map made from an older reading of the answer pages points at the wrong pictures
    maps.set(bookId, m && m.pages && m.v === ANSWERS_VERSION ? m : { pages: {}, shifts: [], v: ANSWERS_VERSION });
  }
  return maps.get(bookId);
}

/** Half of an answer picture: a picture printed across two pages. */
function halfOf(t, part) {
  if (!part) return t;
  if (part === 'left') return { ...t, w: t.w / 2 };
  if (part === 'right') return { ...t, x: t.x + t.w / 2, w: t.w / 2 };
  if (part === 'top') return { ...t, h: t.h / 2 };
  if (part === 'bottom') return { ...t, y: t.y + t.h / 2, h: t.h / 2 };
  return t;
}

/** Index of the answer picture used for coloring page n, or -1. */
export async function answerIndex(book, n) {
  const a = await bookAnswers(book);
  if (!a) return -1;
  const m = await answerMap(book.id);
  if (m.pages[n] != null) return m.pages[n] < a.tiles.length ? m.pages[n] : -1;
  const k = a.coloring.indexOf(n);
  if (k < 0) return -1;
  // the shift found on the nearest page before this one
  let shift = 0, from = -1;
  for (const [p, s] of m.shifts) if (p <= n && p > from) { from = p; shift = s; }
  const i = k + shift;
  return i >= 0 && i < a.tiles.length ? i : -1;
}

/**
 * Settle which answer picture is page n's: index i (chosen by matching, or
 * by hand with `byHand`). Pages after it that haven't been settled follow
 * the same shift.
 */
export async function setAnswerIndex(book, n, i, byHand = false, part = null) {
  const a = await bookAnswers(book);
  if (!a) return;
  const k = a.coloring.indexOf(n);
  if (i < 0 || i >= a.tiles.length) return;
  const m = await answerMap(book.id);
  m.pages[n] = i;
  if (part) (m.part ||= {})[n] = part; else if (m.part) delete m.part[n];
  if (byHand) (m.hand ||= {})[n] = 1;
  m.shifts = m.shifts.filter(([p]) => p !== n);
  // (a page that wasn't counted as a coloring page keeps its pick to itself)
  if (k >= 0) m.shifts.push([n, i - k]);
  await dbPut('thumbs', mapKey(book.id), m).catch(() => {});
}

/** Has page n's answer picture been settled (checked or picked by hand)? */
export async function answerSettled(book, n) {
  const m = await answerMap(book.id);
  return m.pages[n] != null;
}

/** How many answer pictures the book has (0 when none). */
export async function answerCount(book) {
  const a = await bookAnswers(book);
  return a ? a.tiles.length : 0;
}

/** The answer picture for coloring page n: { page, x, y, w, h } or null. */
export async function answerTile(book, n) {
  const a = await bookAnswers(book);
  if (!a) return null;
  const i = await answerIndex(book, n);
  if (i < 0) return null;
  const m = await answerMap(book.id);
  return halfOf(a.tiles[i], m.part?.[n]);
}

/** Answer picture i of the book as a canvas, about `px` on its long side. */
export async function answerTileCanvas(book, i, px = 900, part = null) {
  const a = await bookAnswers(book);
  const t = a?.tiles[i] && halfOf(a.tiles[i], part);
  if (!t) return null;
  const blob = await dbGet('files', book.id);
  const doc = await openPdf(book.id, blob);
  return renderPdfRegion(doc, t.page, t, Math.min(6000, px / Math.max(t.w, t.h, 0.05)));
}

/**
 * Check that page n has the right answer picture: try the pictures around
 * the one it would get, and keep the one that lines up with the page's
 * shapes clearly best (fit(canvas) gives how well, 0 to 1). Settles the
 * page either way, so this runs once per page. Returns true if the picture
 * changed.
 */
export async function matchAnswer(book, n, fit, span = 3) {
  const a = await bookAnswers(book);
  if (!a || a.coloring.indexOf(n) < 0) return false;
  if (await answerSettled(book, n)) return false;
  const cur = await answerIndex(book, n);
  const k = a.coloring.indexOf(n);
  const mid = cur >= 0 ? cur : Math.min(a.tiles.length - 1, k);
  const score = new Map();
  const tryOne = async (i, part = null) => {
    const key = `${i}:${part || ''}`;
    if (i < 0 || i >= a.tiles.length || score.has(key)) return score.get(key) ?? -1;
    const c = await answerTileCanvas(book, i, 900, part);
    let v = -1;
    try { v = c ? fit(c) : -1; } finally { if (c) c.width = c.height = 0; }
    score.set(key, v);
    return v;
  };
  const here = await tryOne(mid);
  // a clear fit: nothing more to look at
  if (here >= 0.86) { await setAnswerIndex(book, n, mid); return false; }
  let best = mid, bv = here;
  for (let d = 1; d <= span; d++) {
    for (const i of [mid - d, mid + d]) {
      const v = await tryOne(i);
      if (v > bv) { bv = v; best = i; }
    }
    if (bv >= 0.86 && best !== mid) break;
  }
  // No whole picture fits well: the page may be half of a picture printed
  // across two pages (side by side, or one above the other). Try halves.
  if (bv < 0.8) {
    let hb = -1, hp = null, hv = bv;
    for (const i of new Set([mid - 1, mid, mid + 1, best])) {
      if (!a.tiles[i] || a.tiles[i].half) continue;
      for (const part of ['left', 'right', 'top', 'bottom']) {
        const v = await tryOne(i, part);
        if (v > hv) { hv = v; hb = i; hp = part; }
      }
    }
    if (hp && hv >= 0.8 && hv - Math.max(0, bv) >= 0.06) {
      await setAnswerIndex(book, n, hb, false, hp);
      return true;
    }
  }
  const pick = best !== mid && bv >= 0.8 && bv - Math.max(0, here) >= 0.06 ? best : mid;
  await setAnswerIndex(book, n, pick);
  return pick !== mid;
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
// pages made from a picture also keep the page as it looks all colored in
const coloredKey = (bookId, n) => `${bookId}:colored:${n}`;

/**
 * The answer picture for page n as { src: image URL, mine, colored: image URL
 * of the page all colored in, if there is one } or null. An
 * answer you added yourself (mine) comes first; otherwise a PDF book's own
 * answer pages are used.
 */
export async function answerUrl(book, n) {
  const own = await dbGet('files', mineKey(book.id, n)).catch(() => null);
  if (own) {
    const colored = await dbGet('files', coloredKey(book.id, n)).catch(() => null);
    return { src: URL.createObjectURL(own), mine: true, colored: colored ? URL.createObjectURL(colored) : null };
  }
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

/** Keep how page n looks all colored in, beside its answer. */
export async function saveColored(bookId, n, canvas) {
  await dbPut('files', coloredKey(bookId, n), await canvasToBlob(canvas, 'image/jpeg', 0.9));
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
/** Cut pictures about twice the usual width (or height) mw x mh in two. */
function cutBy(t, mw, mh) {
  const out = [];
  for (const q of t) {
    const kx = q.w > mw * 1.7 && q.w < mw * 2.4 ? 2 : 1, ky = q.h > mh * 1.7 && q.h < mh * 2.4 ? 2 : 1;
    const gx = kx > 1 ? Math.max(0, q.w - 2 * mw) : 0, gy = ky > 1 ? Math.max(0, q.h - 2 * mh) : 0;
    for (let j = 0; j < ky; j++) for (let i = 0; i < kx; i++) {
      const w = kx > 1 ? (q.w - gx) / 2 : q.w, h = ky > 1 ? (q.h - gy) / 2 : q.h;
      out.push({ x: q.x + i * (w + gx), y: q.y + j * (h + gy), w, h });
    }
  }
  // reading order: rows top to bottom, left to right in each
  return out.sort((a, b) => (Math.abs(a.y - b.y) < mh * 0.5 ? a.x - b.x : a.y - b.y));
}

export function findTiles(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  // Work on a small grid: a cell is "print" if it holds clearly non-white ink.
  const S = 4, gw = Math.ceil(W / S), gh = Math.ceil(H / S);
  const cell = new Uint8Array(gw * gh);
  // paper brightness (scans are often a little gray), for finding pale pictures
  const hist = new Uint32Array(256);
  for (let i = 0; i < W * H * 4; i += 4 * 7) hist[Math.max(d[i], d[i + 1], d[i + 2])]++;
  let paper = 255;
  { let acc = 0, tot = 0; for (const v of hist) tot += v; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= tot * 0.2) { paper = v; break; } } }
  const faint = new Uint8Array(gw * gh); // any ink at all, even pale
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4, r = d[o], g = d[o + 1], b = d[o + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx < 225 || mx - mn > 35) cell[((y / S) | 0) * gw + ((x / S) | 0)]++;
    if (mx < paper - 14 || mx - mn > 16) faint[((y / S) | 0) * gw + ((x / S) | 0)]++;
  }
  // The pictures sit in a grid with blank gutters between them: find the
  // runs of columns and rows that hold print (small gaps, like the one
  // between a picture and its key strip, are bridged), drop thin runs
  // (headings, captions), and take each grid cell's block of print.
  const isOn = (v) => v >= 3;
  // Pictures packed close together (gutters a few pixels wide, captions
  // between the rows) run into one block at the usual settings: then look
  // again with smaller bridges and a higher bar for what counts as print.
  // The reading with the most pictures wins, as long as they're about one
  // size (a picture split into pieces wouldn't be).
  let best = [];
  for (const [bridgeShare, bar] of [[0.012, 0.03], [0.004, 0.12], [0, 0.25]]) {
    const t = splitPairs(tilesWith(bridgeShare, bar));
    if (t.length < 2) { if (!best.length && t.length) best = t; continue; }
    const areas = t.map((q) => q.w * q.h).sort((a, b) => a - b);
    const med = areas[areas.length >> 1];
    const even = t.filter((q) => q.w * q.h >= med * 0.6 && q.w * q.h <= med * 1.6);
    if (even.length >= 2 && even.length > (best.length >= 2 ? best.length : 1)) best = even;
  }
  // Pictures of different sizes laid out like a magazine page (a big one
  // beside two small ones) don't sit in a grid: take each separate block of
  // print instead, in reading order. Used when it finds at least as many.
  const blocks = blockTiles();
  if (blocks.length >= 2 && blocks.length >= best.length) return blocks;
  // one picture alone has to be a big one (a whole answer page)
  if (best.length === 1 && best[0].w * best[0].h < 0.3) return [];
  return best;

  function blockTiles() {
    // print cells (any ink at all, so pale parts of a picture count; the
    // gutters between pictures are clean paper)
    const on = new Uint8Array(gw * gh);
    for (let i = 0; i < on.length; i++) if (faint[i] >= 3) on[i] = 1;
    const grown = on;
    const comp = new Int32Array(gw * gh), boxes = [], st = [];
    for (let i = 0; i < comp.length; i++) {
      if (!grown[i] || comp[i]) continue;
      const id = boxes.length + 1;
      const b = { x0: gw, y0: gh, x1: -1, y1: -1, n: 0 };
      comp[i] = id; st.push(i);
      while (st.length) {
        const q = st.pop(), qx = q % gw, qy = (q / gw) | 0;
        if (on[q]) { b.n++; if (qx < b.x0) b.x0 = qx; if (qx > b.x1) b.x1 = qx; if (qy < b.y0) b.y0 = qy; if (qy > b.y1) b.y1 = qy; }
        if (qx > 0 && grown[q - 1] && !comp[q - 1]) { comp[q - 1] = id; st.push(q - 1); }
        if (qx < gw - 1 && grown[q + 1] && !comp[q + 1]) { comp[q + 1] = id; st.push(q + 1); }
        if (qy > 0 && grown[q - gw] && !comp[q - gw]) { comp[q - gw] = id; st.push(q - gw); }
        if (qy < gh - 1 && grown[q + gw] && !comp[q + gw]) { comp[q + gw] = id; st.push(q + gw); }
      }
      boxes.push(b);
    }
    // Pictures touching through a thin bridge (a frame line, a caption)
    // come out as one block: cut a block wherever a column (or row) across
    // it is nearly empty.
    const split = (b, depth = 0) => {
      if (b.x1 < 0 || depth > 6) return [b];
      for (const across of [false, true]) {
        const len = across ? b.y1 - b.y0 + 1 : b.x1 - b.x0 + 1;
        const span = across ? b.x1 - b.x0 + 1 : b.y1 - b.y0 + 1;
        // a gutter: hardly any pale ink, or almost no real ink and not much pale
        const prof = new Uint32Array(len), strong = new Uint32Array(len);
        for (let y = b.y0; y <= b.y1; y++) for (let x = b.x0; x <= b.x1; x++) {
          const k = across ? y - b.y0 : x - b.x0;
          if (on[y * gw + x]) prof[k]++;
          if (isOn(cell[y * gw + x])) strong[k]++;
        }
        const gap = (i) => prof[i] <= span * 0.15 || (strong[i] <= span * 0.02 && prof[i] <= span * 0.5);
        let cut = -1, cutEnd = -1;
        for (let i = 2; i < len - 2 && cut < 0; i++) {
          if (!gap(i)) continue;
          let j = i; while (j < len - 2 && gap(j)) j++;
          // both sides big enough to be pictures
          if (i >= len * 0.15 && j <= len * 0.85) { cut = i; cutEnd = j; }
          i = j;
        }
        if (cut < 0) continue;
        const parts = [];
        for (const [a0, a1] of [[0, cut - 1], [cutEnd, len - 1]]) {
          const q = { x0: gw, y0: gh, x1: -1, y1: -1, n: 0 };
          const X0 = across ? b.x0 : b.x0 + a0, X1 = across ? b.x1 : b.x0 + a1;
          const Y0 = across ? b.y0 + a0 : b.y0, Y1 = across ? b.y0 + a1 : b.y1;
          for (let y = Y0; y <= Y1; y++) for (let x = X0; x <= X1; x++) {
            if (!on[y * gw + x]) continue;
            q.n++; if (x < q.x0) q.x0 = x; if (x > q.x1) q.x1 = x; if (y < q.y0) q.y0 = y; if (y > q.y1) q.y1 = y;
          }
          parts.push(...split(q, depth + 1));
        }
        return parts;
      }
      return [b];
    };
    const pieces = boxes.flatMap((b) => split(b));
    // pictures: big, solid blocks (not captions, page numbers or a frame)
    let pics = pieces.filter((b) => {
      if (b.x1 < 0) return false;
      const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1, a = bw / bh;
      return bw * bh >= gw * gh * 0.012 && b.n >= bw * bh * 0.6 && a >= 0.3 && a <= 3 && bw < gw * 0.97 && bh < gh * 0.97;
    });
    // a block inside another one is part of it; of two that mostly overlap,
    // keep the more solid one
    const area = (b) => (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1);
    const overlap = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
    pics = pics.filter((b) => !pics.some((o) => {
      if (o === b || overlap(o, b) < Math.min(area(o), area(b)) * 0.5) return false;
      const fb = b.n / area(b), fo = o.n / area(o);
      return fo > fb || (fo === fb && pics.indexOf(o) < pics.indexOf(b));
    }));
    // much smaller than the other pictures: a key strip or a logo
    const areas = pics.map(area).sort((a, b) => a - b), medA = areas[areas.length >> 1];
    pics = pics.filter((b) => area(b) >= medA * 0.35);
    if (pics.length < 2) return [];
    // most of the page's print should be in them (else it's not a page of pictures)
    const inPics = pics.reduce((t, b) => t + b.n, 0);
    let all = 0; for (let i = 0; i < on.length; i++) all += on[i];
    if (inPics < all * 0.75) return [];
    return readingOrder(pics).map((b) => ({ x: (b.x0 * S) / W, y: (b.y0 * S) / H, w: ((b.x1 - b.x0 + 1) * S) / W, h: ((b.y1 - b.y0 + 1) * S) / H, solid: true }));
  }

  // Cut the page into bands across, then columns, and so on (how a
  // magazine page is read): a big picture beside a column of small ones
  // comes before the ones under it in that column.
  function readingOrder(list) {
    if (list.length <= 1) return list;
    for (const across of [true, false]) {
      const lo = across ? 'y0' : 'x0', hi = across ? 'y1' : 'x1';
      const sorted = [...list].sort((a, b) => a[lo] - b[lo]);
      const groups = [[sorted[0]]];
      let reach = sorted[0][hi];
      for (const b of sorted.slice(1)) {
        if (b[lo] > reach) groups.push([b]); else groups[groups.length - 1].push(b);
        reach = Math.max(reach, b[hi]);
      }
      if (groups.length > 1) return groups.flatMap(readingOrder);
    }
    return [...list].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  }

  // Two pictures run together (a gutter too thin to see) come out about
  // twice as wide (or tall) as the others: cut them in two.
  function splitPairs(t) {
    if (t.length < 3) return t;
    const mid = (arr) => [...arr].sort((a, b) => a - b)[arr.length >> 1];
    return cutBy(t, mid(t.map((q) => q.w)), mid(t.map((q) => q.h)));
  }

  function tilesWith(bridgeShare, bar) {
  const runs = (prof, len, other, minShare) => {
    const out = [], bridge = bridgeShare ? Math.max(1, Math.round(len * bridgeShare)) : 0;
    let start = -1, lastOn = -1e9;
    for (let i = 0; i <= len; i++) {
      const on = i < len && prof[i] > other * bar;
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
      if (a < 0.45 || a > 1.7) continue;
      out.push({ x: (x0 * S) / W, y: (y0 * S) / H, w: (bw * S) / W, h: (bh * S) / H });
    }
  }
  return out;
  }
}
