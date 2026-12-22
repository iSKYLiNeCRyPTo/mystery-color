// The slow parts of opening a page, shared by the page itself (Editor) and
// "Get pages ready" (ready.js), so a page made ready ahead of time is exactly
// what opening it would have worked out.

import { hiResSampler, isColoringPage, isFreeBook, spreadAt } from './pages.js';
import { spotMarks } from './spot.js';
import { preparePage } from './trace.js';
import { analyzePage } from './codes.js';
import { findKeyPalette } from './key.js';
import { paletteFromColors, FALLBACK_PALETTE } from './imageproc.js';
import { readSig, keptRead, keepRead } from './reads.js';
import { mark } from './perf.js';

/** Numbers first: find the printed numbers in the sharp print of a book page. */
export async function findNumbersFirst(book, n, W, H) {
  const sampler = await hiResSampler(book, n, W, H).catch(() => null);
  if (!sampler) return null;
  try { return await spotMarks(sampler, W, H); }
  finally { sampler.release?.(); }
}

/** The clean-page step for Painter.setPage, or null when this page is shown as uploaded. */
export function cleanStep(book, n, settings, onWork) {
  const asIs = book.kind === 'pdf' && !isColoringPage(book, n);
  if (settings.redraw === false || asIs) return null;
  return (job) => preparePage(book.id, n, job, onWork,
    book.kind === 'pdf' && !isFreeBook(book) ? () => findNumbersFirst(book, n, job.W, job.H) : null);
}

/** The colors in a PDF page's own key (or the starter colors when it has none). */
export function keyPalette(p, book) {
  const read = findKeyPalette(p.pageData, book.kind === 'photos', book.keyArea).pal;
  return read.length ? { pal: read, source: 'detected' } : { pal: paletteFromColors(FALLBACK_PALETTE), source: 'default' };
}

/**
 * Read the numbers on the page open in painter p: the reading kept from last
 * time, or a new one (kept for next time). ok() turns false when it's no
 * longer wanted. Returns { an, saved } (saved: resolves once kept) or null.
 */
export async function readNumbers(p, book, n, codes, ok) {
  const crop = p.crop;
  // Numbers printed against a line are read with the lines taken away.
  let lines = null;
  try { lines = p.numberLines(); } catch (e) { console.error('Line mask failed', e); }
  const from = {
    gray: p.printGray, W: p.W, H: p.H, partition: p.part, codes,
    scale: Math.max(p.fullW || p.W, p.fullH || p.H), keyCut: crop ? 1 : 0.94,
    lines: lines?.mask, knots: lines?.knots,
    extra: p.spots,
  };
  const sig = readSig(from);
  const kept = await keptRead(book.id, n, sig, from);
  if (!ok()) return null;
  if (kept) return { an: kept, saved: Promise.resolve() };
  const sampler = await hiResSampler(book, n, p.fullW || p.W, p.fullH || p.H).catch(() => null);
  mark('sampler');
  try {
    if (!ok()) return null;
    // On a cropped page, sharper crops are asked for in full-page coordinates.
    const hiRes = sampler && crop ? (x, y, w, h) => sampler(x + crop.x, y + crop.y, w, h) : sampler;
    const an = await analyzePage({ ...from, hiRes });
    if (!ok()) return null;
    // (without the sharper print the reading is a poorer one: not kept)
    return { an, saved: sampler ? keepRead(book.id, n, sig, an) : Promise.resolve() };
  } finally { sampler?.release?.(); }
}

/** Everything but the page itself that its prepared copy depends on. */
export const joinOf = (book, n) => spreadAt(book, n) || '';
