import { dbGet, dbPut, dbAll, dbKeys, newId, requestPersistence } from './db.js';
import { openPdf, renderPdfPage, makeHiResSampler, scanPdfPage } from './pdf.js';
import { blobToCanvas, makeThumb, detectLegend, colorfulShare } from './imageproc.js';
import { findKeyPalette, distinctColors } from './key.js';

export const pageKey = (bookId, n) => `${bookId}:${n}`;
/** A kid's own progress on a page ("book:page|name"); no name = the page's shared record. */
export const kidKey = (bookId, n, kid) => (kid ? `${pageKey(bookId, n)}|${kid}` : pageKey(bookId, n));
/** Parts of a progress key: { base (book:page), bookId, page, kid }. */
export function splitKey(k) {
  const [base, kid] = String(k).split('|');
  const i = base.lastIndexOf(':');
  return { base, bookId: base.slice(0, i), page: Number(base.slice(i + 1)), kid: kid || null };
}

/** Render a page of any book at the working resolution. */
export async function loadPageCanvas(book, n, quality) {
  if (book.kind === 'pdf') {
    const blob = await dbGet('files', book.id);
    if (!blob) throw new Error('The PDF for this book is missing. Try importing it again.');
    const doc = await openPdf(book.id, blob);
    return renderPdfPage(doc, n, quality);
  }
  const blob = await dbGet('files', `${book.id}:img:${n}`);
  if (!blob) throw new Error('This photo page is missing.');
  return blobToCanvas(blob);
}

/**
 * Import a PDF. style 'free' = a plain coloring book (pick any color), else
 * color by number.
 */
export async function importPdf(file, onStatus, style = null) {
  await requestPersistence();
  const id = newId();
  onStatus?.('Reading PDF…');
  const doc = await openPdf(id, file);
  const pageCount = doc.numPages;
  onStatus?.(`Saving ${Math.round(file.size / 1048576)} MB on this device…`);
  await dbPut('files', id, file);
  const name = bookName(file.name);
  const book = { id, name, kind: 'pdf', pageCount, addedAt: Date.now(), size: file.size, ...(style === 'free' ? { style: 'free' } : {}) };
  await dbPut('books', id, book);
  return book;
}

/**
 * A short, readable name from the file's name: download ids, "(1)" copies
 * and the series words that every book of a series shares are left out
 * ("765929333-Coloriages-Mysteres-Famille-CYDEM-Disney.pdf" -> "Famille").
 */
