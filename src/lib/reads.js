// The numbers read on a page, kept on the device: reading them again each
// time a page is opened is slow and drains the battery, and gives the same
// answer. A kept reading is used only when everything it was read from is
// the same (the print, the shapes, the lines, the key's codes) and it was
// made by the same number reader (__READER__: a fingerprint of its code, see
// vite.config.js).

import { dbGet, dbPut } from './db.js';
import { describeGlyph } from './codes.js';

/** Quick fingerprint of a big array. */
function hash(a) {
  if (!a) return 0;
  const words = a.byteLength >> 2;
  const v = a.byteOffset & 3 ? new Uint32Array(a.slice().buffer, 0, words) : new Uint32Array(a.buffer, a.byteOffset, words);
  let h = 0x811c9dc5 ^ a.length;
  for (let i = 0; i < words; i++) h = Math.imul(h ^ v[i], 0x01000193) ^ (h >>> 15);
  for (let i = words << 2; i < a.byteLength && a.BYTES_PER_ELEMENT === 1; i++) h = Math.imul(h ^ a[i], 0x01000193);
  return h >>> 0;
}

/** Packed small (the marks are mostly blank paper): a page's reading takes a few MB as it is. */
async function pack(bytes) {
  if (typeof CompressionStream === 'undefined') return bytes; // older iPads: kept as it is
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}
async function unpack(bytes, size) {
  if (bytes.byteLength === size) return bytes;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
}

const keyOf = (bookId, n) => `${bookId}:${n}:read`;

/** What a reading depends on, as text. o: analyzePage's options. */
export function readSig(o) {
  let spots = 0;
  for (const s of o.extra || []) spots = Math.imul(spots ^ hash(s.px) ^ (s.y * 4099 + s.x), 0x01000193) >>> 0;
  return [__READER__, o.W, o.H, o.scale, o.keyCut, o.codes.join(','), hash(o.gray), hash(o.partition.label), hash(o.lines), o.knots?.length || 0, spots].join('|');
}

/** The kept reading, in the shape analyzePage gives it, or null. */
export async function keptRead(bookId, n, sig, { partition, W, H, codes }) {
  const rec = await dbGet('thumbs', keyOf(bookId, n)).catch(() => null);
  if (rec?.sig !== sig || !rec.packed) return null;
  let inks;
  try {
    inks = await unpack(rec.packed, rec.size);
    if (inks.byteLength !== rec.size) return null;
  } catch { return null; } // read again
  const regions = partition.regions.map((r) => (r ? { ...r, glyphs: [] } : null));
  const glyphs = rec.glyphs.map((k) => {
    const g = { ...k };
    g.hi = { ink: Float32Array.from(inks.subarray(k.hi.at, k.hi.at + k.hi.w * k.hi.h)), w: k.hi.w, h: k.hi.h };
    g.vec = describeGlyph(g.hi.ink, g.hi.w, g.hi.h).vec; // (worked out from the mark: too big to keep)
    return g;
  });
  for (const g of glyphs) regions[g.region]?.glyphs.push(g);
  return { W, H, region: partition.label, regions, glyphs, codes: [...codes] };
}

/** Keep a reading, as it is now (it's changed further once in use). Resolves once saved. */
export async function keepRead(bookId, n, sig, an) {
  if (!an.glyphs.every((g) => g.hi)) return;
  const inks = new Uint8Array(an.glyphs.reduce((n, g) => n + g.hi.ink.length, 0));
  let at = 0;
  const glyphs = an.glyphs.map(({ vec, ...g }) => {
    const { ink, w, h } = g.hi;
    inks.set(ink, at);
    g.hi = { at, w, h };
    at += ink.length;
    if (g.scores) g.scores = [...g.scores];
    return g;
  });
  await dbPut('thumbs', keyOf(bookId, n), { sig, glyphs, size: inks.byteLength, packed: await pack(inks) });
}
