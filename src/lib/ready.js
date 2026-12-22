// "Get pages ready": works out every page of a book ahead of time (its clean
// copy and its numbers), so each opens quickly the first time. Meant for when
// the iPad is charging. A page already made ready is skipped, so it can be
// stopped and picked up again.

import { dbGet, dbPut, dbKeys } from './db.js';
import { Painter } from './painter.js';
import { loadPageCanvas, isColoringPage, isFreeBook, pageKey, splitKey } from './pages.js';
import { cleanStep, keyPalette, readNumbers, joinOf } from './pageprep.js';
import { CLEAN_VERSION } from './trace.js';

const okKey = (bookId, n) => `${bookId}:${n}:ok`;
const tagOf = (book, n, s) => [CLEAN_VERSION, isFreeBook(book) ? 'free' : __READER__, s.quality, s.threshold, s.gap ?? 1, s.redraw !== false, joinOf(book, n), JSON.stringify(book.keyArea || '')].join('|');

/** Note that page n has been worked out (also when it was simply opened). */
export const markReady = (book, n, settings) => dbPut('thumbs', okKey(book.id, n), tagOf(book, n, settings));

/** The coloring pages of a PDF book that aren't ready yet, and how many there are in all. */
export async function notReady(book, settings) {
  if (book.kind !== 'pdf') return { todo: [], total: 0 };
  const pages = [];
  for (let n = 1; n <= book.pageCount; n++) if (isColoringPage(book, n)) pages.push(n);
  const tags = await Promise.all(pages.map((n) => dbGet('thumbs', okKey(book.id, n)).catch(() => null)));
  return { todo: pages.filter((n, i) => tags[i] !== tagOf(book, n, settings)), total: pages.length };
}

/** A painter that is never shown. */
function hiddenPainter() {
  const view = document.createElement('div'), stage = document.createElement('div');
  view.append(stage);
  const c = () => document.createElement('canvas');
  const p = new Painter(view, stage, c(), c(), c(), {});
  window.removeEventListener('keydown', p.keyDown); // no undo or zoom keys here
  return p;
}

/**
 * Make pages ready one after another. onPage(done) after each one; signal:
 * AbortSignal to stop. Resolves { done, failed, full } (full: out of space).
 */
export async function getReady(book, settings, todo, onPage, signal) {
  const out = { done: 0, failed: 0, full: false };
  const ok = () => !signal.aborted;
  // Keep the screen on (an iPad that locks itself stops the app).
  let lock = null;
  const hold = async () => {
    if (document.visibilityState !== 'visible' || !ok()) return;
    try { lock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed: carries on until it locks */ }
    if (!ok()) lock?.release().catch(() => {});
  };
  hold();
  document.addEventListener('visibilitychange', hold);
  // colors changed by hand on a page: its numbers are read with those
  const saved = (await dbKeys('progress')).map(String).filter((k) => k.startsWith(book.id + ':'));
  try {
    for (const n of todo) {
      if (!ok()) break;
      const p = hiddenPainter();
      try {
        const canvas = await loadPageCanvas(book, n, settings.quality);
        if (!ok()) { canvas.width = canvas.height = 0; break; }
        p.free = isFreeBook(book);
        let clean = null;
        const step = cleanStep(book, n, settings);
        const good = await p.setPage(canvas, settings, { photo: false, asIs: false, prepare: step ? async (job) => (clean = await step(job)) : null });
        canvas.width = canvas.height = 0;
        if (!good || !ok()) break;
        await clean?.saved;
        if (!p.free) {
          let pal = null;
          for (const k of saved) if (!pal?.length && splitKey(k).base === pageKey(book.id, n)) pal = (await dbGet('progress', k))?.palette;
          if (!pal?.length) pal = keyPalette(p, book).pal;
          const r = await readNumbers(p, book, n, pal.map((s) => s.code), ok);
          if (!r) break;
          await r.saved;
        }
        await markReady(book, n, settings);
        out.done++;
      } catch (e) {
        console.warn('Could not get page ready', n, e);
        if (e?.name === 'QuotaExceededError') { out.full = true; break; }
        out.failed++;
      } finally { p.destroy(); }
      onPage?.(out.done + out.failed);
      await new Promise((r) => setTimeout(r, 60)); // let taps through
    }
  } finally {
    document.removeEventListener('visibilitychange', hold);
    lock?.release?.().catch(() => {});
  }
  return out;
}