export function bookName(file) {
  let n = file.replace(/\.pdf$/i, '').replace(/\(\d+\)/g, ' ').replace(/[-_.]+/g, ' ');
  n = n.replace(/^\s*\d{5,}\s*/, ' ');
  const words = /\b(coloriages?|myst[eè]res?|cydem|disney|cm|cbn|colorear)\b/gi;
  const short = n.replace(words, ' ').replace(/\s+/g, ' ').trim();
  n = (short.length >= 3 ? short : n).replace(/\s+/g, ' ').trim();
  // ALL CAPS reads as shouting on a shelf: Best Of Pixar
  if (n === n.toUpperCase()) n = n.toLowerCase().replace(/(^|\s)(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  return n ? n[0].toUpperCase() + n.slice(1) : 'Coloring book';
}

export async function listBooks() {
  const books = await dbAll('books');
  // Books added before names were tidied keep their file's name ("765929333
  // Coloriages Mysteres Famille CYDEM Disney"): tidy those once. A name that
  // doesn't look like a file name (one typed in by hand) is left alone.
  for (const b of books) {
    if (b.tidied || !b.name) continue;
    const looksLikeFile = /^\s*\d{5,}\b|\bcydem\b|\bcoloriages?\s+myst|\(\d+\)\s*$|^[^a-z]*[A-Z]{4,}[^a-z]*$/i.test(b.name) && (/\d{5,}|cydem|coloriages?|\(\d+\)/i.test(b.name) || b.name === b.name.toUpperCase());
    const name = looksLikeFile ? bookName(b.name) : b.name;
    b.tidied = true;
    if (name !== b.name) b.name = name;
    await dbPut('books', b.id, b).catch(() => {});
  }
  return books.sort((a, b) => b.addedAt - a.addedAt);
}

export async function createPhotoBook(name = 'Photo pages', style = null) {
  const id = newId();
  const book = { id, name, kind: 'photos', pageCount: 0, addedAt: Date.now(), size: 0, ...(style === 'free' ? { style: 'free' } : {}) };
  await dbPut('books', id, book);
  return book;
}

/** Append a straightened photo page to a photo book. Returns the page number. */
export async function addPhotoPage(bookId, canvas, palette, info = null) {
  await requestPersistence();
  const book = await dbGet('books', bookId);
  const n = book.pageCount + 1;
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', 0.92));
  await dbPut('files', `${bookId}:img:${n}`, blob);
  await dbPut('thumbs', pageKey(bookId, n), await makeThumb(canvas));
  if (palette?.length) await dbPut('progress', pageKey(bookId, n), { palette, updatedAt: Date.now() });
  // info: { digital, srcScale, srcH } of the image the page came from.
  const photoInfo = info ? { ...(book.photoInfo || {}), [n]: info } : book.photoInfo;
  await dbPut('books', bookId, { ...book, pageCount: n, size: (book.size || 0) + blob.size, ...(photoInfo ? { photoInfo } : {}) });
  return n;
}

/** Keys of pages that have saved paint. */
export async function progressKeys() {
  return new Set((await dbKeys('progress')).map(String));
}

// ---- thumbnails (rendered lazily, two at a time, cached in IndexedDB) ----

const queue = [];
let active = 0;

function pump() {
  while (active < 2 && queue.length) {
    const job = queue.shift();
    active++;
    job().finally(() => { active--; pump(); });
  }
}

const blankChecked = new Set();

export function getThumb(book, n) {
  const key = pageKey(book.id, n);
  return dbGet('thumbs', key).then((cached) => {
    // A tiny cached picture is a blank white page: one saved before the app
    // could decode JPEG 2000 scans. Those are drawn again (once).
    if (cached && !(cached.size < 2500 && book.kind === 'pdf' && !blankChecked.has(key))) return cached;
    blankChecked.add(key);
    if (book.kind !== 'pdf') return null;
    return new Promise((resolve, reject) => {
      queue.push(async () => {
        try {
          const blob = await dbGet('files', book.id);
          const doc = await openPdf(book.id, blob);
          const c = await renderPdfPage(doc, n, 420);
          const t = await makeThumb(c, 300);
          c.width = c.height = 0;
          await dbPut('thumbs', key, t);
          resolve(t);
        } catch (e) { reject(e); }
      });
      pump();
    });
  });
}

/** Sharper crop provider for code reading (PDF books only). */
export async function hiResSampler(book, n, workW, workH) {
  if (book.kind !== 'pdf') return null;
  const blob = await dbGet('files', book.id);
  const doc = await openPdf(book.id, blob);
  return makeHiResSampler(doc, n, workW, workH);
}

// ---- difficulty: pages sorted by how many colors their key has ----

const SCAN_VERSION = 6; // 3: key reader finds touching, pale and textured swatches; 4: covers aren't coloring pages; 5: a drawing that runs down to the key is no longer read as the key; 6: touching swatches on scanned (JPEG) pages are all counted
const scans = new Map(); // bookId -> promise

/** Pages of a book that still need scanning. */
function unscanned(book) {
  const info = book.scanV === SCAN_VERSION ? book.pageInfo || {} : {};
  const out = [];
  // pages from before pixel (grid) pages were recognized get one more look
  const recheck = book.kind === 'pdf' && book.style !== 'free';
  for (let n = 1; n <= book.pageCount; n++) {
    const p = info[n];
    if (!p || (recheck && !p.coloring && !p.g && !p.failed)) out.push(n);
  }
  return out;
}

export function needsScan(book) {
  return unscanned(book).length > 0;
}

/**
 * Scan a book's pages in the background (once; results are saved with the
 * book). onProgress(done, total) is called as pages finish.
 */
export function scanBook(bookId, onProgress) {
  if (scans.has(bookId)) {
    const p = scans.get(bookId);
    if (onProgress) p.listeners.add(onProgress);
    return p;
  }
  const listeners = new Set(onProgress ? [onProgress] : []);
  const p = (async () => {
    let book = await dbGet('books', bookId);
    if (!book) return null;
    const todo = unscanned(book);
    const info = book.scanV === SCAN_VERSION ? { ...(book.pageInfo || {}) } : {};
    const total = book.pageCount;
    let done = total - todo.length;
    const doc = book.kind === 'pdf' ? await openPdf(book.id, await dbGet('files', book.id)) : null;
    let unsaved = 0;
    for (const n of todo) {
      try {
        if (doc) {
          const r = await scanPdfPage(doc, n, { detectLegend, colorfulShare, makeThumb, findKeyPalette, distinctColors });
          info[n] = { colors: r.colors, coloring: r.coloring, drawing: r.drawing, g: 1 };
          if (!(await dbGet('thumbs', pageKey(bookId, n)))) await dbPut('thumbs', pageKey(bookId, n), r.thumb);
        } else {
          const blob = await dbGet('files', `${bookId}:img:${n}`);
          const c = await blobToCanvas(blob);
          const img = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);
          const colors = detectLegend(img, true).length;
          info[n] = { colors, coloring: colors >= 3 };
          c.width = c.height = 0;
        }
      } catch (e) {
        console.warn('scan failed for page', n, e);
        info[n] = { colors: 0, coloring: false, failed: true };
      }
      done++;
      unsaved++;
      for (const l of listeners) l(done, total);
      if (unsaved >= 5 || done === total) {
        book = (await dbGet('books', bookId)) || book; // merge with any rename
        await dbPut('books', bookId, { ...book, pageInfo: { ...info }, scanV: SCAN_VERSION });
        unsaved = 0;
      }
    }
    return info;
  })();
  p.listeners = listeners;
  scans.set(bookId, p);
  p.finally(() => scans.delete(bookId));
  return p;
}

/** A book's page facts from the current scan (empty until it's rescanned). */
export const pageFacts = (book) => (book.scanV === SCAN_VERSION ? book.pageInfo || {} : {});

/** Fixed difficulty levels by number of colors in the page's key. */
export const LEVEL_RANGES = { easy: '1–8', medium: '9–16', hard: '17+' };
export const levelOf = (colors) => (colors <= 8 ? 'easy' : colors <= 16 ? 'medium' : 'hard');

/** A book's coloring pages with their color counts, and the fixed levels. */
export function difficultyOf(book) {
  // Counts from an older scan aren't shown; the rescan fills them in.
  const info = book.scanV === SCAN_VERSION ? book.pageInfo || {} : {};
  const pages = Object.entries(info)
    .filter(([, v]) => v.coloring)
    .map(([n, v]) => ({ page: Number(n), colors: v.colors }));
  return { pages, level: levelOf, ranges: LEVEL_RANGES };
}

/**
 * Pages worth showing: coloring pages only, once the book has been scanned
 * (cover, title/intro and answer pages are hidden). Photo pages are always
 * shown. Before the scan finishes, every page is shown.
 */
export function isColoringPage(book, n) {
  if (book.kind !== 'pdf') return true;
  // a page the grown-up showed or hid by hand stays that way
  if (book.shown && n in book.shown) return !!book.shown[n];
  const info = book.scanV === SCAN_VERSION ? book.pageInfo?.[n] : null;
  if (!info) return true;
  // a plain coloring book: any line-art page (no color key needed)
  if (isFreeBook(book)) return !!(info.drawing ?? info.coloring);
  return !!info.coloring;
}

/** A plain coloring book: kids pick any color, no numbers. */
export const isFreeBook = (book) => book?.style === 'free';

/** Next / previous coloring page from n (dir = +1 or -1), or null. */
export function stepPage(book, n, dir) {
  for (let k = n + dir; k >= 1 && k <= book.pageCount; k += dir) if (isColoringPage(book, k)) return k;
  return null;
}
