// The numbers read on a page, kept on the device: reading them again each
// time a page is opened is slow and drains the battery, and gives the same
// answer. A kept reading is used only when everything it was read from is
// the same (the print, the shapes, the lines, the key's codes) and it was
// made by this same version of the app.

import { dbGet, dbPut } from './db.js';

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

const keyOf = (bookId, n) => `${bookId}:${n}:read`;

/** What a reading depends on, as text. o: analyzePage's options. */
export function readSig(o) {
  let spots = 0;
  for (const s of o.extra || []) spots = Math.imul(spots ^ hash(s.px) ^ (s.y * 4099 + s.x), 0x01000193) >>> 0;
  return [__BUILD__, o.W, o.H, o.scale, o.keyCut, o.codes.join(','), hash(o.gray), hash(o.partition.label), hash(o.lines), o.knots?.length || 0, spots].join('|');
}

/** The kept reading, in the shape analyzePage gives it, or null. */
export async function keptRead(bookId, n, sig, { partition, W, H, codes }) {
  const rec = await dbGet('thumbs', keyOf(bookId, n)).catch(() => null);
  if (rec?.sig !== sig) return null;
  const regions = partition.regions.map((r) => (r ? { ...r, glyphs: [] } : null));
  const glyphs = rec.glyphs.map((k) => {
    const g = { ...k };
    if (k.vec) g.vec = rec.vecs.slice(k.vec[0], k.vec[0] + k.vec[1]);
    if (k.hi) g.hi = { ink: Float32Array.from(rec.inks.subarray(k.hi.at, k.hi.at + k.hi.w * k.hi.h)), w: k.hi.w, h: k.hi.h };
    return g;
  });
  for (const g of glyphs) regions[g.region]?.glyphs.push(g);
  return { W, H, region: partition.label, regions, glyphs, codes: [...codes] };
}

/** Keep a reading, as it is now (it's changed further once in use). */
export function keepRead(bookId, n, sig, an) {
  let nv = 0, ni = 0;
  for (const g of an.glyphs) { nv += g.vec?.length || 0; ni += g.hi ? g.hi.ink.length : 0; }
  const vecs = new Float32Array(nv), inks = new Uint8Array(ni);
  nv = ni = 0;
  const glyphs = an.glyphs.map((g) => {
    const k = { ...g };
    if (g.vec) { vecs.set(g.vec, nv); k.vec = [nv, g.vec.length]; nv += g.vec.length; }
    if (g.hi) { inks.set(g.hi.ink, ni); k.hi = { at: ni, w: g.hi.w, h: g.hi.h }; ni += g.hi.ink.length; }
    if (g.scores) k.scores = [...g.scores];
    return k;
  });
  dbPut('thumbs', keyOf(bookId, n), { sig, glyphs, vecs, inks }).catch((e) => console.warn('Could not keep the numbers read', e));
}
