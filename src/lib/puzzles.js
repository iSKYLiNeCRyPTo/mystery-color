// Puzzles made from finished pictures. Each kid has their own go at each one.
// A puzzle keeps its own copy of the picture, so coloring the page again (or
// starting it over) never changes a puzzle that's under way.
//
// Kept in the 'settings' store, beside the app's settings:
//   `puzzle:${id}`      { id, picKey, kid, name, w, h, cols, rows, seed, tray, loose, placed, solved, ms, wins, updatedAt }
//                       (ms: time played this go; wins: [{ when, ms, pieces }] each time it was solved)
//   `puzzle-art:${id}`  the picture (JPEG)
// (A store of its own would need a new database version, and an older version
// of the app can't open a newer database: going back would lock everyone out.)

import { dbAll, dbDel, dbGet, dbKeys, dbPut, freeUpSpace, newId } from './db.js';
import { listBooks, splitKey } from './pages.js';
import { canvasToBlob, fileToCanvas } from './imageproc.js';
import { gridFor, pickCount, random } from './jigsaw.js';
import { removeLines } from './unline.js';

const STATE = 'puzzle:', ART = 'puzzle-art:';

/** Finished pictures, newest first: { key, name, pic, when, artist, lines, framed }. lines: has outlines to take out. */
export async function finishedPictures() {
  const books = new Map((await listBooks()).map((b) => [b.id, b]));
  const [recs, keys, kept, keptIds] = [await dbAll('progress'), await dbKeys('progress'), await dbAll('gallery'), await dbKeys('gallery')];
  const out = [], hung = new Set();
  kept.forEach((g, i) => {
    if (!g.art) return;
    const book = books.get(g.bookId);
    if (g.framed) hung.add(`${g.bookId}:${g.page}|${g.artist || ''}`);
    out.push({
      key: `kept:${keptIds[i]}`, name: `${book?.name || g.bookName || 'A book'}, page ${g.page}`, pic: g.art, when: g.when || 0, artist: g.artist || null,
      framed: !!g.framed, lines: !g.framed && book?.style !== 'free',
    });
  });
  recs.forEach((r, i) => {
    if (!(r?.finished || (r?.progress || 0) >= 0.97)) return;
    const { bookId, page, kid } = splitKey(keys[i]), book = books.get(bookId), pic = r.art || r.thumb, artist = kid || r.artist || null;
    // (a page framed with "I'm done!" is there already)
    if (!book || !pic || hung.has(`${bookId}:${page}|${artist || ''}`)) return;
    out.push({ key: String(keys[i]), name: `${book.name}, page ${page}`, pic, when: r.updatedAt || 0, artist, framed: false, lines: book.style !== 'free' && !r.finished });
  });
  return out.sort((a, b) => b.when - a.when);
}

/** Every puzzle started so far (without pictures), latest first. */
export async function listPuzzles() {
  const ids = (await dbKeys('settings')).map(String).filter((k) => k.startsWith(STATE));
  const all = await Promise.all(ids.map((k) => dbGet('settings', k)));
  return all.filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt);
}

export const puzzleId = (picKey, kid) => `${picKey}~${kid || ''}`;
export const loadPuzzle = (id) => dbGet('settings', STATE + id);
export const puzzleArt = (id) => dbGet('settings', ART + id);

async function put(key, value) {
  try { await dbPut('settings', key, value); } catch (e) {
    // full: pages made ready ahead of time make room
    if (e?.name !== 'QuotaExceededError' || !(await freeUpSpace())) throw e;
    await dbPut('settings', key, value);
  }
}
export const savePuzzle = (p) => put(STATE + p.id, { ...p, updatedAt: Date.now() });

/** The picture alone: without its frame, and without outlines on color by number pages. */
async function pictureOf(pic) {
  const img = await createImageBitmap(pic.pic);
  let x = 0, y = 0;
  if (pic.framed) {
    // the frame and mat put on by "I'm done!" are 5% + 3% of the picture's long side
    const long = Math.max(img.width, img.height) / 1.16, pad = Math.round(long * 0.05);
    x = y = pad + Math.round(pad * 0.6) + 1;
  }
  const c = document.createElement('canvas');
  c.width = img.width - 2 * x;
  c.height = img.height - 2 * y;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, -x, -y);
  img.close?.();
  if (pic.lines) {
    const data = ctx.getImageData(0, 0, c.width, c.height);
    removeLines(data.data, c.width, c.height);
    ctx.putImageData(data, 0, 0);
  }
  return c;
}

function dealt(cols, rows, seed) {
  const rnd = random(seed ^ 0x5bd1e995), tray = Array.from({ length: cols * rows }, (_, i) => i);
  for (let i = tray.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [tray[i], tray[j]] = [tray[j], tray[i]]; }
  return { tray, loose: [], placed: [], ms: 0 };
}

/** Cut a picture into a new puzzle for this kid. size: about how many pieces (null: by the picture). Returns its id. */
export async function newPuzzle(pic, kid, size = null) {
  const c = await pictureOf(pic), w = c.width, h = c.height;
  const k = 420 / Math.max(w, h), small = document.createElement('canvas');
  small.width = Math.round(w * k);
  small.height = Math.round(h * k);
  const sx = small.getContext('2d', { willReadFrequently: true });
  sx.imageSmoothingQuality = 'high';
  sx.drawImage(c, 0, 0, small.width, small.height);
  const count = size || pickCount(sx.getImageData(0, 0, small.width, small.height).data, small.width, small.height);
  const art = await canvasToBlob(c, 'image/jpeg', 0.92);
  c.width = c.height = small.width = small.height = 0;
  const { cols, rows } = gridFor(w, h, count), seed = Math.floor(Math.random() * 2 ** 31), id = puzzleId(pic.key, kid);
  await put(ART + id, art);
  try {
    await savePuzzle({ id, picKey: pic.key, kid: kid || null, name: pic.name, artist: pic.artist, w, h, cols, rows, seed, ...dealt(cols, rows, seed), solved: 0 });
  } catch (e) { await dbDel('settings', ART + id).catch(() => {}); throw e; }
  return id;
}

/** The same picture, cut again into about `size` pieces. */
export function again(p, size) {
  const seed = Math.floor(Math.random() * 2 ** 31), { cols, rows } = gridFor(p.w, p.h, size);
  return { ...p, cols, rows, seed, ...dealt(cols, rows, seed) };
}

const PHOTO = 'photo:';
export const isPhoto = (p) => p.picKey.startsWith(PHOTO);

/** A photo from the iPad, as a picture to puzzle. */
export async function photoPicture(file) {
  const c = await fileToCanvas(file, 1700);
  try { return { key: PHOTO + newId(), name: 'Photo', pic: await canvasToBlob(c, 'image/jpeg', 0.92), when: Date.now(), artist: null, framed: false, lines: false }; }
  finally { c.width = c.height = 0; }
}

/** Photo puzzles a kid can still make: one for each picture they've finished. */
export const photosLeft = (pics, puzzles, kid) => Math.max(0, pics.filter((g) => !kid || g.artist === kid).length - puzzles.filter((p) => isPhoto(p) && (p.kid || null) === (kid || null)).length);

export const pieceCount = (p) => p.cols * p.rows;
export const isSolved = (p) => p.placed.length === pieceCount(p);
