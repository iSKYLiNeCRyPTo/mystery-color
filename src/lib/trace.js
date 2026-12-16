// Preparing a clean page: the crop and the redrawn lines, worked out once per
// page in a background worker and kept on the device.

import { dbGet, dbPut } from './db.js';
import { REDRAW_VERSION, prepare } from './redraw.js';

let worker = null; // null = not started, false = not available
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker === false) return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./redraw.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.error) p.reject(new Error(e.data.error));
      else p.resolve(e.data.result);
    };
    worker.onerror = (e) => {
      e.preventDefault?.();
      for (const p of pending.values()) p.reject(new Error('worker failed'));
      pending.clear();
      worker.terminate();
      worker = false;
    };
  } catch {
    worker = false;
  }
  return worker || null;
}

async function run(job) {
  const w = getWorker();
  if (w) {
    try {
      return await new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        w.postMessage({ id, job }); // copied, so the main thread can fall back
      });
    } catch (e) {
      console.warn('Redraw worker failed, preparing on this thread', e);
    }
  }
  return prepare(job);
}

const cacheKey = (bookId, n) => `${bookId}:${n}:lines`;
const sigOf = (W, H, threshold, gap) => `${REDRAW_VERSION}:${W}x${H}:${threshold}:${gap}`;

/**
 * The clean page for book page n: { crop, trace } from the cache, or worked
 * out now (onWork is called first so the page can say it's preparing).
 */
export async function preparePage(bookId, n, job, onWork) {
  const sig = sigOf(job.W, job.H, job.threshold, job.gap);
  const key = cacheKey(bookId, n);
  const cached = await dbGet('thumbs', key).catch(() => null);
  if (cached?.sig === sig && cached.trace) return cached;
  onWork?.();
  const r = await run(job);
  const rec = { sig, crop: r.crop, trace: r.trace };
  dbPut('thumbs', key, rec).catch((e) => console.warn('Could not keep the clean page', e));
  return rec;
}

/** Is the clean page for book page n already kept for this page size? */
export async function hasCleanPage(bookId, n, W, H, threshold, gap) {
  const cached = await dbGet('thumbs', cacheKey(bookId, n)).catch(() => null);
  return cached?.sig === sigOf(W, H, threshold, gap) && !!cached.trace;
}

/**
 * Get a scanned (PDF) page ready ahead of time, in the background worker only,
 * so opening it later is instant. pageData: the full page as rendered.
 */
export async function warmPage(bookId, n, pageData, { threshold, gap }) {
  const W = pageData.width, H = pageData.height;
  if (await hasCleanPage(bookId, n, W, H, threshold, gap)) return;
  const w = getWorker();
  if (!w) return; // never on the main thread: it would slow down coloring
  const data = pageData.data.buffer;
  const r = await new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    w.postMessage({ id, raw: { data, W, H, threshold, gap } }, [data]);
  });
  await dbPut('thumbs', cacheKey(bookId, n), { sig: sigOf(W, H, threshold, gap), crop: r.crop, trace: r.trace });
}
