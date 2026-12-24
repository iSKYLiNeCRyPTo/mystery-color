// Free drawing: blank pages in a color of the kid's choice, kept together in
// one book of their own (book.draw), shown under "Draw" on the home screen.

import { dbDel, dbGet, dbKeys, dbPut } from './db.js';
import { addPhotoPage, createPhotoBook, listBooks, pageKey, splitKey } from './pages.js';

const LONG = 2200, SHORT = 1540; // about the room an iPad has beside the tools

/** What page n is when it's a blank drawing page: { paper: '#rrggbb', w, h, artist }, else null. */
export const blankOf = (book, n) => (book?.photoInfo?.[n]?.paper ? book.photoInfo[n] : null);

/** A new blank page. Returns { bookId, n }. */
export async function newDrawing(paper, tall, artist = null) {
  let id = (await listBooks()).find((b) => b.draw)?.id;
  if (!id) {
    const book = await createPhotoBook('Our drawings', 'free');
    await dbPut('books', book.id, { ...book, draw: true, tidied: true });
    id = book.id;
  }
  const w = tall ? SHORT : LONG, h = tall ? LONG : SHORT;
  const c = document.createElement('canvas'); // (its small picture until something is drawn)
  c.width = w / 5; c.height = h / 5;
  const x = c.getContext('2d');
  x.fillStyle = paper;
  x.fillRect(0, 0, c.width, c.height);
  const n = await addPhotoPage(id, c, [], { digital: true, paper, w, h, artist });
  c.width = c.height = 0;
  return { bookId: id, n };
}

/** Throw a drawing away. (Framed copies in Pictures stay.) */
export async function deleteDrawing(bookId, n) {
  const book = await dbGet('books', bookId);
  if (!book) return;
  // the numbers of the others stay, so what's kept for them stays theirs
  await dbPut('books', bookId, { ...book, gone: [...(book.gone || []), n] });
  const base = pageKey(bookId, n);
  for (const k of (await dbKeys('progress')).map(String)) if (splitKey(k).base === base) await dbDel('progress', k);
  await dbDel('thumbs', base);
  await dbDel('files', `${bookId}:img:${n}`);
}
