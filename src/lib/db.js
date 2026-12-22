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

let dbPromise;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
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
  return dbPromise;
}

async function run(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let result;
    const req = fn(os);
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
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
  mode: 'fill',        // 'fill' = tap a shape, 'brush' = drag to color
  brush: 's',          // brush size: xs, s, m, l (screen points, see Editor)
  quality: 2800,       // working resolution (long edge in px)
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
