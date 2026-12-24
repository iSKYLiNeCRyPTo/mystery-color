// Preparing a clean page: the crop and the redrawn lines, worked out once per
// page in a background worker and kept on the device.

import { dbGet, dbPut } from './db.js';
import { pack, unpack } from './pack.js';
import { REDRAW_VERSION, prepare } from './redraw.js';
import { SPOT_VERSION, spotMask } from './spot.js';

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

/** Changes whenever clean pages have to be made again. */
export const CLEAN_VERSION = `${REDRAW_VERSION}.${SPOT_VERSION}`;

const cacheKey = (bookId, n) => `${bookId}:${n}:lines`;
const sigOf = (W, H, threshold, gap) => `${REDRAW_VERSION}.${SPOT_VERSION}:${W}x${H}:${threshold}:${gap}`;

/**
 * The clean page for book page n: { crop, trace } from the cache, or worked
 * out now (onWork is called first so the page can say it's preparing).
 */
export async function preparePage(bookId, n, job, onWork, spot = null) {
  const sig = sigOf(job.W, job.H, job.threshold, job.gap);
  const key = cacheKey(bookId, n);
  const cached = await dbGet('thumbs', key).catch(() => null);
  if (cached?.sig === sig && cached.z) {
    try { return await unpack(cached); } catch (e) { console.warn('Kept page unreadable, making it again', e); }
  }
  if (cached?.sig === sig && cached.trace) {
    // kept by an earlier version, unpacked: keep it small from now on
    pack({ crop: cached.crop, trace: cached.trace, spots: cached.spots }).then((p) => dbPut('thumbs', key, { sig, ...p })).catch(() => {});
    return cached;
  }
  onWork?.();
  // Numbers first (see spot.js): found in the sharp print, then kept out of
  // the line tracing.
  let spots = null;
  if (spot) {
    try { spots = await spot(); } catch (e) { console.warn('Finding the numbers first failed', e); }
  }
  const r = await run(spots?.length ? { ...job, lift: spotMask(spots, job.W, job.H) } : job);
  const rec = { crop: r.crop, trace: r.trace, spots };
  const saved = pack(rec).then((p) => dbPut('thumbs', key, { sig, ...p }));
  saved.catch((e) => console.warn('Could not keep the clean page', e));
  return { ...rec, saved };
}

/** Is the clean page for book page n already kept for this page size? */
export async function hasCleanPage(bookId, n, W, H, threshold, gap) {
  const cached = await dbGet('thumbs', cacheKey(bookId, n)).catch(() => null);
  return cached?.sig === sigOf(W, H, threshold, gap) && !!(cached.z || cached.trace);
}

/**
 * Get a scanned (PDF) page ready ahead of time, in the background worker only,
 * so opening it later is instant. pageData: the full page as rendered.
 */
export async function warmPage(bookId, n, pageData, { threshold, gap }, spot = null) {
  const W = pageData.width, H = pageData.height;
  if (await hasCleanPage(bookId, n, W, H, threshold, gap)) return;
  const w = getWorker();
  if (!w) return; // never on the main thread: it would slow down coloring
  let spots = null;
  if (spot) {
    try { spots = await spot(); } catch (e) { console.warn('Finding the numbers first failed', e); }
  }
  const lift = spots?.length ? spotMask(spots, W, H) : null;
  const data = pageData.data.buffer;
  const r = await new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    w.postMessage({ id, raw: { data, W, H, threshold, gap, lift } }, lift ? [data, lift.buffer] : [data]);
  });
  await dbPut('thumbs', cacheKey(bookId, n), { sig: sigOf(W, H, threshold, gap), ...(await pack({ crop: r.crop, trace: r.trace, spots })) });
}

/** Same, before the page is rendered: a clean page kept at this detail (long edge). */
export async function hasCleanAlready(bookId, n, quality, threshold, gap) {
  const cached = await dbGet('thumbs', cacheKey(bookId, n)).catch(() => null);
  const [ver, size, t, g] = (cached?.sig || '').split(':');
  if (!(cached?.z || cached?.trace) || ver !== `${REDRAW_VERSION}.${SPOT_VERSION}` || t !== String(threshold) || g !== String(gap)) return false;
  return Math.abs(Math.max(...size.split('x').map(Number)) - quality) <= 2;
}
