import { useCallback, useEffect, useRef, useState } from 'react';
import { Painter } from '../lib/painter.js';
import { dbGet, dbPut, freeUpSpace, loadSettings, saveSettings, newId, kidColor } from '../lib/db.js';
import { loadPageCanvas, pageKey, kidKey, stepPage, isColoringPage, isFreeBook } from '../lib/pages.js';
import ColorPicker, { STARTER_COLORS } from './ColorPicker.jsx';
import Dial from './Dial.jsx';
import { PATTERNS } from '../lib/media.js';
import { codeStatus, confidentGlyphs, readWithKey } from '../lib/codes.js';
import { warmPage, hasCleanAlready } from '../lib/trace.js';
import { trackSave } from '../lib/saves.js';
import { findNumbersFirst, cleanStep, keyPalette, readNumbers } from '../lib/pageprep.js';
import { markReady } from '../lib/ready.js';
import { blankOf } from '../lib/drawings.js';
import { isMade, loadMade, madeAnalysis } from '../lib/made.js';
import { markFor } from '../lib/makepage.js';
import { stitchesOf } from '../lib/stitch.js';
import { answerUrl, answerChoices, saveAnswer, removeAnswer, answerCanvas, answerIndex, setAnswerIndex, answerCount, matchAnswer } from '../lib/answers.js';
import { readAnswer, settleWithAnswer, fitAnswer } from '../lib/answercodes.js';
import { detectKeyPalette, legendPalette, findKeyPalette, keyInBox, keyBoxes, keyLabelGlyphs } from '../lib/key.js';
import { readSmallPage } from '../lib/keyread.js';
import KeyPicker from './KeyPicker.jsx';
import SpotsLeft from './SpotsLeft.jsx';
import AnswerBrowser from './AnswerBrowser.jsx';
import {
  detectLegend, blobToCanvas, canvasToBlob, hexToRgb, CODES,
} from '../lib/imageproc.js';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';
import { mark } from '../lib/perf.js';

const DONE_AT = 0.97; // share of the page colored that counts as finished
// Who's coloring carries over when turning to the next or previous page.
let carryKid = null;
const HINT_KEY = 'mc-hint-v2';
const WHITE = '#ffffff'; // extra swatch for spots the color key leaves out

/** Coloring-book tools on the left rail. */
const TOOLS = [
  { id: 'fill', label: 'Fill', icon: 'fill', tip: 'Tap a shape to fill it' },
  { id: 'pattern', label: 'Patterns', icon: 'pattern', tip: 'Fill a shape with dots, stripes, hearts, glitter…' },
  { id: 'marker', label: 'Marker', icon: 'marker', tip: 'Alcohol marker: color over it again to make it darker' },
  { id: 'watercolor', label: 'Paint', icon: 'water', tip: 'Watercolor: see-through, darker at the edges and where it overlaps' },
  { id: 'pencil', label: 'Pencil', icon: 'pencil', tip: 'Colored pencil: press harder for darker, lay it on its side to shade' },
  { id: 'spray', label: 'Spray', icon: 'spray', tip: 'Soft spray: good for shading, light colors show over dark ones' },
  { id: 'brush', label: 'Crayon', icon: 'brush', tip: 'Solid color that snaps to the shape' },
  { id: 'blend', label: 'Blend', icon: 'blend', tip: 'Smudge colors into each other' },
  { id: 'eraser', label: 'Eraser', icon: 'eraser', tip: 'Rub out color' },
];
const MEDIA_TOOLS = ['marker', 'watercolor', 'pencil', 'spray', 'blend', 'eraser'];
// Each tool keeps its own size (screen points) and strength.
const TOOL_START = { marker: { size: 24 }, watercolor: { size: 40 }, pencil: { size: 12 }, spray: { size: 56, strength: 0.7 }, brush: { size: 20 }, blend: { size: 32, strength: 0.8 }, eraser: { size: 28 } };
const toolOf = (settings, id) => ({ strength: 1, ...TOOL_START[id], ...(settings?.toolFeel?.[id] || {}) });
const SIZE_MIN = 3, SIZE_MAX = 110; // the slider gives small sizes more room
const sizeAt = (v) => SIZE_MIN * Math.pow(SIZE_MAX / SIZE_MIN, v);
const sizeTo = (px) => Math.log(px / SIZE_MIN) / Math.log(SIZE_MAX / SIZE_MIN);
const strengthAt = (v) => 0.1 + 0.9 * v;
const penMode = (s) => s?.mode === 'brush' || s?.mode === 'erase'; // number pages
const FEEL = { light: 0.6, normal: 1, firm: 1.6 };

/** The picture on a mat inside a frame in the kid's color. */
async function framed(blob, frame) {
  const img = await createImageBitmap(blob);
  const pad = Math.round(Math.max(img.width, img.height) * 0.05), mat = Math.round(pad * 0.6);
  const c = document.createElement('canvas');
  c.width = img.width + 2 * (pad + mat);
  c.height = img.height + 2 * (pad + mat);
  const x = c.getContext('2d');
  x.fillStyle = frame;
  x.fillRect(0, 0, c.width, c.height);
  // a lighter inner bevel
  x.strokeStyle = 'rgba(255,255,255,0.45)';
  x.lineWidth = Math.max(2, pad * 0.18);
  x.strokeRect(pad * 0.5, pad * 0.5, c.width - pad, c.height - pad);
  x.fillStyle = '#fffdf7';
  x.fillRect(pad, pad, c.width - 2 * pad, c.height - 2 * pad);
  x.drawImage(img, pad + mat, pad + mat);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('no blob'))), 'image/jpeg', 0.9));
}

function textOn(hex) {
  const [r, g, b] = hexToRgb(hex);
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? '#111' : '#fff';
}

function seenHint() {
  try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return true; }
}

function markHintSeen() {
  try { localStorage.setItem(HINT_KEY, '1'); } catch { /* private mode */ }
}

