// Tiny IndexedDB wrapper. Everything stays on the device; nothing is uploaded.
// Stores:
//   books    id -> { id, name, kind: 'pdf' | 'photos', pageCount, addedAt, size }
//   files    `${bookId}` -> PDF Blob, `${bookId}:img:${n}` -> photo page Blob
//   progress `${bookId}:${n}` -> { blob, w, h, palette, thumb, updatedAt }
//   thumbs   `${bookId}:${n}` -> small JPEG Blob of the blank page
//   settings 'app' -> settings object

const DB_NAME = 'mystery-color';
const VERSION = 2;
// gallery: finished pictures kept when a page is started over
const STORES = ['books', 'files', 'progress', 'thumbs', 'settings', 'gallery'];

// iPad can drop the connection to the storage while the app is in the
// background (every read and write then fails, or never answers), so a
// connection that stops working is replaced and the step tried again.
let dbPromise = null;

/** p, or an error if it hasn't answered in ms. (A second look after a busy spell: the answer may be waiting.) */
function answered(p, ms, what) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => { timer = setTimeout(() => reject(new DOMException(`${what} did not answer`, 'TimeoutError')), 1000); }, ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function connect() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) {
        if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb() {
  if (!dbPromise) {
    const mine = dbPromise = answered(connect(), 6000, 'Storage').catch(() => answered(connect(), 15000, 'Storage')).then((db) => {
      const gone = () => { if (dbPromise === mine) dbPromise = null; };
      db.onclose = gone;
      db.onversionchange = () => { gone(); db.close(); };
      return db;
    });
    mine.catch(() => { if (dbPromise === mine) dbPromise = null; });
  }
  return dbPromise;
}

function attempt(db, store, mode, fn, ms) {
  let tx;
  const p = new Promise((resolve, reject) => {
    tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let result;
    const req = fn(os);
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
  return answered(p, ms, 'Storage').catch((e) => {
    if (e?.name === 'TimeoutError') try { tx.abort(); } catch { /* already gone */ }
    throw e;
  });
}

// Mistakes of ours, or a full iPad: trying again wouldn't help.
const FINAL = new Set(['QuotaExceededError', 'DataCloneError', 'DataError', 'ConstraintError', 'NotFoundError']);

async function run(store, mode, fn) {
  const ms = store === 'files' ? 120000 : 10000; // (whole books take a while)
  const used = await openDb();
  try {
    return await attempt(used, store, mode, fn, ms);
  } catch (e) {
    if (FINAL.has(e?.name)) throw e;
    console.warn('Storage stopped answering; connecting again', e);
    if (dbPromise && (await dbPromise.catch(() => null)) === used) dbPromise = null;
    try { used.close(); } catch { /* gone */ }
    return attempt(await openDb(), store, mode, fn, ms);
  }
}

// Pages made ready (clean copies and read numbers): worked out again when needed.
const PREPARED = /:(read|lines|ok)$/;

/** How much room pages made ready take: { pages, bytes }. */
export async function preparedSize() {
  const out = { pages: 0, bytes: 0 };
  const count = (v) => {
    if (ArrayBuffer.isView(v)) out.bytes += v.byteLength;
    else if (Array.isArray(v)) out.bytes += v.length * 8;
    else if (v && typeof v === 'object') for (const x of Object.values(v)) count(x);
  };
  // one at a time: together they could be hundreds of MB
  for (const k of (await dbKeys('thumbs')).map(String)) {
    if (!PREPARED.test(k)) continue;
    if (k.endsWith(':lines')) out.pages++;
    count(await dbGet('thumbs', k));
  }
  return out;
}

/** Drop the pages made ready (coloring is never touched). */
export async function freeUpSpace() {
  const keys = (await dbKeys('thumbs')).filter((k) => PREPARED.test(String(k)));
  if (keys.length) await run('thumbs', 'readwrite', (s) => { for (const k of keys) s.delete(k); });
  return keys.length;
}

export const dbGet = (store, key) => run(store, 'readonly', (s) => s.get(key));
export const dbPut = (store, key, value) => run(store, 'readwrite', (s) => s.put(value, key));
export const dbDel = (store, key) => run(store, 'readwrite', (s) => s.delete(key));
export const dbAll = (store) => run(store, 'readonly', (s) => s.getAll());
export const dbKeys = (store) => run(store, 'readonly', (s) => s.getAllKeys());

/** Delete every key that equals `prefix` or starts with `prefix + ':'`. */
export async function dbDelPrefix(store, prefix) {
  await run(store, 'readwrite', (s) => {
    s.delete(prefix);
    s.delete(IDBKeyRange.bound(prefix + ':', prefix + ':￿'));
  });
}

export async function deleteBook(bookId) {
  await dbDel('books', bookId);
  for (const s of ['files', 'progress', 'thumbs']) await dbDelPrefix(s, bookId);
}

export function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
  } catch { /* not supported */ }
}

export const DEFAULT_SETTINGS = {
  lineStrength: 2.2,   // how much darker the scanned lines are drawn
  threshold: 240,      // brightness below which a pixel counts as a line for fills
  gap: 1,              // closes small breaks in scanned lines so fills don't leak (pages are cleaned first)
  fillNumbers: true,   // colors cover the lines and numbers under them, like markers (clean pages)
  markerTexture: true, // faint marker streaks and paper grain on the colors
  fillTouching: false, // a fill also colors touching shapes that have the same number
  mode: 'fill',        // 'fill' = tap a shape, 'brush' = the pen: drag to color, 'erase' = the pen rubs out
  penSize: 11,         // color by number: the pen's and eraser's width (screen points)
  eraserSize: 28,
  quality: __OLD__ ? 2000 : 2800, // working resolution (long edge in px; an old iPad has little memory)
  redraw: true,        // clean page: crop to the picture, redraw lines, retype clear numbers
  brushClip: true,     // the brush only colors inside the shape a stroke starts in
  brushLayer: true,    // color by number: the brush colors freely over lines, as a layer on top
  keepBrushed: true,   // fills leave pixels colored with the brush alone
  tapToClear: false,   // tapping a shape already that color clears it
  rightColorOnly: true, // a surely-read shape asks before taking another number's color
  showAnswer: false,
  useAnswer: true,     // read each shape's code from the book's answer picture too
  answerWidth: null,   // size of the answer picture beside the page (null = default)   // show the book's answer picture beside the page
  showOriginal: false, // on a clean page, show the printed lines and numbers (fills still use the clean ones)
  sharpInk: true,      // lines and numbers drawn crisp at screen resolution
  focus: true,         // the picked color's numbers and shapes only (others hidden)
  artists: ['Bentley', 'Kenzie'], // who colors: picked when a page is opened; each has their own progress
  freeColors: null,    // coloring books: the latest colors picked (null = starter set)
  artistColors: { Bentley: '#2f7cf6', Kenzie: '#ff5fa8' }, // frame color of each one's finished pictures
  v: 5,                // settings version
};

export async function loadSettings() {
  const s = await dbGet('settings', 'app');
  const merged = { ...DEFAULT_SETTINGS, ...(s || {}) };
  if (!s?.v || s.v < 2) {
    // v2: stronger line detection (v1 let fills leak through faint lines).
    merged.threshold = DEFAULT_SETTINGS.threshold;
    merged.gap = DEFAULT_SETTINGS.gap;
  }
  if (!s?.v || s.v < 3) merged.fillTouching = false; // v3: filling touching shapes is opt-in
  if (!s?.v || s.v < 4) { merged.gap = DEFAULT_SETTINGS.gap; merged.lineStrength = DEFAULT_SETTINGS.lineStrength; } // v4: pages are cleaned before coloring
  if (s?.brush && !s.penSize) merged.penSize = { xs: 6, s: 11, m: 20, l: 34 }[s.brush] || DEFAULT_SETTINGS.penSize; // was four set sizes
  delete merged.brush;
  if (merged.mode === 'erase') merged.mode = 'brush';
  merged.v = DEFAULT_SETTINGS.v;
  delete merged.fingerPans;
  delete merged.penPrompted;
  return merged;
}

export const saveSettings = (s) => dbPut('settings', 'app', s);

/** The frame color of a kid's pictures (from settings, else a soft gray). */
export function kidColor(settings, name) {
  return (name && (settings?.artistColors?.[name] || DEFAULT_SETTINGS.artistColors[name])) || '#8a8f98';
}
