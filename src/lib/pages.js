import { dbGet, dbPut, dbAll, dbKeys, newId, requestPersistence } from './db.js';
import { openPdf, renderPdfPage, makeHiResSampler } from './pdf.js';
import { blobToCanvas, makeThumb } from './imageproc.js';

export const pageKey = (bookId, n) => `${bookId}:${n}`;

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

export async function importPdf(file, onStatus) {
  await requestPersistence();
  const id = newId();
  onStatus?.('Reading PDF…');
  const doc = await openPdf(id, file);
  const pageCount = doc.numPages;
  onStatus?.(`Saving ${Math.round(file.size / 1048576)} MB on this device…`);
  await dbPut('files', id, file);
  const name = file.name.replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Coloring book';
  const book = { id, name, kind: 'pdf', pageCount, addedAt: Date.now(), size: file.size };
  await dbPut('books', id, book);
  return book;
}

export async function listBooks() {
  const books = await dbAll('books');
  return books.sort((a, b) => b.addedAt - a.addedAt);
}

export async function createPhotoBook(name = 'Photo pages') {
  const id = newId();
  const book = { id, name, kind: 'photos', pageCount: 0, addedAt: Date.now(), size: 0 };
  await dbPut('books', id, book);
  return book;
}

/** Append a straightened photo page to a photo book. Returns the page number. */
export async function addPhotoPage(bookId, canvas, palette) {
  await requestPersistence();
  const book = await dbGet('books', bookId);
  const n = book.pageCount + 1;
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', 0.92));
  await dbPut('files', `${bookId}:img:${n}`, blob);
  await dbPut('thumbs', pageKey(bookId, n), await makeThumb(canvas));
  if (palette?.length) await dbPut('progress', pageKey(bookId, n), { palette, updatedAt: Date.now() });
  await dbPut('books', bookId, { ...book, pageCount: n, size: (book.size || 0) + blob.size });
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

export function getThumb(book, n) {
  const key = pageKey(book.id, n);
  return dbGet('thumbs', key).then((cached) => {
    if (cached) return cached;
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