export default function Editor({ bookId, page }) {
  const viewportRef = useRef(null);
  const stageRef = useRef(null);
  const colorRef = useRef(null);
  const lineRef = useRef(null);
  const smoothRef = useRef(null);
  const painterRef = useRef(null);
  const wrongTapRef = useRef(null); // last shape tapped with another number's color
  const keyRef = useRef(null);
  const dirtyRef = useRef(false);
  const saveTimer = useRef(0);
  const progressTimer = useRef(0);
  const pctRef = useRef(0);
  const pctOld = useRef(false); // colored since the last count
  const paletteRef = useRef([]);
  const settingsRef = useRef(null);
  const colorInputRef = useRef(null);
  const editIndexRef = useRef(-1);
  const toastTimer = useRef(0);
  const bookRef = useRef(null);
  const statusRef = useRef(null);
  const colorRef2 = useRef('#c0392b');
  const analysisToken = useRef(0);
  const savingRef = useRef(null);
  const dirtyAt = useRef(0); // when the oldest unsaved change was made
  const reloadTimer = useRef(0);

  const [book, setBook] = useState(null);
  const [loading, setLoading] = useState('Loading page…');
  const [error, setError] = useState(null);
  const [color, setColor] = useState('#c0392b');
  const [palette, setPalette] = useState([]);
  const [paletteSource, setPaletteSource] = useState('');
  const [editPalette, setEditPalette] = useState(false);
  const [settings, setSettings] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [answer, setAnswer] = useState(null); // { src } of the book's answer picture for this page, or { none: true }
  const [answerLook, setAnswerLook] = useState('photo'); // a page made from a picture: its photo, or the page 'colored' in
  const [answerPick, setAnswerPick] = useState(null); // { canvases, urls } while choosing which picture is this page's
  const [answerBusy, setAnswerBusy] = useState(false);
  const [answerW, setAnswerW] = useState(null); // width (px) of the answer picture beside the page
  const pipRef = useRef(null);
  const pipTouch = useRef({ pts: new Map(), start: 0, w0: 0, pinched: false });
  const [hist, setHist] = useState({ canUndo: false, canRedo: false });
  const [saveState, setSaveState] = useState('saved');
  const [saveAlert, setSaveAlert] = useState(''); // coloring that can't be saved: said loud and clear
  const [zoom, setZoom] = useState(1);
  const zoomTimer = useRef(0);
  const [sewing, setSewing] = useState(false); // a cross stitch page
  const madeRef = useRef(null); // a page made from a picture: all that's known about it
  const pickRef = useRef(null); // latest useFreeColor, for the painter
  const [toast, setToast] = useState(null);
  const [pct, setPct] = useState(0);
  const [smooth, setSmooth] = useState(false);
  const [smoothing, setSmoothing] = useState(false);
  const [artist, setArtistState] = useState(null); // who's coloring (each has their own progress on a page)
  const artistRef = useRef(null);
  const comingKid = useRef(null);
  const [showPicker, setShowPicker] = useState(false); // coloring books: the box of colors
  const [cheer, setCheer] = useState(false); // confetti after "I'm done!"
  const [kidAsk, setKidAsk] = useState(null);      // { pct: { name: share colored } } while asking who's coloring
  const kidResolve = useRef(null);
  const [reading, setReading] = useState(false);   // reading the printed numbers
  const [codeInfo, setCodeInfo] = useState(null);  // { remaining: {code: n}, done: Set }
  const [reload, setReload] = useState(0);         // bumped to open the page again (clean-page settings)

  const showToast = (msg, ms = 3200) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), ms);
  };

  // ------------------------------------------------------------- progress

  // Focus on the color in use: only its numbers show, its shapes left to color
  // are washed with it. A color that isn't in the key shows the whole page.
  const applyFocus = useCallback(() => {
    const p = painterRef.current;
    if (!p?.W) return;
    const pal = paletteRef.current || [];
    const i = pal.findIndex((s) => s.color.toLowerCase() === colorRef2.current.toLowerCase());
    p.setFocus(i >= 0 ? pal[i].code : null, i >= 0 ? pal[i].color : null, statusRef.current, pal);
  }, []);

  const measure = useCallback((announce) => {
    const p = painterRef.current;
    if (!p?.W) return;
    const data = p.paintData();
    const v = p.progress(data);
    const was = pctRef.current;
    pctRef.current = v;
    pctOld.current = false;
    setPct(v);

    if (p.analysis) {
      const pal = paletteRef.current;
      const prev = statusRef.current;
      const st = codeStatus(p.analysis, data, pal, p.hand);
      // (the app printed these numbers itself: there's nothing to be unsure of)
      if (madeRef.current && st.sure) for (let r = 0; r < st.sure.length; r++) st.sure[r] = st.regionCode[r] >= 0 ? 1 : 0;
      statusRef.current = st;
      applyFocus();
      const remaining = {};
      for (const [code, list] of st.remaining) remaining[code] = list.length;
      setCodeInfo({ remaining, done: st.done });
      // When the color in use is finished, move on to the next one.
      if (announce && prev) {
        const cur = pal.findIndex((s) => s.color.toLowerCase() === colorRef2.current.toLowerCase());
        const code = cur >= 0 ? pal[cur].code : null;
        if (code && st.done.has(code) && !prev.done.has(code)) {
          let next = -1;
          for (let k = 1; k <= pal.length; k++) {
            const j = (cur + k) % pal.length;
            if (!st.done.has(pal[j].code)) { next = j; break; }
          }
          if (next >= 0) {
            setColor(pal[next].color);
            showToast(`All the ${code}s are colored! Switched to ${pal[next].code}.`, 3500);
          } else {
            showToast(`All the ${code}s are colored!`, 3000);
          }
        }
      }
    }
  }, [applyFocus]);

  // ------------------------------------------------------------- saving

  /** The iPad dropped this page's picture from memory: open the page again from the last save. */
  const recoverPage = useCallback(() => {
    dirtyRef.current = false; // never save the emptied page over the good one
    dirtyAt.current = 0;
    clearTimeout(saveTimer.current);
    carryKid = artistRef.current;
    showToast('The iPad ran low on memory, so this page was opened again from the last save.', 6000);
    setReload((n) => n + 1);
  }, []);

  const saveNow = useCallback(async () => {
    const p = painterRef.current;
    const key = keyRef.current;
    clearTimeout(saveTimer.current);
    if (!p || !key || !dirtyRef.current || !p.W) return;
    if (p.paintLost()) { recoverPage(); return; }
    dirtyRef.current = false;
    dirtyAt.current = 0;
    const before = savingRef.current; // saves land in the order they were made
    setSaveState('saving');
    // The picture is taken right away (the page may be left the next moment).
    let shot;
    try {
      // Paint is always saved at the full page's size (a clean page is a crop of it).
      // (a save can come before the count after the last tap)
      const progress = pctOld.current ? p.progress() : pctRef.current;
      const record = { w: p.fullW || p.W, h: p.fullH || p.H, hand: p.handData(), palette: paletteRef.current, progress, finished: p.locked, artist: artistRef.current, updatedAt: Date.now() };
      p.kept();
      const none = (e) => { console.warn('No small picture this time', e); return null; };
      shot = Promise.all([record,
        p.paintBlob(), // toBlob snapshots the canvas immediately, so switching pages right after is safe
        p.thumbBlob().catch(none),
        // a finished page also keeps a bigger picture, for the gallery
        progress >= DONE_AT || p.locked ? p.artBlob().catch(none) : null]);
    } catch (e) { shot = Promise.reject(e); }
    const done = (async () => {
      try {
        const [record, blob, thumb, art] = await shot;
        await before;
        const rec = { ...record, blob, thumb, art };
        try { await dbPut('progress', key, rec); }
        catch (e) {
          // full: pages made ready ahead of time make room for the coloring
          if (e?.name !== 'QuotaExceededError' || !(await freeUpSpace())) throw e;
          await dbPut('progress', key, rec);
        }
        setSaveAlert('');
        setSaveState(dirtyRef.current ? 'unsaved' : 'saved');
      } catch (e) {
        console.error('Save failed', e);
        setSaveState('error');
        setSaveAlert(e?.name === 'QuotaExceededError'
          ? 'Not saved: the iPad is out of space. Free some up, and keep this page open.'
          : "This page isn't saving. Keep it open, still trying…");
        if (painterRef.current !== p || keyRef.current !== key) return; // another page by now
        dirtyRef.current = true;
        clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(() => saveNow(), 4000); // try again
      }
    })();
    savingRef.current = done;
    trackSave(done);
    await done;
  }, [recoverPage]);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    pctOld.current = true;
    setSaveState('unsaved');
    // Counting and saving go over the whole page, so they wait for a pause
    // (never in the middle of a stroke). Saved after 4 quiet seconds, or
    // every 15 while coloring nonstop, and always on leaving the page or app.
    const now = performance.now();
    if (!dirtyAt.current) dirtyAt.current = now;
    const whenIdle = (timer, fn, ms) => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => (painterRef.current?.busy() ? whenIdle(timer, fn, 250) : fn()), ms);
    };
    whenIdle(saveTimer, saveNow, Math.max(300, Math.min(4000, 15000 - (now - dirtyAt.current))));
    // brush strokes come in runs: counted once, when the run pauses
    whenIdle(progressTimer, () => measure(true), painterRef.current?.mode === 'brush' && !painterRef.current.stitch ? 2500 : 500);
  }, [saveNow, measure]);

  /** Ask who's coloring this page; resolves with the name picked. */
  const askKid = useCallback(async (bid, n, names) => {
    // Each kid's own progress; a page colored before kids had their own
    // shows its coloring for whoever will pick it up (see loadKidRecord).
    const pct = {}, earlier = {};
    const shared = await dbGet('progress', pageKey(bid, n)).catch(() => null);
    await Promise.all(names.map(async (k) => {
      const r = await dbGet('progress', kidKey(bid, n, k)).catch(() => null);
      if (r) pct[k] = r.progress || 0;
      else if (shared?.blob && (!shared.artist || shared.artist === k)) { pct[k] = shared.progress || 0; earlier[k] = true; }
      else pct[k] = 0;
    }));
    setKidAsk({ pct, earlier });
    return new Promise((res) => { kidResolve.current = res; });
  }, []);
  const pickKid = (name) => { setKidAsk(null); kidResolve.current?.(name); kidResolve.current = null; };

  /**
   * A kid's saved progress on this page. Pages colored before each kid had
   * their own go to whoever finished them, or else to the first one to open
   * them; the page's shared record keeps only its colors.
   */
  const loadKidRecord = useCallback(async (kid) => {
    if (!kid) return dbGet('progress', pageKey(bookId, page));
    const own = await dbGet('progress', kidKey(bookId, page, kid));
    if (own) return own;
    const shared = await dbGet('progress', pageKey(bookId, page));
    if (shared?.blob && (!shared.artist || shared.artist === kid)) {
      const rec = { ...shared, artist: kid };
      await dbPut('progress', kidKey(bookId, page, kid), rec);
      await dbPut('progress', pageKey(bookId, page), { palette: shared.palette, updatedAt: shared.updatedAt });
      return rec;
    }
    return shared?.palette ? { palette: shared.palette } : null;
  }, [bookId, page]);

  /** Put a kid's paint on the page (or a blank page). */
  const showKidPaint = useCallback(async (kid, prog, isCancelled = () => false) => {
    const p = painterRef.current;
    artistRef.current = kid;
    setArtistState(kid);
    if (prog?.blob) {
      const img = await blobToCanvas(prog.blob);
      if (isCancelled()) return false;
      p.loadPaint(img);
      p.loadHand(prog.hand);
      img.width = img.height = 0;
    } else {
      p.loadPaint(null);
    }
    p.kept();
    keyRef.current = kidKey(bookId, page, kid);
    dirtyRef.current = false;
    setSaveState('saved');
    measure(false);
    const fin = !!prog?.finished;
    if (p.locked !== fin) p.setSmooth(fin);
    setSmooth(fin);
    return true;
  }, [bookId, page, measure]);

  /** Switch who's coloring: save this one's work, show the other's. */
  const setArtist = useCallback(async (name) => {
    if (!name || name === artistRef.current || !painterRef.current?.W) return;
    await saveNow();
    await savingRef.current;
    const prog = await loadKidRecord(name);
    await showKidPaint(name, prog);
  }, [saveNow, loadKidRecord, showKidPaint]);

  /**
   * Start the page over. A finished page keeps its picture (and who colored
   * it) in the gallery first, so the other kid can color it too.
   */
  const startOver = async () => {
    const p = painterRef.current;
    if (!p) return;
    const finished = pctRef.current >= DONE_AT || p.locked;
    if (!confirm(finished
      ? 'Start this page over? The finished picture stays in the Gallery.'
      : 'Erase all coloring on this page?')) return;
    if (finished) {
      try {
        const art = await p.artBlob();
        await dbPut('gallery', newId(), {
          bookId, bookName: book?.name || '', page, art, artist: artistRef.current, when: Date.now(),
        });
      } catch (e) {
        console.error(e);
        alert("Couldn't keep the finished picture, so the page wasn't cleared.");
        return;
      }
    }
    if (p.locked) toggleSmooth(false);
    p.clearPaint();
    measure(false);
    if (finished) showToast('Saved to the Gallery. The page is ready to color again.', 3500);
  };

  /** Coloring books: frame the picture in the kid's color and put it in the Gallery. */
  const imDone = async () => {
    const p = painterRef.current;
    if (!p?.W) return;
    try {
      const art = await framed(await p.artBlob(), kidColor(settingsRef.current, artistRef.current) || '#ff5c8a');
      // one framed picture per page and kid: pressing again updates it
      await dbPut('gallery', `done-${bookId}-${page}-${artistRef.current || ''}`, {
        bookId, bookName: book?.name || '', page, art, artist: artistRef.current, when: Date.now(), framed: true,
      });
      setCheer(true);
      setTimeout(() => setCheer(false), 2600);
      showToast('Framed and hung in the Gallery!', 3000);
    } catch (e) {
      console.error(e);
      showToast("Couldn't save the picture. Try again.", 3000);
    }
  };

  // ------------------------------------------------------------- painter

  useEffect(() => {
    const painter = new Painter(
      viewportRef.current, stageRef.current, colorRef.current, lineRef.current, smoothRef.current,
      {
        onChange: markDirty,
        onPick: (hex) => { pickRef.current?.(hex); showToast('Picked up that color.', 1500); },
        onHoldSpot: (region) => {
          const st = statusRef.current, pal = paletteRef.current, want = st?.sure?.[region] ? st.regionCode[region] : -1;
          const c = pal[want]?.color;
          if (!c || c.toLowerCase() === (painterRef.current?.color || '').toLowerCase()) return false;
          setColor(c);
          showToast(`Picked ${pal[want].code}.`, 1500);
          return true;
        },
        onHistory: setHist,
        // (shown once the pinch pauses: redoing the toolbars at every step of
        // it would make it stutter)
        onZoom: (z) => { clearTimeout(zoomTimer.current); zoomTimer.current = setTimeout(() => setZoom(z), 120); },
        onGestureTap: (kind) => showToast(kind === 'redo' ? 'Redo' : 'Undo', 900),
        onWrongPlace: () => {
          const pal = paletteRef.current;
          const i = pal.findIndex((x) => x.color.toLowerCase() === colorRef2.current.toLowerCase());
          showToast('Only tiny bits crossed a line, so they were cleaned up. Color more of a shape to fill it.', 2600);
        },
        onSpread: (n) => showToast(painterRef.current?.stitch ? `Sewed ${n + 1} touching squares with the same number.` : `Also filled ${n} touching shape${n === 1 ? '' : 's'} with the same number.`, 2200),
        // (coloring books have big shapes on purpose: no warning there)
        onAlreadyColored: () => showToast('Already colored! Tap Undo to take a color back.', 1800),
        allowFill: (region, tap) => {
          // A shape whose number was read for sure, tapped with another
          // number's color: say which number it is. A second tap on it right
          // away fills it anyway (the reader can be wrong).
          const s = settingsRef.current, st = statusRef.current, pal = paletteRef.current;
          if (painterRef.current?.stitch) {
            // cross stitch: only the color of the square's own number goes in.
            // A tap on another number picks its color, the next one sews it.
            const p = painterRef.current, own = pal[st?.regionCode[region] ?? -1];
            if (!own) return false;
            if (own.color.toLowerCase() === (p.color || '').toLowerCase()) return true;
            if (p.stitch.sewn[p.stitch.at(tap.x, tap.y)] === (0xff000000 | parseInt(own.color.slice(1), 16)) >>> 0) {
              showToast('Already sewn! Use Unpick to take a stitch out.', 1800);
              return false;
            }
            p.color = own.color; // (right away: the next tap may come fast)
            setColor(own.color);
            showToast(`Switched to ${own.code}. Tap again to sew.`, 1600);
            return false;
          }
          if (!s || s.rightColorOnly === false || isFreeBook(bookRef.current) || !st || !st.sure?.[region]) return true;
          const want = st.regionCode[region];
          const using = (painterRef.current?.color || colorRef2.current || '').toLowerCase();
          const cur = pal.findIndex((x) => x.color.toLowerCase() === using);
          if (want < 0 || want >= pal.length || cur < 0 || cur === want || pal[want].color.toLowerCase() === using) return true;
          if (madeRef.current) {
            // a page made from a picture: the tap picks the shape's own color,
            // the next one fills it (a shape already in its color stays as it is)
            const p = painterRef.current, own = pal[want], g = p.analysis?.regions[region]?.glyphs[0];
            const d = g && p.cctx.getImageData(Math.round(g.x + g.w / 2), Math.round(g.y + g.h / 2), 1, 1).data;
            if (d && d[3] === 255 && ((d[0] << 16) | (d[1] << 8) | d[2]) === parseInt(own.color.slice(1), 16)) {
              showToast('Already colored! Tap Undo to take a color back.', 1800);
              return false;
            }
            p.color = own.color; // (right away: the next tap may come fast)
            setColor(own.color);
            showToast(`Switched to ${own.code}. Tap again to fill.`, 1600);
            return false;
          }
          // only once the reading has learned this number from shapes already
          // colored with it (a first read can mix up look-alikes like 5 and 6)
          if (!madeRef.current && (st.learned?.get(want) || 0) < 3) return true;
          const last = wrongTapRef.current;
          if (last && last.region === region && Date.now() - last.t < 4000) { wrongTapRef.current = null; return true; }
          wrongTapRef.current = { region, t: Date.now() };
          showToast(`That one is ${pal[want].code}. Tap it again to use this color anyway.`, 2600);
          return false;
        },
        onLeak: () => { if (!isFreeBook(bookRef.current)) showToast('That fill spread over a big area. If it leaked, tap Undo and raise "Close line gaps" in Settings.', 4500); },
      },
    );
    painter.getStatus = () => statusRef.current;
    painterRef.current = painter;
    // test hook (?debug in the address): lets a test read the page's shapes and codes
    if (new URLSearchParams(window.location.search).has('debug')) { window.__mcPainter = painter; window.__mcPalette = () => paletteRef.current; }
    if (window.location.search.includes('debug')) window.__mc = painter; // for testing
    // Turning the iPad fits the page again; a browser bar sliding in or out
    // (a little taller or shorter) keeps the zoom.
    let vw = window.innerWidth, vh = window.innerHeight;
    const onResize = () => {
      const w = window.innerWidth, h = window.innerHeight;
      const small = w === vw && Math.abs(h - vh) < 130;
      vw = w; vh = h;
      if (small && painter.W) painter.applyView(); else painter.fit();
    };
    const onHide = () => {
      if (document.visibilityState === 'hidden') { saveNow(); return; }
      // back from the background: is the picture still there?
      setTimeout(() => { if (painter.W && keyRef.current && painter.paintLost()) recoverPage(); }, 300);
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', saveNow);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', saveNow);
      clearTimeout(progressTimer.current);
      clearTimeout(zoomTimer.current);
      saveNow();
      painter.destroy();
      painterRef.current = null;
    };
  }, [markDirty, saveNow, recoverPage]);

  // ------------------------------------------------------------- page load

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading('Loading page…');
      setError(null);
      setSmooth(false);
        setCodeInfo(null);
      setPickKey(false);
      statusRef.current = null;
      try {
        const b = await dbGet('books', bookId);
        if (!b) throw new Error('Book not found on this device.');
        if (page < 1 || page > b.pageCount) throw new Error('That page does not exist.');
        if (cancelled) return;
        setBook(b);
        bookRef.current = b;
        const s = settingsRef.current || await loadSettings();
        settingsRef.current = s;
        setSettings(s);
        // Who's coloring: asked right away (while the page loads), or carried
        // over from the page before.
        const names = s.artists || [];
        // (A reload of this same page, like after a settings change, keeps
        // whoever is coloring it.)
        const was = artistRef.current || carryKid;
        const carried = was && names.includes(was) ? was : null;
        carryKid = null;
        comingKid.current = carried; // (so flipping on before this page is up keeps who's coloring)
        const blank = blankOf(b, page); // a drawing belongs to whoever started it
        const kidP = blank?.artist ? Promise.resolve(blank.artist) : !names.length ? Promise.resolve(null) : carried ? Promise.resolve(carried) : names.length === 1 ? Promise.resolve(names[0]) : askKid(bookId, page, names);
        setLoading(b.kind === 'pdf' ? 'Rendering page…' : 'Loading photo page…');
        mark('render');
        const made = madeRef.current = isMade(b, page) ? await loadMade(b.id, page) : null;
        if (cancelled) return;
        setSewing(!!made?.stitch);
        let canvas;
        if (blank) {
          canvas = document.createElement('canvas');
          canvas.width = blank.w; canvas.height = blank.h;
          const x = canvas.getContext('2d');
          x.fillStyle = '#fff';
          x.fillRect(0, 0, blank.w, blank.h);
        } else canvas = await loadPageCanvas(b, page, s.quality);
        mark('rendered');
        if (cancelled) { canvas.width = canvas.height = 0; return; }
        const p = painterRef.current;
        // Clean page: cropped to the picture (the key is read from the full
        // page first), lines redrawn as even strokes. Worked out once per page.
        // Cover, intro and answer pages are shown exactly as uploaded.
        const asIs = !!blank || (b.kind === 'pdf' && !isColoringPage(b, page));
        const prepare = blank ? null : made ? async () => ({ crop: null, trace: made.trace }) : cleanStep(b, page, s, () => { if (!cancelled) setLoading('Making a clean copy of this page…'); });
        // A saved image of a page (not a camera photo) is cleaned like a
        // scanned book page.
        const photo = b.kind === 'photos' && !b.photoInfo?.[page]?.digital;
        // A plain coloring book has no numbers to cover: its lines are the
        // outlines, so the colors always go under the whole printed line.
        p.free = isFreeBook(b);
        p.made = !!made; // a page made from a picture
        p.paper = blank ? hexToRgb(blank.paper) : null;
        const ok = await p.setPage(canvas, s, { photo, prepare, asIs });
        mark('setPage');
        canvas.width = canvas.height = 0;
        if (!ok || cancelled) return;

        await savingRef.current; // a save of this page may still be finishing
        if (cancelled) return;
        const kid = await kidP;
        if (cancelled) return;
        const prog = await loadKidRecord(kid);
        if (cancelled) return;
        if (!(await showKidPaint(kid, prog, () => cancelled))) return;
        // a finished page stays in the finished look until switched back

        if (isFreeBook(b)) {
          // A plain coloring book: no key and no numbers, the kids' own colors.
          const pal = (s.freeColors?.length ? s.freeColors : STARTER_COLORS).map((c) => ({ code: '', color: c }));
          paletteRef.current = pal;
          setPalette(pal);
          setPaletteSource('free');
          setColor(pal[0].color);
          setLoading(null);
          if (!asIs && !seenHint()) {
            showToast('Tap the big color circle to pick any color, then tap a shape to fill it. Pinch to zoom, two-finger tap = undo.', 6500);
            markHintSeen();
          }
          return;
        }
        let pal = prog?.palette;
        let source = 'saved';
        if (pal?.length && b.kind !== 'photos') {
          // Pages saved before the key reader caught every swatch: if the
          // key now shows more colors and the saved ones are all among them
          // (nothing added by hand), switch to the full key.
          const cols = detectLegend(p.pageData, false);
          const near = (a, c) => { const x = hexToRgb(a), y = hexToRgb(c); return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) < 48; };
          // Pages read by the older reader on a book drawn right down to its
          // key got a few grays from the drawing: none of them is in the
          // real key, and their codes are the starter ones (not typed in).
          const gray = (h) => { const [r, g, bl] = hexToRgb(h); return Math.max(r, g, bl) - Math.min(r, g, bl) < 18; };
          const misread = cols.length >= pal.length + 3 && pal.every((s, i) => gray(s.color) && s.code === (CODES[i] ?? String(i + 1)))
            && pal.filter((s) => cols.some((c) => near(s.color, c))).length <= pal.length / 2;
          // Same colors with starter codes (A, B, C...) where the key's own
          // letters differ (lowercase, or skipped letters): use the key's.
          const starter = pal.every((s, i) => s.code === (CODES[i] ?? String(i + 1)));
          const read = starter && cols.length === pal.length ? legendPalette(p.pageData, false) : null;
          const relabel = read?.length === pal.length && pal.every((s, i) => near(s.color, read[i].color)) && read.some((s, i) => s.code !== pal[i].code);
          if (relabel) {
            pal = pal.map((s, i) => ({ ...s, code: read[i].code })); source = 'upgraded';
            dirtyRef.current = true;
          } else if (misread || (cols.length > pal.length && pal.every((s) => cols.some((c) => near(s.color, c))))) {
            pal = legendPalette(p.pageData, false); source = 'upgraded';
            dirtyRef.current = true;
          }
        }
        if (!pal?.length && made) { pal = made.palette; source = 'made'; }
        if (!pal?.length) {
          const key = b.kind === 'photos' ? detectKeyPalette(p.pageData) : [];
          if (key.length >= 3) { pal = key; source = 'detected'; }
          else ({ pal, source } = keyPalette(p, b));
        }
        paletteRef.current = pal;
        setPalette(pal);
        setPaletteSource(source);
        if (pal.length) setColor(pal[0].color);
        setLoading(null);
        if (asIs) return; // nothing to read on an extra page
        runAnalysis();
        if (!seenHint()) {
          showToast(made?.stitch ? 'Tap a square to pick its color, tap again to sew it. Switch to Drag to sew a whole row. Pinch to zoom, two-finger tap = undo.' : made ? 'Tap a shape to pick its color, tap again to fill it. Pinch to zoom, two-finger tap = undo.' : 'Tap a shape to fill it, or switch to Pen to color by dragging. Pinch to zoom, two-finger tap = undo.', 6500);
          markHintSeen();
        } else if (source === 'detected') showToast(`Found ${pal.length} colors in this page's key.`);
        else if (source === 'upgraded') showToast(`Updated the colors: this page's key has ${pal.length}.`);
        else if (source === 'default') showToast('No color key found on this page, using a starter palette.');
      } catch (e) {
        console.error(e);
        if (!cancelled) { setError(e.message || String(e)); setLoading(null); }
      }
    })();
    return () => {
      cancelled = true;
      if (kidResolve.current) { kidResolve.current(null); kidResolve.current = null; }
      saveNow();
      keyRef.current = null;
    };
  }, [bookId, page, reload, saveNow, measure, askKid, loadKidRecord, showKidPaint]);

  // The book's own answer picture for this page (from its "Solutions" pages),
  // fetched when Settings is open or it's shown beside the page.
  const wantAnswer = !!book && !isFreeBook(book) && (showSettings || !!settings?.showAnswer);
  useEffect(() => {
    setAnswer(null);
  }, [bookId, page]);
  useEffect(() => {
    if (!wantAnswer || answer || loading) return;
    let cancelled = false, url = null;
    (async () => {
      try {
        url = await answerUrl(book, page);
        if (!cancelled) setAnswer(url || { none: true });
        else if (url) { URL.revokeObjectURL(url.src); if (url.colored) URL.revokeObjectURL(url.colored); }
      } catch (e) {
        console.warn('No answer picture', e);
        if (!cancelled) setAnswer({ none: true });
      }
    })();
    return () => { cancelled = true; };
  }, [wantAnswer, answer, loading, book, page]);
  useEffect(() => () => { if (answer?.src) URL.revokeObjectURL(answer.src); if (answer?.colored) URL.revokeObjectURL(answer.colored); }, [answer]);
  const answerSrc = answerLook === 'colored' && answer?.colored ? answer.colored : answer?.src;
  // which of the book's answer pictures is shown, for stepping to the next one
  const [answerAt, setAnswerAt] = useState(null);
  useEffect(() => {
    setAnswerAt(null);
    if (!answer?.src || answer.mine || book?.kind !== 'pdf') return;
    let cancelled = false;
    (async () => {
      const [i, n] = [await answerIndex(book, page), await answerCount(book)];
      if (!cancelled && i >= 0) setAnswerAt({ i, n });
    })().catch(() => {});
    return () => { cancelled = true; };
  }, [answer, book, page]);
  // Wrong picture: step to the one before or after. Kept for this page, and
  // the pages after it follow the same step.
  const stepAnswer = async (d) => {
    if (!answerAt) return;
    setAnswerBusy(true);
    try {
      await setAnswerIndex(book, page, answerAt.i + d, true);
      setAnswer(null);
      if (settingsRef.current?.useAnswer !== false) runAnalysis();
    } finally { setAnswerBusy(false); }
  };

  // Pick any of the book's answer pictures for this page, from a grid of them all.
  const [browse, setBrowse] = useState(null); // { current } while the grid is open
  const [answerTotal, setAnswerTotal] = useState(0);
  useEffect(() => {
    setAnswerTotal(0);
    if (book?.kind !== 'pdf' || !showSettings) return;
    let cancelled = false;
    answerCount(book).then((n) => { if (!cancelled) setAnswerTotal(n); }).catch(() => {});
    return () => { cancelled = true; };
  }, [book, showSettings]);
  const openBrowse = async () => {
    let i = -1;
    try { i = await answerIndex(book, page); } catch { /* none yet */ }
    setBrowse({ current: answer?.mine ? -1 : i });
  };
  const browsePick = async (i) => {
    setAnswerBusy(true);
    try {
      await setAnswerIndex(book, page, i, true);
      setBrowse(null);
      if (answer?.mine) await removeAnswer(bookId, page).catch(() => {});
      setAnswer(null);
      if (settingsRef.current?.useAnswer !== false) runAnalysis();
      showToast('Answer picture set for this page.');
    } finally { setAnswerBusy(false); }
  };

  // Adding your own answer picture (a photo of the finished picture from the
  // back of the book, or any saved image of it).
  const keepAnswer = async (canvas) => {
    setAnswerBusy(true);
    try {
      await saveAnswer(bookId, page, canvas);
      setAnswer(null); // fetched again (now yours)
      showToast('Answer added for this page.');
    } catch (e) {
      console.error(e);
      showToast('Could not keep that picture.');
    } finally { setAnswerBusy(false); }
  };
  const closePick = () => {
    setAnswerPick((pk) => {
      if (pk) { pk.urls.forEach((u) => URL.revokeObjectURL(u)); pk.canvases.forEach((c) => { c.width = c.height = 0; }); }
      return null;
    });
  };
  const onAnswerFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setAnswerBusy(true);
    try {
      const cs = await answerChoices(file);
      if (cs.length === 1) { await keepAnswer(cs[0]); cs[0].width = cs[0].height = 0; return; }
      const urls = [];
      for (const c of cs) {
        const t = document.createElement('canvas');
        const k = 220 / Math.max(c.width, c.height);
        t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
        t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
        urls.push(t.toDataURL('image/jpeg', 0.8));
        t.width = t.height = 0;
      }
      setAnswerPick({ canvases: cs, urls: [] , thumbs: urls });
    } catch (err) {
      console.error(err);
      showToast('Could not read that picture.');
    } finally { setAnswerBusy(false); }
  };
  const pickAnswer = async (k) => {
    const pk = answerPick;
    if (!pk) return;
    await keepAnswer(pk.canvases[k]);
    closePick();
  };
  const dropAnswer = async () => {
    if (!confirm('Remove the answer picture you added for this page?')) return;
    await removeAnswer(bookId, page).catch(() => {});
    setAnswer(null);
  };

  // The answer picture beside the page: pinch it (two fingers, or a trackpad
  // pinch) to make it bigger or smaller; a tap switches small / large.
  const pipSizes = () => {
    const vw = window.innerWidth;
    return { min: 120, max: Math.min(vw * 0.85, 900), small: Math.min(vw * 0.22, 240), large: Math.min(vw * 0.48, 520) };
  };
  const setPipW = (w, save = false) => {
    const { min, max } = pipSizes();
    const v = Math.round(Math.max(min, Math.min(max, w)));
    pipTouch.current.last = v;
    setAnswerW(v);
    if (save) updateSettings({ answerWidth: v });
    return v;
  };
  const pipWidth = answerW ?? settings?.answerWidth ?? pipSizes().small;
  const onPipDown = (e) => {
    const t = pipTouch.current;
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* not a real pointer */ }
    t.pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (t.pts.size === 1) t.pinched = false;
    if (t.pts.size === 2) {
      const [a, b] = [...t.pts.values()];
      t.start = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
      t.w0 = pipRef.current?.offsetWidth || pipWidth;
      t.last = t.w0;
      t.pinched = true;
    }
  };
  const onPipMove = (e) => {
    const t = pipTouch.current;
    if (!t.pts.has(e.pointerId)) return;
    t.pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (t.pts.size === 2) {
      const [a, b] = [...t.pts.values()];
      setPipW(t.w0 * (Math.hypot(a[0] - b[0], a[1] - b[1]) / t.start));
    }
  };
  const onPipUp = (e) => {
    const t = pipTouch.current;
    if (!t.pts.has(e.pointerId)) return;
    t.pts.delete(e.pointerId);
    if (t.pinched) { if (!t.pts.size) setPipW(t.last || pipWidth, true); return; }
    if (!t.pts.size && e.type === 'pointerup') {
      // a tap: switch between small and large
      const { small, large } = pipSizes();
      setPipW(pipWidth < (small + large) / 2 ? large : small, true);
    }
  };
  useEffect(() => {
    const el = pipRef.current;
    if (!el) return;
    // trackpad pinch (and ctrl + scroll) on a computer
    const onWheel = (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const w = setPipW((pipTouch.current.last || el.offsetWidth || 200) * Math.exp(-e.deltaY * 0.01));
      clearTimeout(pipTouch.current.wheelT);
      pipTouch.current.wheelT = setTimeout(() => setPipW(w, true), 400);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  // Once this page is up, get the next page's clean redraw ready in the
  // background, so turning the page is instant.
  const nearlyDone = pct >= 0.5;
  useEffect(() => {
    const b = book;
    if (loading || !b || b.kind !== 'pdf' || !settings || settings.redraw === false) return;
    if (!nearlyDone) return; // not until this page is well along: it's seconds of full-speed work
    const next = stepPage(b, page, 1);
    if (!next) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        if (await hasCleanAlready(b.id, next, settings.quality, settings.threshold, settings.gap ?? 1) || cancelled) return;
        const canvas = await loadPageCanvas(b, next, settings.quality);
        if (cancelled) { canvas.width = canvas.height = 0; return; }
        const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
        canvas.width = canvas.height = 0;
        if (!cancelled) await warmPage(b.id, next, data, { threshold: settings.threshold, gap: settings.gap ?? 1 },
          () => findNumbersFirst(b, next, data.width, data.height));
      } catch (e) {
        console.warn('Could not get the next page ready', e);
      }
    }, 4000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [book, page, loading, nearlyDone, settings?.redraw, settings?.quality, settings?.threshold, settings?.gap]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    colorRef2.current = color;
    if (painterRef.current) painterRef.current.color = color;
    applyFocus();
  }, [color, applyFocus]);

  useEffect(() => {
    if (painterRef.current) painterRef.current.palette = palette;
    applyFocus();
  }, [palette, applyFocus]);

  useEffect(() => {
    const p = painterRef.current;
    if (!p || !settings) return;
    if (p.free) {
      // coloring books: the tool on the left rail
      const tool = TOOLS.some((t) => t.id === settings.tool) ? settings.tool : 'fill';
      p.mode = tool === 'fill' || tool === 'pattern' ? 'fill' : 'brush';
      p.medium = MEDIA_TOOLS.includes(tool) ? tool : null;
      p.pattern = tool === 'pattern' ? settings.pattern || 'dots' : null;
    } else {
      p.mode = penMode(settings) ? 'brush' : 'fill';
      p.medium = p.pattern = null;
    }
    const mine = p.free ? toolOf(settings, settings.tool) : null;
    // (sizes are screen points: the same under the pencil at any zoom)
    p.erasing = !p.free && settings.mode === 'erase';
    p.brushScreen = mine?.size || (p.erasing ? settings.eraserSize : settings.penSize) || 11;
    p.strength = mine?.strength ?? 1;
    p.smoothing = { off: 0, some: 1, lots: 2.4 }[settings.steady] ?? 1;
    p.warmPen();
    p.feel = FEEL[settings.feel] || 1;
    p.brushClip = settings.brushClip !== false;
    p.brushLayer = settings.brushLayer !== false;
  }, [settings, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read the printed numbers in the background (shapes + codes).
  const runAnalysis = useCallback(async () => {
    const p = painterRef.current, b = bookRef.current;
    if (!p?.W || !b || isFreeBook(b)) return; // a coloring book has no numbers to read
    const token = ++analysisToken.current;
    p.analysis = null;
    p.tiles = null;
    p.cells = null;
    statusRef.current = null;
    setCodeInfo(null);
    setReading(true);
    try {
      // (the key is book:page, with |kid after it when a kid is coloring)
      const pageNo = parseInt(keyRef.current?.split(':')[1], 10);
      mark('analysis');
      if (madeRef.current) {
        // nothing to read: the app drew this page itself
        const known = madeAnalysis(p, madeRef.current), m = madeRef.current, k = p.W / m.trace.W;
        p.tiles = m.tile ? { r: m.tile.r * k, spots: m.spots.map((s) => ({ x: s.x * k, y: s.y * k })) } : null;
        if (m.trace.tiny) p.setCells(m.spots.map((s) => ({ x: s.x * k, y: s.y * k })), Math.sqrt(m.trace.tiny / 0.15) * k, known.region);
        p.batchLines(true);
        p.useAnalysis(known);
        if (p.sealSeams()) p.updateLines();
        const sure = confidentGlyphs(known, paletteRef.current);
        p.retype(sure, sure.rest);
        p.batchLines(false);
        if (m.stitch) p.setStitches(stitchesOf(m, m.palette.map((q) => q.code), p.W));
        measure(false);
        if (p.locked) p.setSmooth(true);
        return;
      }
      let an;
      try {
        const r = await readNumbers(p, b, pageNo, paletteRef.current.map((x) => x.code), () => token === analysisToken.current);
        if (!r) return;
        an = r.an;
        r.saved.then(() => b.kind === 'pdf' && markReady(b, pageNo, settingsRef.current)).catch((e) => console.warn('Could not keep the numbers read', e));
      } catch (e) { p.updateBarrier(); throw e; }
      mark('analyzed');
      if (token !== analysisToken.current || painterRef.current !== p) return;
      // Read the numbers with the key's own lettering too (the book's font).
      if (b.kind === 'pdf' && p.pageData && !window.location.search.includes('nokey')) {
        try {
          const kd = keyLabelGlyphs(p.pageData, paletteRef.current);
          const changed = kd ? readWithKey(an, kd) : 0;
          if (window.__mc) window.__mc.lastKeyReads = changed;
        } catch (e) { console.warn('Reading with the key failed', e); }
      }
      // Numbers only a few pixels high in the image the page came from can't
      // be told apart (n from h, 6 from 8): none counts as read, so nothing is
      // retyped or highlighted from a guess. Shapes still learn their color
      // from matching numbers once a few of them are colored.
      const info = b.kind === 'photos' ? b.photoInfo?.[pageNo] : null;
      if (info?.srcScale && an.glyphs.length) {
        const hs = an.glyphs.map((g) => g.h).sort((x, y) => x - y);
        const srcPx = hs[hs.length >> 1] * info.srcScale;
        if (srcPx < 7.5) {
          for (const g of an.glyphs) { g.tpl = null; g.ruled = true; }
          an.tooSmall = true;
          // The clearest ones can still be read against the key's own lettering.
          let byKey = 0;
          try { byKey = readSmallPage(p, an, keyBoxes, paletteRef.current.length, info.srcScale); } catch (e) { console.warn('Reading small numbers from the key failed', e); }
          if (window.__mc) { window.__mc.lastTooSmall = srcPx; window.__mc.lastByKey = byKey; }
          showToast(byKey
            ? `The numbers in this image are very small. ${byKey} clear ones were read from the color key; the rest stay as printed. A larger copy of the page gives clear numbers.`
            : 'The numbers in this image are too small to read for sure, so they stay as printed. A larger copy of the page gives clear numbers.', 6500);
        }
      }
      mark('keyRead');
      p.batchLines(true);
      const split = p.splitMergedShapes(an); // shapes joined by a gap in a scanned line
      if (split && p.seamsAdded) p.updateLines(); // the gaps are drawn closed
      const joined = p.mergeFragments(an); // strip pieces cut off by a printed number or a pinch
      const strips = p.computeStripLinks(an); // outlines fill through the cuts in them
      mark('shapes');
      if (window.__mc) { window.__mc.lastSplits = split; window.__mc.lastJoined = joined; window.__mc.lastStrips = strips; }
      // Make sure this page has its own answer picture (the count of answer
      // pictures can be off by a few in a book): checked once per page.
      if (b.kind === 'pdf' && !an.tooSmall) {
        try {
          let lm = null;
          try { lm = p.numberLines()?.mask; } catch { /* use the barrier */ }
          const pg = { W: p.W, H: p.H, label: p.part.label, regions: p.part.regions, lineMask: lm || p.barrier };
          const moved = await matchAnswer(b, pageNo, (c) => { const r = fitAnswer(c, pg); return r.fail ? -1 : r.fit.v; });
          if (window.__mc) window.__mc.lastMatch = { moved, index: await answerIndex(b, pageNo) };
          if (moved && token === analysisToken.current) setAnswer(null); // show the right one
        } catch (e) { console.warn('Checking the answer picture failed', e); }
        if (token !== analysisToken.current || painterRef.current !== p) return;
      }
      mark('answerMatch');
      // The book's answer picture settles the numbers (8 or B...) and gives
      // a number to shapes that had none.
      if (b.kind === 'pdf' && settingsRef.current?.useAnswer !== false && !an.tooSmall) {
        try {
          const tile = await answerCanvas(b, pageNo, 7000);
          if (tile && token === analysisToken.current) {
            let lm = null;
            try { lm = p.numberLines()?.mask; } catch { /* use the barrier */ }
            const res = readAnswer(tile, { W: p.W, H: p.H, label: p.part.label, regions: p.part.regions, lineMask: lm || p.barrier }, paletteRef.current);
            tile.width = tile.height = 0;
            if (res && !res.fail) {
              const st = settleWithAnswer(an, res, p.part, p.barrier, p.W, p.H);
              if (window.__mc) window.__mc.lastAnswer = { ...st, read: res.read };
            } else if (window.__mc) window.__mc.lastAnswer = { fail: res?.fail || 'none' };
          }
        } catch (e) { console.warn('Reading the answer failed', e); }
        if (token !== analysisToken.current || painterRef.current !== p) return;
      }
      mark('answerRead');
      p.useAnalysis(an);
      mark('useAnalysis');
      const touched = p.useTouchMarks(an); // numbers the redraw had drawn as line
      mark('touch');
      if (window.__mc) window.__mc.lastTouched = touched;
      // every edge between two shapes gets a drawn line over it
      const sealed = p.sealSeams();
      mark('seal');
      if (sealed) p.updateLines();
      mark('updateLines');
      if (window.__mc) window.__mc.lastSealed = sealed;
      if (p.trace) {
        // clearly read numbers, in a clean font; the rest as printed
        const sure = confidentGlyphs(an, paletteRef.current);
        mark('confident');
        p.retype(sure, sure.rest);
        if (window.__mc) window.__mc.lastRetype = { sure: sure.length, rest: sure.rest.length };
      }
      p.batchLines(false);
      mark('retype');
      measure(false);
      if (p.locked) p.setSmooth(true); // redo the finished look now that blank (white) shapes are known
    } catch (e) {
      console.error('Reading numbers failed', e);
    } finally {
      p.batchLines?.(false);
      if (token === analysisToken.current) { setReading(false); mark("read"); }
    }
  }, [measure]);

  const updateSettings = (patch) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings(next);
    saveSettings(next);
    painterRef.current?.setSettings(next);
    const clean = next.redraw !== false;
    if ('redraw' in patch || (clean && ('threshold' in patch || 'gap' in patch))) {
      // The clean page depends on these: open the page again once the slider settles.
      clearTimeout(reloadTimer.current);
      reloadTimer.current = setTimeout(() => setReload((n) => n + 1), 'redraw' in patch ? 0 : 700);
    } else if ('threshold' in patch || 'gap' in patch) { measure(false); runAnalysis(); }
    if ('focus' in patch) applyFocus();
  };

  // ------------------------------------------------------------- smooth finish

  const toggleSmooth = (on = !smooth) => {
    const p = painterRef.current;
    if (!p?.W) return;
    if (!on) { p.setSmooth(false); setSmooth(false); markDirty(); return; }
    setSmoothing(true);
    // Let the "Finishing…" overlay paint before the heavy work.
    setTimeout(() => {
      try { p.setSmooth(true); setSmooth(true); markDirty(); }
      catch (e) { console.error(e); showToast('Could not make the finished look.'); }
      finally { setSmoothing(false); }
    }, 30);
  };

  // ------------------------------------------------------------- palette

  const setPal = (next) => {
    const codesChanged = next.map((s) => s.code).join() !== paletteRef.current.map((s) => s.code).join();
    paletteRef.current = next;
    setPalette(next);
    markDirty();
    if (codesChanged) runAnalysis();
    else setTimeout(() => measure(false), 0);
  };

  // The color in use stays in sight on the bar, also when the app picked it.
  useEffect(() => {
    const on = document.querySelector('.swatches .swatch.on'), bar = on?.closest('.swatches');
    if (!bar) return;
    const a = on.getBoundingClientRect(), b = bar.getBoundingClientRect(), room = a.width * 1.2;
    if (a.left < b.left + room) bar.scrollLeft -= b.left + room - a.left;
    else if (a.right > b.right - room) bar.scrollLeft += a.right - b.right + room;
  }, [color, loading]);

  const pickSwatch = (i) => {
    if (editPalette) {
      editIndexRef.current = i;
      colorInputRef.current.value = palette[i].color;
      colorInputRef.current.click();
      return;
    }
    setColor(palette[i].color);
    if (!free && settingsRef.current?.mode === 'erase') updateSettings({ mode: 'brush' }); // a color picked: done rubbing out
  };

  const setToolFeel = (id, patch) => {
    const all = settingsRef.current?.toolFeel || {};
    updateSettings({ toolFeel: { ...all, [id]: { ...(all[id] || {}), ...patch } } });
  };

  /** Coloring books: use a color, and keep it at the front of the bar. */
  const useFreeColor = (hex) => {
    const c = hex.toLowerCase();
    setColor(c);
    const mine = [c, ...(settingsRef.current?.freeColors?.length ? settingsRef.current.freeColors : STARTER_COLORS).filter((x) => x.toLowerCase() !== c)].slice(0, 16);
    updateSettings({ freeColors: mine });
    const pal = mine.map((x) => ({ code: '', color: x }));
    paletteRef.current = pal;
    setPalette(pal);
  };

  pickRef.current = useFreeColor;

  const onColorInput = (e) => {
    const hex = e.target.value;
    if (free && editIndexRef.current === -1) { useFreeColor(hex); return; }
    const i = editIndexRef.current;
    if (i >= 0 && i < palette.length) {
      setPal(palette.map((s, j) => (j === i ? { ...s, color: hex } : s)));
    } else if (i === -2) {
      setPal([...palette, { code: nextCode(), color: hex }]);
    }
    setColor(hex);
  };

  const addSwatch = () => {
    editIndexRef.current = -2;
    colorInputRef.current.value = color;
    colorInputRef.current.click();
  };

  const customColor = () => {
    editIndexRef.current = -1;
    colorInputRef.current.value = color;
    colorInputRef.current.click();
  };

  // (a page made from a picture is printed with its own numbers and letters: they stay put)
  const nextCode = () => {
    if (!madeRef.current) return CODES[palette.length] ?? String(palette.length + 1);
    for (let i = 0; ; i++) if (!palette.some((s) => s.code === markFor(i))) return markFor(i);
  };

  const removeSwatch = (i) => {
    if (madeRef.current) { setPal(palette.filter((_, j) => j !== i)); return; }
    setPal(palette.filter((_, j) => j !== i).map((s, j) => ({ ...s, code: CODES[j] ?? String(j + 1) })));
  };

  const relabel = (i) => {
    const code = prompt('Code printed on the page for this color', palette[i].code);
    if (code == null || !code.trim()) return;
    setPal(palette.map((s, j) => (j === i ? { ...s, code: code.trim().slice(0, 3) } : s)));
  };

  const [pickKey, setPickKey] = useState(false);
  const [pickBusy, setPickBusy] = useState(false);
  // Where this book's key sits, kept so the rest of its pages find it too.
  const rememberKeyArea = async (area) => {
    const b = bookRef.current;
    if (!b || !area) return;
    const same = b.keyArea && Math.abs(b.keyArea.y0 - area.y0) < 0.01 && Math.abs(b.keyArea.y1 - area.y1) < 0.01;
    if (same) return;
    try {
      const fresh = (await dbGet('books', bookId)) || b;
      const next = { ...fresh, keyArea: { y0: area.y0, y1: area.y1 } };
      await dbPut('books', bookId, next);
      bookRef.current = next;
      setBook(next);
    } catch (e) { console.warn('Could not keep the key spot', e); }
  };

  // Re-read key always reads the page as uploaded, key and all (a clean
  // page only crops what's shown). If the key isn't where keys usually
  // are, the person boxes it.
  const redetect = () => {
    const p = painterRef.current;
    if (!p?.pageData) return;
    if (madeRef.current) { setPal(madeRef.current.palette); setPaletteSource('made'); return; }
    let pal = book?.kind === 'photos' ? detectKeyPalette(p.pageData) : [];
    let area = null;
    if (pal.length < 3) ({ pal, area } = findKeyPalette(p.pageData, book?.kind === 'photos', bookRef.current?.keyArea));
    if (!pal.length) { setPickKey(true); return; }
    setPal(pal);
    setPaletteSource('detected');
    if (area && book?.kind !== 'photos') rememberKeyArea(area);
    showToast(`Found ${pal.length} colors.`);
  };

  const readBoxedKey = (rect) => {
    const p = painterRef.current;
    if (!p?.pageData) return;
    setPickBusy(true);
    setTimeout(() => {
      try {
        const { pal, area } = keyInBox(p.pageData, rect);
        if (!pal.length) { showToast('No color swatches in that box. Try a box around just the row of colors.'); return; }
        setPal(pal);
        setPaletteSource('detected');
        setPickKey(false);
        if (book?.kind !== 'photos') rememberKeyArea(area);
        showToast(`Found ${pal.length} colors.`);
      } finally { setPickBusy(false); }
    }, 30);
  };

  // ------------------------------------------------------------- export

  const exportImage = async () => {
    const p = painterRef.current;
    if (!p?.W) return;
    const c = p.composite(0, true);
    const blob = await canvasToBlob(c, 'image/png');
    c.width = c.height = 0;
    const name = `${(book?.name || 'page').replace(/[^\w\s.-]/g, '')} - page ${page}${smooth ? ' finished' : ''}.png`;
    const file = new File([blob], name, { type: 'image/png' });
    const touch = navigator.maxTouchPoints > 1 || /iPad|iPhone|Android/i.test(navigator.userAgent);
    if (touch && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; }
      catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };

  const goPage = (n) => { saveNow(); carryKid = artistRef.current || comingKid.current; go(`/book/${bookId}/page/${n}`); };

  const free = isFreeBook(book);
  const blank = blankOf(book, page);
  const p = painterRef.current;
  const tool = TOOLS.some((t) => t.id === settings?.tool) ? settings.tool : 'fill';
  const brushy = free ? !['fill', 'pattern'].includes(tool) : penMode(settings);
  const saveLabel = { saved: 'Saved', saving: 'Saving…', unsaved: 'Edited', error: 'Save failed' }[saveState];
  const pctLabel = pct > 0 && pct < 0.01 ? '<1%' : `${Math.min(100, Math.floor(pct * 100))}%`;
  const done = pct >= DONE_AT;
  const pickedSwatch = palette.find((s) => s.color.toLowerCase() === color.toLowerCase());

  return (
    <div className={`editor${free ? ' free' : ''}`}>
      <header className="topbar editor-top">
        <button className="icon-btn" onClick={() => { saveNow(); go(blank ? '/' : `/book/${bookId}`); }} title="Back to pages"><Icon.back /></button>
        <div className="page-nav">
          <button className="icon-btn sm" disabled={!book || !stepPage(book, page, -1)} onClick={() => goPage(stepPage(book, page, -1))} title="Previous page"><Icon.back /></button>
          <span className="page-title">{blank ? 'Drawing' : 'Page'} {page}<span className="of">{book && !blank ? ` / ${book.pageCount}` : ''}</span></span>
          <button className="icon-btn sm" disabled={!book || !stepPage(book, page, 1)} onClick={() => goPage(stepPage(book, page, 1))} title="Next page"><Icon.next /></button>
        </div>
        {artist && blank && <span className="kid-chip" style={{ '--kid': kidColor(settings, artist) }}>{artist}</span>}
        {artist && !blank && (settings?.artists || []).length > 1 && (
          <button className="kid-chip" style={{ '--kid': kidColor(settings, artist) }} title="Switch who's coloring"
            onClick={() => { const names = settings.artists; setArtist(names[(names.indexOf(artist) + 1) % names.length]); }}>
            {artist}
          </button>
        )}
        {!blank && <div className="progress-chip" title="How much of the page is colored">
          <div className="progress-bar"><div style={{ width: `${Math.min(100, pct * 100)}%` }} /></div>
          <span>{pctLabel}</span>
        </div>}
        <span className={`save-state ${saveState}`}>{saveLabel}</span>
        {reading && <span className="reading-chip"><span className="spinner sm" /> Reading numbers…</span>}
        <div className="spacer" />
        {!blank && <button
          className={`pill smooth-btn ${smooth ? 'on' : ''} ${done && !smooth ? 'glow' : ''}`}
          onClick={() => toggleSmooth()}
          title="Hide the divider lines and numbers in colored areas"
        >
          <Icon.sparkle /> {smooth ? 'Show lines' : 'Finished look'}
        </button>}
        <button className="zoom-chip" onClick={() => p?.fit()} title="Fit page (0)">{Math.round(zoom * 100)}%</button>
        <button className="icon-btn" onClick={exportImage} title="Save image"><Icon.share /></button>
        <button className={`icon-btn ${showSettings ? 'on' : ''}`} onClick={() => setShowSettings((v) => !v)} title="Settings"><Icon.gear /></button>
      </header>

      <div className="canvas-area" ref={viewportRef} role="application" aria-label="Coloring page">
        <div className="stage" ref={stageRef}>
          <canvas ref={colorRef} className="layer paint" />
          <canvas className="layer cloth-layer" width="1" height="1" />
          <canvas className="layer focus-layer" width="1" height="1" />
          <canvas ref={lineRef} className="layer lines" />
          <canvas className="layer outline-layer" width="1" height="1" />
          <canvas className="layer solids-layer" width="1" height="1" />
          <div className="layer grain-layer" />
          <canvas ref={smoothRef} className="layer smooth-layer" />
          <canvas className="layer smooth-bare" width="1" height="1" />
          <canvas className="layer hint-layer" width="1" height="1" />
          <canvas className="key-strip" width="1" height="1" aria-label="The color key as printed" />
        </div>
        <canvas className="wet-layer" width="1" height="1" />
        <canvas className="ink-layer" width="1" height="1" />
        {settings?.showAnswer && answer?.src && !loading && (
          <div className="answer-pip" ref={pipRef} style={{ width: pipWidth }} title="Pinch to make it bigger or smaller"
            onPointerDown={onPipDown} onPointerMove={onPipMove} onPointerUp={onPipUp} onPointerCancel={onPipUp}>
            <img src={answerSrc} alt="The finished picture, from the answers in the back of the book" />
            <button className="icon-btn sm answer-close" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); updateSettings({ showAnswer: false }); }} aria-label="Hide the answer"><Icon.close /></button>
          </div>
        )}
        {loading && <div className="overlay"><span className="spinner" /> {loading}</div>}
        {smoothing && <div className="overlay"><span className="spinner" /> Finishing…</div>}
        {error && (
          <div className="overlay error">
            <p>{error}</p>
            <button className="pill" onClick={() => go(`/book/${bookId}`)}>Back to pages</button>
          </div>
        )}
        {kidAsk && (
          <div className="kid-ask">
            <b>Who's coloring?</b>
            <div className="kid-ask-row">
              {(settings?.artists || []).map((n) => (
                <button key={n} className="kid-btn" style={{ '--kid': kidColor(settings, n) }} onClick={() => pickKid(n)}>
                  <span className="kid-name">{n}</span>
                  <span className="kid-pct">{kidAsk.pct[n] >= DONE_AT ? 'Finished ✓' : kidAsk.pct[n] > 0 ? `${Math.max(1, Math.floor(kidAsk.pct[n] * 100))}% colored` : 'Not started'}</span>
                  {kidAsk.earlier?.[n] && <span className="kid-pct">(picks up the earlier coloring)</span>}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {free && settings && !loading && (
        <aside className="tool-rail" aria-label="Tools">
          {TOOLS.map((t) => {
            const I = Icon[t.icon];
            return (
              <button key={t.id} className={`tool ${tool === t.id ? 'on' : ''}`} onClick={() => updateSettings({ tool: t.id })} title={t.tip} aria-pressed={tool === t.id}>
                <I width={24} height={24} /><span>{t.label}</span>
                {tool === t.id && t.id !== 'eraser' && <i className="tool-ink" style={{ background: color }} />}
              </button>
            );
          })}
          <button className="tool done-tool" onClick={imDone} title="Frame it and put it in the Gallery">
            <Icon.star width={24} height={24} /><span>I'm done!</span>
          </button>
        </aside>
      )}

      {free && brushy && settings && !loading && (
        <div className="brush-dials">
          <Dial label="Size" value={sizeTo(toolOf(settings, tool).size)} onChange={(v) => { if (p) p.brushScreen = sizeAt(v); }}
            onDone={(v) => setToolFeel(tool, { size: Math.round(sizeAt(v) * 10) / 10 })}
            preview={(v) => <i style={{ width: sizeAt(v), height: sizeAt(v), background: tool === 'eraser' || tool === 'blend' ? '#d8d8dc' : color }} />} />
          {tool !== 'brush' && (
            <Dial label="Strength" value={(toolOf(settings, tool).strength - 0.1) / 0.9} onChange={(v) => { if (p) p.strength = strengthAt(v); }}
              onDone={(v) => setToolFeel(tool, { strength: Math.round(strengthAt(v) * 100) / 100 })}
              preview={(v) => <em>{Math.round(strengthAt(v) * 100)}%</em>} />
          )}
        </div>
      )}

      {!free && !sewing && penMode(settings) && !loading && !smooth && (() => {
        const key = settings.mode === 'erase' ? 'eraserSize' : 'penSize';
        return (
          <div className="brush-dials">
            <Dial key={key} label="Size" value={sizeTo(settings[key])} onChange={(v) => { if (p) p.brushScreen = sizeAt(v); }}
              onDone={(v) => updateSettings({ [key]: Math.round(sizeAt(v) * 10) / 10 })}
              preview={(v) => <i style={{ width: sizeAt(v), height: sizeAt(v), background: key === 'eraserSize' ? '#d8d8dc' : color }} />} />
          </div>
        );
      })()}

      {free && tool === 'pattern' && settings && !loading && (
        <div className="pattern-pick" aria-label="Patterns">
          {PATTERNS.map((pt) => (
            <button key={pt.id} className={(settings.pattern || 'dots') === pt.id ? 'on' : ''} onClick={() => updateSettings({ pattern: pt.id })}>
              <span className={`pat-chip pat-${pt.id}`} style={{ '--c': color }} />
              <span>{pt.label}</span>
            </button>
          ))}
        </div>
      )}

      {cheer && <div className="cheer" aria-hidden="true">{Array.from({ length: 24 }, (_, i) => <i key={i} style={{ '--i': i, '--k': kidColor(settings, artist) || '#ff5c8a' }} />)}</div>}

      <div className="undo-dock">
        <button className="undo-big" disabled={!hist.canUndo || smooth} onClick={() => p?.undo()} title="Undo (two-finger tap)" aria-label="Undo">
          <Icon.undo width={30} height={30} />
        </button>
        <button className="redo-small" disabled={!hist.canRedo || smooth} onClick={() => p?.redo()} title="Redo (three-finger tap)" aria-label="Redo">
          <Icon.redo />
        </button>
      </div>

      {!smooth && !editPalette && pickedSwatch && (
        <SpotsLeft painter={p} statusRef={statusRef} code={pickedSwatch.code} color={pickedSwatch.color} left={codeInfo?.remaining[pickedSwatch.code] || 0} />
      )}

      <footer className="palette-bar">
        {settings && !free && (
          <div className="mode-box">
            <div className="mode-toggle" role="radiogroup" aria-label="Coloring mode">
              {(sewing ? [['fill', 'Stitch', 'fill', 'Tap a square to sew it'], ['brush', 'Drag', 'pen', 'Sew by dragging'], ['erase', 'Unpick', 'eraser', 'Pull stitches out']]
                : [['fill', 'Fill', 'fill', 'Tap a shape to fill it'], ['brush', 'Pen', 'pen', 'Color by dragging'], ['erase', 'Eraser', 'eraser', 'Rub out color']]).map(([id, label, icon, tip]) => {
                const I = Icon[icon], on = (penMode(settings) ? settings.mode : 'fill') === id;
                return <button key={id} className={on ? 'on' : ''} onClick={() => updateSettings({ mode: id })} title={tip} aria-label={label} aria-pressed={on}><I width={20} height={20} /><span>{label}</span></button>;
              })}
            </div>
            {settings.mode === 'brush' && !sewing && (
              <div className="pen-lines" role="group" aria-label="Where the pen colors">
                {[[true, 'Free', 'Colors anywhere, over any lines'], [false, 'In lines', 'Stays inside the shape you start in']].map(([v, label, tip]) => {
                  const on = (settings.brushLayer !== false) === v;
                  return <button key={label} className={on ? 'on' : ''} title={tip} aria-pressed={on} onClick={() => updateSettings(v ? { brushLayer: true } : { brushLayer: false, brushClip: true })}>{label}</button>;
                })}
              </div>
            )}
          </div>
        )}
        <button className={`current${free ? ' big-pick' : ''}`} style={{ background: color }} onClick={free ? () => setShowPicker(true) : customColor} title="Pick any color" />
        <div className="swatches">
          {palette.map((s, i) => (
            <div key={i} className={`swatch-wrap ${editPalette ? 'editing' : ''}`}>
              <button
                className={`swatch ${!editPalette && s.color.toLowerCase() === color.toLowerCase() ? 'on' : ''} ${!editPalette && codeInfo?.done.has(s.code) ? 'done' : ''}`}
                style={{ background: s.color, color: textOn(s.color) }}
                onClick={() => (free ? setColor(s.color) : pickSwatch(i))}
                onDoubleClick={() => editPalette && relabel(i)}
                title={free ? 'Color with this' : editPalette ? 'Tap to change color, double-tap to change code' : codeInfo?.done.has(s.code) ? `${s.code}: all done` : `Code ${s.code}`}
              >
                {s.code}
                {!editPalette && codeInfo?.done.has(s.code) && <span className="swatch-badge done">✓</span>}
              </button>
              {editPalette && <button className="swatch-x" onClick={() => removeSwatch(i)} title="Remove"><Icon.close width={12} height={12} /></button>}
            </div>
          ))}
          {!free && !editPalette && !palette.some((s) => s.color.toLowerCase() === WHITE) && (
            <div className="swatch-wrap white-wrap">
              <button
                className={`swatch white ${color.toLowerCase() === WHITE ? 'on' : ''}`}
                onClick={() => setColor(WHITE)}
                title="White, for spots the key leaves out"
                aria-label="White"
              />
            </div>
          )}
          {editPalette && <button className="swatch add" onClick={addSwatch} title="Add color"><Icon.plus /></button>}
        </div>
        {free && <button className="pill more-colors" onClick={() => setShowPicker(true)}><Icon.palette /> More colors</button>}
        {!free && <div className="palette-actions">
          {editPalette && <button className="pill" onClick={redetect} title="Read the key from the page again"><Icon.refresh /> Re-read key</button>}
          <button className={`pill ${editPalette ? 'on' : ''}`} onClick={() => setEditPalette((v) => !v)}>
            {editPalette ? 'Done' : <><Icon.edit /> Edit</>}
          </button>
        </div>}
        <input ref={colorInputRef} type="color" className="hidden-color" onChange={onColorInput} />
      </footer>

      {showPicker && (
        <ColorPicker color={color} onClose={() => setShowPicker(false)}
          onPick={(c) => { useFreeColor(c); setShowPicker(false); }}
          onSet={(colors) => {
            const mine = colors.map((c) => c.toLowerCase());
            updateSettings({ freeColors: mine });
            const pal = mine.map((x) => ({ code: '', color: x }));
            paletteRef.current = pal;
            setPalette(pal);
            setColor(mine[0]);
            setShowPicker(false);
          }}
          onAny={() => { setShowPicker(false); customColor(); }} />
      )}

      {pickKey && painterRef.current?.pageData && (
        <KeyPicker pageData={painterRef.current.pageData} busy={pickBusy} onPick={readBoxedKey} onCancel={() => setPickKey(false)} />
      )}

      {browse && book && (
        <AnswerBrowser book={book} current={browse.current} busy={answerBusy} onPick={browsePick} onCancel={() => setBrowse(null)} />
      )}

      {showSettings && settings && (
        <div className="settings-panel">
          <div className="settings-head"><b>Settings</b><button className="icon-btn sm" onClick={() => setShowSettings(false)}><Icon.close /></button></div>
          {book && !free && (
            <div className="answer-box">
              <b>Answer</b>
              {answerPick ? (
                <>
                  <small className="muted">That page has several pictures. Tap the one for this page.</small>
                  <div className="answer-pick">
                    {answerPick.thumbs.map((u, k) => (
                      <button key={k} onClick={() => pickAnswer(k)} disabled={answerBusy}><img src={u} alt={`Picture ${k + 1}`} /></button>
                    ))}
                  </div>
                  <div className="settings-row"><button className="pill" onClick={closePick}>Cancel</button></div>
                </>
              ) : answer?.src ? (
                <>
                  <img src={answerSrc} alt="The finished picture for this page" />
                  {answer.colored && (
                    <div className="seg">{[['photo', 'Photo'], ['colored', 'Colored in']].map(([k, l]) => <button key={k} className={answerLook === k ? 'on' : ''} aria-pressed={answerLook === k} onClick={() => setAnswerLook(k)}>{l}</button>)}</div>
                  )}
                  {book.kind === 'pdf' && !answer.mine && answerAt && (
                    <div className="settings-row answer-step">
                      <small className="muted">Not this page's picture?</small>
                      <button className="pill" onClick={() => stepAnswer(-1)} disabled={answerBusy || answerAt.i <= 0}>Previous</button>
                      <button className="pill" onClick={() => stepAnswer(1)} disabled={answerBusy || answerAt.i >= answerAt.n - 1}>Next</button>
                      <button className="pill" onClick={openBrowse} disabled={answerBusy}>See all</button>
                    </div>
                  )}
                  <label className="check"><input type="checkbox" checked={!!settings.showAnswer} onChange={(e) => updateSettings({ showAnswer: e.target.checked })} /> Show it beside the page</label>
                  {book.kind === 'pdf' && !answer.mine && (
                    <label className="check"><input type="checkbox" checked={settings.useAnswer !== false} onChange={(e) => { updateSettings({ useAnswer: e.target.checked }); runAnalysis(); }} /> Use it to read the numbers (settles look-alikes like 8 and B)</label>
                  )}
                  {answer.mine && (
                    <div className="settings-row">
                      <label className="pill file-pill">Replace<input type="file" accept="image/*" onChange={onAnswerFile} hidden /></label>
                      <button className="pill" onClick={dropAnswer}>Remove</button>
                      {answerTotal > 0 && <button className="pill" onClick={openBrowse}>Book's answers</button>}
                    </div>
                  )}
                </>
              ) : answer?.none ? (
                <>
                  <small className="muted">{book.kind === 'pdf' ? (answerTotal > 0 ? 'No answer picture was matched to this page.' : 'This book has no answer picture for this page.') : 'Add a picture of the finished page (from the answers in the back of your book) to see it while coloring.'}</small>
                  <div className="settings-row">
                    {answerTotal > 0 && <button className="pill primary" onClick={openBrowse} disabled={answerBusy}>Pick from the book's answers</button>}
                    <label className={`pill file-pill ${answerBusy ? 'disabled' : ''}`}>{answerBusy ? 'Reading the picture…' : 'Add a photo'}<input type="file" accept="image/*" onChange={onAnswerFile} hidden disabled={answerBusy} /></label>
                  </div>
                </>
              ) : <small className="muted">Looking for the answer…</small>}
            </div>
          )}
          <div className="settings-pick" role="group" aria-label="Pencil feel"><b>Pencil feel</b>
            <div className="seg">{[['light', 'Light touch'], ['normal', 'Normal'], ['firm', 'Firm press']].map(([k, l]) => <button key={k} className={(settings.feel || 'normal') === k ? 'on' : ''} aria-pressed={(settings.feel || 'normal') === k} onClick={() => updateSettings({ feel: k })}>{l}</button>)}</div>
            <small>Light touch: a gentle press already colors wide and dark.</small>
          </div>
          <div className="settings-pick" role="group" aria-label="Steady lines"><b>Steady lines</b>
            <div className="seg">{[['off', 'Off'], ['some', 'A little'], ['lots', 'A lot']].map(([k, l]) => <button key={k} className={(settings.steady || 'some') === k ? 'on' : ''} aria-pressed={(settings.steady || 'some') === k} onClick={() => updateSettings({ steady: k })}>{l}</button>)}</div>
            <small>Smooths out a shaky hand.</small>
          </div>
          <label>Close line gaps <span>{settings.gap}px</span>
            <input type="range" min="0" max="4" step="1" value={settings.gap} onChange={(e) => updateSettings({ gap: +e.target.value })} />
            <small>Raise it if a fill leaks into a neighboring shape.</small>
          </label>
          <label>Faint line detection <span>{settings.threshold}</span>
            <input type="range" min="150" max="250" step="1" value={settings.threshold} onChange={(e) => updateSettings({ threshold: +e.target.value })} />
            <small>Higher catches lighter lines. Lower it if fills stop at specks of dust.</small>
          </label>
          <label>Line darkness <span>{settings.lineStrength.toFixed(1)}×</span>
            <input type="range" min="1" max="5" step="0.1" value={settings.lineStrength} onChange={(e) => updateSettings({ lineStrength: +e.target.value })} />
          </label>
          {!free && <label className="check"><input type="checkbox" checked={settings.brushLayer !== false} onChange={(e) => updateSettings({ brushLayer: e.target.checked })} /> Pen colors freely over the lines, like a layer on top (fills go under it)</label>}
          {(free || settings.brushLayer === false) && <label className="check"><input type="checkbox" checked={settings.brushClip !== false} onChange={(e) => updateSettings({ brushClip: e.target.checked })} /> {free ? 'Brush' : 'Pen'} stays inside the shape you start in</label>}
          {!free && <label className="check"><input type="checkbox" checked={settings.rightColorOnly !== false} onChange={(e) => updateSettings({ rightColorOnly: e.target.checked })} /> Check the color: a shape with a clear number asks before taking another number's color</label>}
          <label className="check"><input type="checkbox" checked={!!settings.tapToClear} onChange={(e) => updateSettings({ tapToClear: e.target.checked })} /> Tap a colored shape again to clear it (off: only Undo takes colors back)</label>
          <label className="check"><input type="checkbox" checked={settings.keepBrushed !== false} onChange={(e) => updateSettings({ keepBrushed: e.target.checked })} /> {free ? 'Brushed' : 'Pen'} colors stay put: a fill never covers what you colored with the {free ? 'brush' : 'pen'} (for fixing spots where the lines are wrong)</label>
          {!free && <label className="check"><input type="checkbox" checked={settings.fillTouching !== false} onChange={(e) => updateSettings({ fillTouching: e.target.checked })} /> Also fill touching shapes with the same number</label>}
          {!free && <label className="check"><input type="checkbox" checked={settings.fillNumbers !== false} onChange={(e) => updateSettings({ fillNumbers: e.target.checked })} /> Colors cover the numbers, like markers (outlines always stay)</label>}
          <label className="check"><input type="checkbox" checked={settings.markerTexture !== false} onChange={(e) => updateSettings({ markerTexture: e.target.checked })} /> Marker texture on the colors</label>
          {!free && <label className="check"><input type="checkbox" checked={settings.focus !== false} onChange={(e) => updateSettings({ focus: e.target.checked })} /> Highlight the spots left for the picked color</label>}
          {!free && <label className="check"><input type="checkbox" checked={settings.showKey !== false} onChange={(e) => updateSettings({ showKey: e.target.checked })} /> Show the printed color key under the page</label>}
          <label className="check"><input type="checkbox" checked={settings.redraw !== false} onChange={(e) => updateSettings({ redraw: e.target.checked })} /> Clean page: crop to the picture, redraw the lines and retype clear numbers</label>
          {settings.redraw !== false && !madeRef.current && (
            <label className="check"><input type="checkbox" checked={free ? settings.showOriginalFree !== false : !!settings.showOriginal} onChange={(e) => updateSettings(free ? { showOriginalFree: e.target.checked } : { showOriginal: e.target.checked })} /> {free ? 'Show the book\'s own lines (fills still follow the clean lines)' : 'Show the original lines and numbers (fills still follow the clean lines)'}</label>
          )}
          {settings.redraw !== false && (
            <label className="check"><input type="checkbox" checked={settings.sharpInk !== false} onChange={(e) => updateSettings({ sharpInk: e.target.checked })} /> Sharp lines: redraw the lines and numbers crisp at any zoom</label>
          )}
          <label>Detail
            <select value={settings.quality} onChange={(e) => updateSettings({ quality: +e.target.value })}>
              <option value={2000}>Standard (faster)</option>
              <option value={2800}>High</option>
              <option value={3600}>Very high (desktop)</option>
            </select>
            <small>Applies when a page is opened.</small>
          </label>
          <div className="settings-field">
            <span>Who's coloring</span>
            <div className="artist-pick">
              {(settings.artists || []).map((n) => (
                <button key={n} className={`pill${artist === n ? ' primary' : ''}`} onClick={() => setArtist(n)}>{n}</button>
              ))}
            </div>
            <label>Who colors (names, separated by commas)
              <input type="text" defaultValue={(settings.artists || []).join(', ')}
                onBlur={(e) => updateSettings({ artists: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />
            </label>
          </div>
          <div className="settings-row">
            <button className="pill danger" onClick={startOver}><Icon.trash /> {pct >= DONE_AT || smooth ? 'Start over' : 'Clear page'}</button>
          </div>
          <p className="muted small">
            Fill mode: tap a shape or its number (Undo takes a color back). {free ? 'Brush' : 'Pen'} mode: drag to color{!free && settings.brushLayer !== false ? ', right over the lines and numbers.' : ". When you lift your finger, shapes you've colored more than half of fill in neatly and bits over the lines are cleaned up."} {free ? 'Brushed' : 'Pen'} colors stay put, so if a fill spills into the wrong number, {free ? 'brush' : 'draw'} the right color over that part and later fills leave it alone. Two fingers move the page. Two-finger tap undoes, three-finger tap redoes.
            {!free && ' Hold the pen still on a number to pick its color.'}
            {free ? 'Coloring book: tap the big color circle or More colors to pick any color; your latest colors stay in the bar.' : <>
            A ✓ on a swatch means every shape with that number is colored. The white swatch at the end is for spots the key leaves out.
            Palette: {paletteSource === 'detected' || paletteSource === 'upgraded' ? 'read from the page key' : paletteSource === 'saved' ? 'saved with this page' : 'starter colors'}.</>}
          </p>
          <p className="muted small">Version {__BUILD__}</p>
        </div>
      )}

      {saveAlert && <div className="save-alert" role="alert">{saveAlert}</div>}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
