import { mark } from './perf.js';
import { layStroke, strokeLevel, patternColor, WetStroke, smudge, MEDIA, boxBlur } from './media.js';
import { markOutlines, canvasOutlines, lineTiles, drawInk } from './ink.js';
import { floodFill } from './fill.js';
import { buildPartition, shapeMask } from './partition.js';
import { makeLineImage, makeBarrier, toGray, hexToRgb, canvasToBlob, dilate, cleanScan } from './imageproc.js';
import { finishedLook } from './smooth.js';
import { neighbours } from './codes.js';
import { lineMask } from './redraw.js';
import { keyTop } from './key.js';

const UNDO_BYTES = 220 * 1024 * 1024;
const RETYPE_FONT = 'Arial, Helvetica, "Liberation Sans", sans-serif';
const TAP_SLOP = 12;          // px a finger may move and still count as a tap
const GESTURE_TAP_MS = 350;   // two/three-finger tap window
const PEN_SLOP = 18;          // same, for a pencil (its tip skids a little on glass)
const PALM_PX = 80;           // a touch this wide is a hand, not a finger or thumb (pencil users)
const PEN_LOST_MS = 4000;     // a pencil silent this long has left without saying so
const HOLD_MS = 600;          // held still this long on a color: pick it up
const TOGETHER_MS = 600;      // fingers landing this close in time belong together
const PALM_AFTER_MS = 400;    // touches this soon after the pencil are the hand holding it
const PEN_IDLE_MS = 120000;   // pencil unused this long: fingers draw again
const FILL_ANIM_MAX = 4e6;    // shapes bigger than this (bounding box, px) fill at once

/**
 * A soft marker texture for the colors: faint streaks where strokes overlap
 * and a little paper grain, as a seamless gray tile centered on mid gray
 * (blended with "overlay", which leaves white paper and black ink alone).
 */
let markerTileUrl = null;
export function markerTile() {
  if (markerTileUrl) return markerTileUrl;
  const S = 256;
  const c = makeCanvas(S, S);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S), d = img.data;
  // streaks: a few waves with whole periods across the tile (so it tiles)
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const waves = [];
  for (let k = 0; k < 7; k++) waves.push({ f: 3 + Math.floor(rnd() * 12), ph: rnd() * Math.PI * 2, a: 0.5 + rnd() });
  const wob = [{ f: 1, ph: rnd() * 6.28, a: 6 }, { f: 2, ph: rnd() * 6.28, a: 3 }];
  const noise = new Float32Array(S * S);
  for (let i = 0; i < noise.length; i++) noise[i] = rnd() - 0.5;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let yy = y;
      for (const w of wob) yy += w.a * Math.sin((2 * Math.PI * w.f * x) / S + w.ph);
      let band = 0, tot = 0;
      for (const w of waves) { band += w.a * Math.cos((2 * Math.PI * w.f * yy) / S + w.ph); tot += w.a; }
      band /= tot; // -1..1
      // grain: averaged with its neighbours (wrapping), so it isn't pixel noise
      const n = (noise[y * S + x] * 2 + noise[y * S + ((x + 1) % S)] + noise[((y + 1) % S) * S + x]) / 4;
      const v = 128 + band * 15 + n * 16;
      const o = (y * S + x) * 4;
      d[o] = d[o + 1] = d[o + 2] = Math.round(v); d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  markerTileUrl = { canvas: c, url: c.toDataURL('image/png') };
  return markerTileUrl;
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** How far the pencil is laid on its side: 0 (held upright, as for writing) to 1 (flat). */
function penTilt(e) {
  let up = e.altitudeAngle; // angle from the page
  if (up === undefined || (up === 0 && !e.tiltX && !e.tiltY)) {
    if (!e.tiltX && !e.tiltY) return 0;
    const r = Math.PI / 180;
    up = Math.atan(1 / Math.hypot(Math.tan(e.tiltX * r), Math.tan(e.tiltY * r)));
  }
  const deg = (up * 180) / Math.PI;
  return Math.max(0, Math.min(1, (42 - deg) / 20)); // from 42 degrees down to 22
}

/**
 * The coloring engine, built for touch first.
 *   tap (finger, Pencil or mouse) -> fill the shape (tap again with the same
 *                                    color to clear it)
 *   one-finger / mouse drag       -> move the page
 *   two-finger pinch              -> zoom
 *   two-finger tap                -> undo
 *   three-finger tap              -> redo
 *   wheel / ctrl+wheel            -> pan / zoom on desktop
 *
 * Layers: paint canvas, line canvas (mix-blend-mode multiply), and a smooth
 * canvas that replaces both when "smooth finish" is on.
 */
export class Painter {
  constructor(viewport, stage, colorCanvas, lineCanvas, smoothCanvas, callbacks = {}) {
    this.viewport = viewport;
    this.stage = stage;
    this.colorCanvas = colorCanvas;
    this.lineCanvas = lineCanvas;
    this.smoothCanvas = smoothCanvas;
    this.cb = callbacks;

    this.color = '#c0392b';
    this.palette = [];
    this.settings = {};
    this.mode = 'fill';        // 'fill' (tap a shape) or 'brush' (paint by dragging)
    this.brushSize = 40;       // brush diameter in page pixels (used when brushScreen is not set)
    this.brushScreen = 0;      // brush diameter in screen points: the same under the finger at any zoom
    this.brushClip = true;     // the brush only colors inside the shape a stroke starts in
    this.smoothing = 1;        // how much hand shake is taken out (0 = none)
    this.erasing = false;      // color by number: the pen rubs out
    this.brushLayer = true;    // color by number: the brush colors freely, as a layer over the page
    this.analysis = null;      // printed-code analysis (set by the editor)
    this.getStatus = null;     // () => latest codeStatus result
    this.paper = null;         // a blank drawing page: its color [r, g, b] (the bottom coat of paint)
    this.strength = 1;         // coloring-book tools: how strong the color goes on (0..1)
    this.feel = 1;             // pencil feel: below 1 a light touch counts for more, above 1 for less
    this.locked = false; // true while the smooth finish is shown

    this.W = 0;
    this.H = 0;
    this.view = { x: 0, y: 0, s: 1 };
    this.fitS = 1;
    this.pointers = new Map(); // what's drawing, dragging or zooming
    this.touches = new Map();  // every finger (or hand) on the page
    this.action = null;
    this.gesture = null;
    this.undoStack = [];
    this.redoStack = [];
    // Brushed by hand: 1 per pixel colored with the brush. A fill leaves
    // those pixels alone, so fixing a spot where the printed lines are wrong
    // sticks (null until something is brushed).
    this.hand = null;
    // Sharp ink drawn at screen resolution (see ink.js), when the page has one.
    this.inkCanvas = viewport.querySelector('.ink-layer');
    this.wetCanvas = viewport.querySelector('.wet-layer');
    this.inkGeo = null;
    // Print that paint never covers (solid black areas), drawn above the paint.
    this.solidsCanvas = stage.querySelector('.solids-layer');
    // The lines over the paint: each line stays until both shapes it divides are colored.
    this.outlineCanvas = stage.querySelector('.outline-layer');
    // The finished look without its print, under sharp lines (see setSmooth).
    this.bareCanvas = stage.querySelector('.smooth-bare');
    this.fin = null;
    this.paintVer = 0;
    this.grainLayer = stage.querySelector('.grain-layer');
    this.anim = null;
    this.bind();
  }

  // ---------------------------------------------------------------- setup

  bind() {
    const v = this.viewport;
    this.handlers = {
      pointerdown: (e) => this.onDown(e),
      pointermove: (e) => this.onMove(e),
      pointerup: (e) => this.onUp(e, false),
      pointercancel: (e) => this.onUp(e, true),
      lostpointercapture: (e) => { if (this.pointers.has(e.pointerId) || this.touches.has(e.pointerId)) this.onUp(e, false); },
      wheel: (e) => this.onWheel(e),
      pointerleave: () => this.hideRing(),
      contextmenu: (e) => e.preventDefault(),
      gesturestart: (e) => e.preventDefault(),
      gesturechange: (e) => e.preventDefault(),
    };
    for (const [k, fn] of Object.entries(this.handlers)) v.addEventListener(k, fn, { passive: false });
    this.keyDown = (e) => this.onKey(e);
    window.addEventListener('keydown', this.keyDown);
    // iPad sometimes takes a touch away without saying so (a swipe between
    // apps, a notification): once the screen reports no fingers left, or the
    // app is hidden, none may linger, or the next finger would "pinch" with it.
    this.touchEnd = (e) => {
      if (e.touches?.length || !this.touches.size) return;
      const ids = [...this.touches.keys()];
      setTimeout(() => this.release(ids), 0); // after the touches' own endings
    };
    this.onHidden = () => { if (document.visibilityState === 'hidden') this.release([...this.touches.keys()]); };
    window.addEventListener('touchend', this.touchEnd, { passive: true });
    window.addEventListener('touchcancel', this.touchEnd, { passive: true });
    document.addEventListener('visibilitychange', this.onHidden);
  }

  /** Let go of touches that are no longer there. */
  release(ids) {
    for (const id of ids) if (this.touches.has(id)) this.onUp({ pointerId: id }, this.action?.type !== 'stroke');
  }

  destroy() {
    this.settle();
    window.removeEventListener('touchend', this.touchEnd);
    window.removeEventListener('touchcancel', this.touchEnd);
    document.removeEventListener('visibilitychange', this.onHidden);
    for (const [k, fn] of Object.entries(this.handlers)) this.viewport.removeEventListener(k, fn);
    for (const c of [this.backup, this.strokeC]) if (c) { c.width = 0; c.height = 0; }
    this.strokeC?.remove();
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.inkRaf);
    cancelAnimationFrame(this.outlineRaf);
    cancelAnimationFrame(this.liveRaf);
    this.setStitches(null);
    clearTimeout(this.inkTimer);
    this.inkGeo = null;
    this.ring?.remove();
    this.dropClip();
    for (const t of [this.warmTimer, this.holdTimer, this.grainTimer, this.hintTimer, this.glideTimer]) clearTimeout(t);
    if (this._grainUrl) URL.revokeObjectURL(this._grainUrl);
    // Page-size canvases are big (tens of MB each) and iPad only gives them
    // back when it gets around to it; several pages in a row could run out.
    this.W = 0;
    this.pageToken = (this.pageToken || 0) + 1; // a page still being prepared stops here
    for (const cv of [this.inkCanvas, this.wetCanvas, this.colorCanvas, this.lineCanvas, this.smoothCanvas, this.bareCanvas, this.outlineCanvas, this.solidsCanvas,
      this.focusCanvas, this.hintCanvas, this.keyCanvas, this.lineOnly, this.coverC, this._clipTmp, this._grainMask, this.basePaint, this.fin?.print]) {
      if (cv) cv.width = cv.height = 0;
    }
    for (const k of ['pageData', 'lineData', 'gray', 'cleanGray', 'printGray', 'keepMap', 'barrier', 'part', 'analysis', 'hand']) this[k] = null;
    window.removeEventListener('keydown', this.keyDown);
    this.undoStack = [];
    this.redoStack = [];
  }

  /**
   * pageOpts.photo: the page came from a photo (lines pre-darkened, rougher).
   * pageOpts.prepare(job): optional async; returns { crop, trace } for a clean
   *   page (cropped to the picture, lines redrawn), or null for the page as
   *   scanned. Resolves false if another page was opened meanwhile.
   */
  async setPage(pageCanvas, settings, pageOpts = {}) {
    const token = (this.pageToken = (this.pageToken || 0) + 1);
    this.settle();
    const FW = pageCanvas.width, FH = pageCanvas.height;
    const photo = !!pageOpts.photo;
    // An extra page (cover, intro, answers): shown exactly as uploaded, no
    // cleanup, crop or redraw.
    const asIs = !!pageOpts.asIs;
    // The full page as printed: the color key is read from this (before any
    // crop), so every code keeps its color.
    const pageData = pageCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, FW, FH);
    // Lines and numbers come from a cleaned copy (solid instead of dotted).
    const fullLine = photo || asIs ? pageData : cleanScan(pageData);
    const fullGray = toGray(fullLine);
    const fullPrint = photo ? fullGray : toGray(pageData); // for reading the numbers
    const gap = (settings.gap ?? 1) + (photo ? 1 : 0);
    let clean = null;
    if (pageOpts.prepare && !asIs) {
      try {
        clean = await pageOpts.prepare({
          gray: fullGray, print: fullPrint === fullGray ? null : fullPrint, W: FW, H: FH,
          threshold: settings.threshold, gap, legendTop: keyTop(pageData, photo),
          scale: Math.max(FW, FH) / 2800,
        });
      } catch (e) {
        console.error('Preparing a clean page failed; using the page as scanned', e);
      }
      if (token !== this.pageToken) return false;
    }
    mark('prepared');

    this.photo = photo;
    this.asIs = asIs;
    this.settings = { ...settings };
    this.pageData = pageData;
    this.fullW = FW;
    this.fullH = FH;
    this.crop = clean?.crop || null;
    this.trace = clean?.trace || null;
    // Numbers found first in the sharp print (see spot.js), in page coordinates.
    this.spots = null;
    if (this.trace && clean?.spots?.length) {
      const c0 = this.crop || { x: 0, y: 0, w: FW, h: FH };
      this.spots = [];
      for (const sp of clean.spots) {
        const x = sp.x - c0.x, y = sp.y - c0.y;
        if (x < 0 || y < 0 || x + sp.w > c0.w || y + sp.h > c0.h) continue;
        const px = new Uint32Array(sp.px.length);
        for (let k = 0; k < sp.px.length; k++) { const i = sp.px[k]; px[k] = (((i / FW) | 0) - c0.y) * c0.w + (i % FW) - c0.x; }
        this.spots.push({ x, y, w: sp.w, h: sp.h, px });
      }
    }
    const c = this.crop || { x: 0, y: 0, w: FW, h: FH };
    const W = c.w, H = c.h;
    this.W = W;
    this.H = H;
    const cut = (g) => {
      if (!this.crop) return g;
      const out = new Uint8Array(W * H);
      for (let y = 0; y < H; y++) out.set(g.subarray((y + c.y) * FW + c.x, (y + c.y) * FW + c.x + W), y * W);
      return out;
    };
    if (this.crop) {
      const ld = new ImageData(W, H);
      for (let y = 0; y < H; y++) ld.data.set(fullLine.data.subarray(((y + c.y) * FW + c.x) * 4, ((y + c.y) * FW + c.x + W) * 4), y * W * 4);
      this.lineData = ld;
    } else this.lineData = fullLine;
    this.keyH = 0;
    this.stage.classList.toggle('no-key', settings.showKey === false);
    this.drawKeyStrip(pageData, this.crop, FW, FH);
    this.cleanGray = cut(fullGray);
    this.printGray = fullPrint === fullGray ? this.cleanGray : cut(fullPrint);
    this.keepMap = null;
    this.hiddenPolys = null;
    this.retyped = null;
    this.retypeMask = null;
    this.rawMarks = null;
    this.sharpMarks = null;
    this.focusHide = null;
    this.focusHideRegion = null;
    this.focusSig = null;
    this.inkGeo = null;
    this.solidsSig = null;
    this.coverC = null;
    this.coverDirty = true;
    this.segVis = null;
    this.lineOnly = null;
    this.paintVer++;
    const fc = this.focusCanvas || (this.focusCanvas = this.stage.querySelector('.focus-layer'));
    if (fc) { fc.width = 1; fc.height = 1; }
    // Fills stop at the redrawn lines (and at the printed marks, as before).
    this.gray = this.trace ? this.traceGray() : this.cleanGray;
    this.basePaint = null;

    for (const cv of [this.colorCanvas, this.lineCanvas]) { cv.width = W; cv.height = H; }
    this.setStitches(null);
    this.cells = null;
    this.smoothCanvas.width = 1;
    this.smoothCanvas.height = 1;
    this.setFinishInk(null);
    this.cctx = this.colorCanvas.getContext('2d', { willReadFrequently: true });
    this.lctx = this.lineCanvas.getContext('2d');
    // Brush helpers: a copy of the paint taken at stroke start, and the stroke.
    for (const cv of [this.backup, this.strokeC]) if (cv) { cv.width = 0; cv.height = 0; }
    this.strokeC?.remove();
    this.backup = makeCanvas(W, H);
    this.bctx = this.backup.getContext('2d', { willReadFrequently: true });
    this.stale = 'all';
    this.dropClip();
    this.strokeC = makeCanvas(W, H);
    // Coloring books and drawings: the stroke's own canvas sits on the page
    // (over the paint, under the lines) and shows the stroke as it's drawn,
    // so the paint under it isn't sent to the screen again at every step.
    this.strokeC.className = 'layer live-layer';
    this.strokeC.style.display = 'none';
    this.stage.append(this.strokeC);
    this.sctx = this.strokeC.getContext('2d');

    this.dispW = W;
    this.dispH = H;
    this.stage.style.width = W + 'px';
    this.stage.style.height = H + 'px';
    this.analysis = null;
    this.baseSkip = null;
    this.clearHint();
    this.setLocked(false);
    this.updateLines();
    this.updateBarrier();
    this.hand = null;
    this.undoStack = [];
    this.redoStack = [];
    this.emitHistory();
    this.fit();
    return true;
  }

  /** Long edge and area of the full page: sizes below scale with these. */
  pageEdge() { return Math.max(this.fullW || this.W, this.fullH || this.H); }
  pageArea() { return (this.fullW || this.W) * (this.fullH || this.H); }

  /** Per-pixel kind of the kept print: 1 = mark (numbers, small details), 2 = solid black. */
  keepKinds() {
    if (this.keepMap) return this.keepMap;
    const m = new Uint8Array(this.W * this.H), k = this.trace.keep;
    for (let i = 0; i < k.length; i += 3) m.fill(k[i + 2], k[i], k[i] + k[i + 1]);
    this.keepMap = m;
    return m;
  }

  /** Draw the redrawn lines on a canvas (for the barrier or for the screen). */
  strokeTrace(ctx, style, segVis = null) {
    const { coords: p, starts, width } = this.trace;
    ctx.save();
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = style;
    ctx.beginPath();
    const hidden = this.hiddenPolys;
    for (let k = 0; k < starts.length - 1; k++) {
      const a = starts[k], b = starts[k + 1];
      if (b - a < 2 || (hidden && hidden.has(k))) continue;
      if (!segVis) {
        ctx.moveTo(p[a * 2], p[a * 2 + 1]);
        for (let j = a + 1; j < b; j++) ctx.lineTo(p[j * 2], p[j * 2 + 1]);
        continue;
      }
      // only the stretches still shown (segment j joins points j and j + 1)
      let on = false;
      for (let j = a; j < b - 1; j++) {
        if (!segVis[j]) { on = false; continue; }
        if (!on) { ctx.moveTo(p[j * 2], p[j * 2 + 1]); on = true; }
        ctx.lineTo(p[j * 2 + 2], p[j * 2 + 3]);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  /** Gray image of the clean page that fills stop at: redrawn lines plus kept print. */
  traceGray() {
    const W = this.W, H = this.H;
    const c = makeCanvas(W, H);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    this.strokeTrace(ctx, '#000');
    const d = ctx.getImageData(0, 0, W, H).data;
    c.width = c.height = 0;
    const g = new Uint8Array(W * H), keep = this.keepKinds(), src = this.cleanGray;
    for (let i = 0; i < g.length; i++) {
      const v = d[i * 4];
      g[i] = keep[i] && src[i] < v ? src[i] : v;
    }
    return g;
  }

  setSettings(next) {
    const prev = this.settings;
    this.settings = { ...next };
    if (!this.W) return;
    if (prev.lineStrength !== next.lineStrength || !!prev.showOriginal !== !!next.showOriginal || prev.showOriginalFree !== next.showOriginalFree || prev.sharpInk !== next.sharpInk
      || prev.fillNumbers !== next.fillNumbers || prev.markerTexture !== next.markerTexture) {
      this.updateLines();
      if (this.locked) this.setSmooth(true);
    }
    if (prev.threshold !== next.threshold || prev.gap !== next.gap) this.updateBarrier();
    if ((prev.showKey !== false) !== (next.showKey !== false)) { this.stage.classList.toggle('no-key', next.showKey === false); if (this.keyH) this.fit(); }
  }

  updateLines() {
    // While the page is being read, the lines are drawn once at the end
    // (each pass draws the whole page; several in a row added seconds).
    if (!this.W) return; // the page was left
    if (this.holdLines) { this.linesPending = true; return; }
    this.drawLines();
    this.drawSolids();
    this.coverDirty = true;
    this.outlineDirty = true;
    this.drawOutline();
    this.requestInk();
  }

  /**
   * Which stretches of the redrawn lines still show: a line disappears once
   * the shapes on both sides of it are colored (the colors meet there), and
   * stays, whole and crisp, next to a shape still to color.
   * Returns a flag per traced point: segment j (point j to j + 1) shows.
   */
  lineVis() {
    // Every outline stays, like a real colored-in page: the line between two
    // shapes shows even when both have the same color, and covers the seam.
    if (this.settings.keepLines !== false) return null;
    if (this.segVis && this.segVer === this.paintVer && this.segTrace === this.trace) return this.segVis;
    const a = this.cctx.getImageData(0, 0, this.W, this.H).data;
    const vis = this.segVisFor((i) => a[i * 4 + 3] >= 128, this.segVis);
    this.segVis = vis;
    this.segVer = this.paintVer;
    this.segTrace = this.trace;
    return vis;
  }

  /**
   * Line visibility for a page where colored(i) tells whether pixel i is
   * colored: a stretch of line hides once every shape that meets it there is
   * (mostly) colored. reuse: an earlier array of the right size, or null.
   */
  segVisFor(colored, reuse = null) {
    const { coords: p, starts, width } = this.trace;
    const W = this.W, H = this.H, N = W * H;
    const vis = reuse && reuse.length === p.length / 2 ? reuse : new Uint8Array(p.length / 2);
    // Which shapes are colored (mostly): paint can reach a little past a
    // line's middle, so the shape on each side is judged as a whole.
    const L = this.part?.label;
    let done = null;
    if (L && L.length === N) {
      let n = this.partMax;
      if (!n || this.partMaxOf !== this.part) {
        n = 0;
        for (let i = 0; i < N; i++) if (L[i] > n) n = L[i];
        this.partMax = n; this.partMaxOf = this.part;
      }
      const area = new Uint32Array(n + 1), paint = new Uint32Array(n + 1);
      for (let i = 0; i < N; i++) { const l = L[i]; area[l]++; if (colored(i)) paint[l]++; }
      done = new Uint8Array(n + 1);
      for (let l = 1; l <= n; l++) done[l] = area[l] && paint[l] * 2 > area[l] ? 1 : 0;
    }
    const off = width / 2 + 1.5;
    const reach = width * 1.5 + 4;
    const at = (x, y) => {
      const xi = Math.round(x), yi = Math.round(y);
      return xi >= 0 && yi >= 0 && xi < W && yi < H ? yi * W + xi : -1;
    };
    const painted = (i) => i >= 0 && colored(i);
    for (let k = 0; k < starts.length - 1; k++) {
      const s0 = starts[k], s1 = starts[k + 1];
      for (let j = s0; j < s1 - 1; j++) {
        const x0 = p[j * 2], y0 = p[j * 2 + 1], x1 = p[j * 2 + 2], y1 = p[j * 2 + 3];
        const len = Math.hypot(x1 - x0, y1 - y0);
        if (len < 1e-6) { vis[j] = 1; continue; }
        const nx = (y0 - y1) / len, ny = (x1 - x0) / len, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
        let hide;
        if (done) {
          // every shape that meets the line here is colored (the paint
          // itself can reach a little past the line, so shapes are judged
          // as a whole, never by the pixels next to the line)
          hide = true;
          let any = false;
          for (let d = -reach; d <= reach && hide; d += 1.5) {
            const i = at(mx + nx * d, my + ny * d);
            if (i < 0) continue;
            const l = L[i];
            if (!l) continue;
            any = true;
            if (!done[l]) hide = false;
          }
          hide = hide && any;
        } else {
          hide = painted(at(mx + nx * off, my + ny * off)) && painted(at(mx - nx * off, my - ny * off));
        }
        vis[j] = hide ? 0 : 1;
      }
    }
    return vis;
  }

  /** The lines over the paint, at page resolution (shown while the view moves). */
  drawOutline() {
    const c = this.outlineCanvas;
    if (!c) return;
    const on = this.coverOn() && !this.showOriginal();
    this.stage.classList.toggle('outlined', on);
    if (!on) { c.width = 1; c.height = 1; this.outlineDirty = false; return; }
    if (c.width !== this.W || c.height !== this.H) { c.width = this.W; c.height = this.H; }
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, this.W, this.H);
    const k = this.photo ? this.settings.lineStrength * 0.3 : this.settings.lineStrength / 2.2;
    const tone = Math.max(0, Math.min(200, Math.round(255 - 235 * k)));
    this.strokeTrace(ctx, `rgb(${tone},${tone},${tone})`, this.lineVis());
    this.outlineDirty = false;
  }

  /** The redrawn lines as a mask (to leave them alone while paint goes on). */
  lineOnlyMask() {
    if (this.lineOnly && this.lineOnlyTrace === this.trace && this.lineOnlyHidden === this.hiddenPolys) return this.lineOnly;
    const c = this.lineOnly || (this.lineOnly = makeCanvas(1, 1));
    c.width = this.W; c.height = this.H;
    this.strokeTrace(c.getContext('2d'), '#000');
    this.lineOnlyTrace = this.trace;
    this.lineOnlyHidden = this.hiddenPolys;
    return c;
  }

  /**
   * Colors cover the print, like markers on a coloring book page: a filled
   * shape hides its numbers and its half of each line around it, so the line
   * between two filled shapes disappears while a shape still to color keeps
   * its outline and its number. Clean pages only.
   */
  /** Show the printed lines? Coloring books keep their own thick lines unless turned off. */
  showOriginal() {
    if (this.made) return false; // drawn by the app: there is no print to show
    return this.free ? this.settings.showOriginalFree !== false : !!this.settings.showOriginal;
  }

  coverOn() {
    return !!(this.trace && !this.asIs && this.W && !this.free && this.settings.fillNumbers !== false);
  }

  /**
   * The marker texture shows only where there's color: a mask made from the
   * paint (a quarter size is plenty for a soft texture). Without it, white
   * paper can pick up a faint grain (some browsers blend the texture against
   * nothing on a moving or zoomed page).
   */
  scheduleGrainMask() {
    if (!this.grainLayer || !this.W) return;
    clearTimeout(this.grainTimer);
    // (once a run of strokes pauses: making it means encoding a picture)
    this.grainTimer = setTimeout(() => (this.busy() ? this.scheduleGrainMask() : this.updateGrainMask()), this.mode === 'brush' ? 900 : 250);
  }

  updateGrainMask() {
    const g = this.grainLayer;
    if (!g || !this.W || !this.stage.classList.contains('grain')) return;
    const f = 4;
    const c = this._grainMask || (this._grainMask = makeCanvas(1, 1));
    // the finished look shows just the picture's frame of the page
    const fr = this.locked && this.frame ? this.frame : { x: 0, y: 0, w: this.W, h: this.H };
    const w = Math.ceil(fr.w / f), h = Math.ceil(fr.h / f);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.colorCanvas, fr.x, fr.y, fr.w, fr.h, 0, 0, w, h);
    const ver = this.paintVer;
    c.toBlob((blob) => {
      if (!blob || ver !== this.paintVer) return;
      const url = URL.createObjectURL(blob);
      const old = this._grainUrl;
      this._grainUrl = url;
      for (const k of ['maskImage', 'webkitMaskImage']) g.style[k] = `url(${url})`;
      for (const k of ['maskSize', 'webkitMaskSize']) g.style[k] = '100% 100%';
      for (const k of ['maskRepeat', 'webkitMaskRepeat']) g.style[k] = 'no-repeat';
      if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
    }, 'image/png');
  }

  /** Hold line drawing (on = true) or draw now whatever was held back. */
  batchLines(on) {
    this.holdLines = on;
    if (!on && this.linesPending) { this.linesPending = false; this.updateLines(); }
  }

  /** Solid black print (eyes, dark areas): stays on top of the paint. */
  drawSolids() {
    const on = this.coverOn();
    this.stage.classList.toggle('cover', on);
    const tex = this.settings.markerTexture !== false && !this.asIs && !!this.W;
    this.stage.classList.toggle('grain', tex);
    if (tex && this.grainLayer) {
      const t = markerTile();
      const size = Math.max(160, Math.round(this.pageEdge() / 6));
      this.grainLayer.style.backgroundImage = `url(${t.url})`;
      this.grainLayer.style.backgroundSize = `${size}px ${size}px`;
      this.scheduleGrainMask();
    }
    const c = this.solidsCanvas;
    if (!c) return;
    if (!on) { this.solidsSig = null; c.width = 1; c.height = 1; return; }
    const k = this.settings.lineStrength / 2.2;
    const keep = this.keepKinds();
    const sig = `${this.W}x${this.H}|${k}|${keep.length}`;
    if (sig === this.solidsSig && this.solidsKeep === keep) return;
    this.solidsSig = sig;
    this.solidsKeep = keep;
    c.width = this.W;
    c.height = this.H;
    const ctx = c.getContext('2d');
    const W = this.W, H = this.H;
    const img = ctx.createImageData(W, H), d = img.data;
    // A clean solid with a smooth edge (the scan's ragged, speckled edge
    // is not kept), drawn as strong as the lines.
    const m = this.solidMask();
    if (!m.some((v) => v)) return; // no solid print on this page
    const top = Math.round(255 * Math.min(1, k));
    // 3x3 average (an even, anti-aliased edge), as two quick passes; the
    // edges of the page count their missing neighbours as the edge pixel
    const hsum = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const r = y * W;
      for (let x = 0; x < W; x++) {
        const i = r + x;
        hsum[i] = m[x > 0 ? i - 1 : i] + m[i] + m[x < W - 1 ? i + 1 : i];
      }
    }
    for (let y = 0; y < H; y++) {
      const up = y > 0 ? -W : 0, dn = y < H - 1 ? W : 0, r = y * W;
      for (let x = 0; x < W; x++) {
        const i = r + x;
        const n = hsum[i + up] + hsum[i] + hsum[i + dn];
        if (n) d[i * 4 + 3] = Math.round((top * n) / 9);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  /**
   * Solid black print as a clean mask (1 = solid): the print's solid parts,
   * with their specks and nicks closed, plus the thin slivers of paper
   * squeezed between a solid and a drawn line. In the scan those slivers are
   * ragged white bits along a thick black band, which no color can reach;
   * on a clean page the band is simply black there.
   */
  solidMask() {
    const W = this.W, H = this.H, N = W * H, keep = this.keepKinds(), src = this.cleanGray;
    const m = new Uint8Array(N);
    let any = 0;
    for (let i = 0; i < N; i++) if (keep[i] === 2 && src[i] < 168) { m[i] = 1; any++; }
    if (!any || !this.trace) return m;
    const w = this.trace.width || 3;
    // close the specks and nicks in the print (a pixel or two)
    {
      const r = Math.max(1, Math.round(w * 0.4)), t = new Uint8Array(m);
      dilate(t, W, H, r);
      const back = new Uint8Array(N);
      for (let i = 0; i < N; i++) back[i] = t[i] ? 0 : 1;
      dilate(back, W, H, r);
      for (let i = 0; i < N; i++) if (!back[i]) m[i] = 1;
    }
    // paper: neither drawn line nor solid print
    const core = this.lineCore();
    const paper = new Uint8Array(N);
    for (let i = 0; i < N; i++) paper[i] = (core && core[i]) || keep[i] === 2 || m[i] ? 0 : 1;
    // the paper that's too thin to color: gone after an opening as wide as a line
    const r = Math.max(1, Math.ceil(w * 0.65));
    const op = new Uint8Array(N);
    for (let i = 0; i < N; i++) op[i] = paper[i] ? 0 : 1;
    dilate(op, W, H, r);
    for (let i = 0; i < N; i++) op[i] = op[i] ? 0 : 1;
    dilate(op, W, H, r);
    const near = new Uint8Array(m);
    dilate(near, W, H, Math.ceil(w * 1.5));
    const thin = new Uint8Array(N);
    for (let i = 0; i < N; i++) if (paper[i] && !op[i] && near[i]) thin[i] = 1;
    // each thin piece that touches a solid joins it (not a long thin shape)
    const maxArea = Math.max(200, Math.round(60 * w * w));
    const seen = new Uint8Array(N), q = new Int32Array(N);
    for (let s = 0; s < N; s++) {
      if (!thin[s] || seen[s]) continue;
      let qh = 0, qt = 0, touch = false;
      q[qt++] = s; seen[s] = 1;
      while (qh < qt) {
        const i = q[qh++], x = i % W;
        const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i >= W ? i - W : -1, i < N - W ? i + W : -1];
        for (const j of nb) {
          if (j < 0) continue;
          if (m[j]) touch = true;
          if (thin[j] && !seen[j]) { seen[j] = 1; q[qt++] = j; }
        }
      }
      if (touch && qt <= maxArea) for (let k = 0; k < qt; k++) m[q[k]] = 1;
    }
    // seal the seam with the line: the solid reaches a pixel into the line, and
    // pinholes boxed in by solid and line go dark too
    {
      const g = new Uint8Array(m);
      dilate(g, W, H, 1);
      for (let i = 0; i < N; i++) {
        if (m[i] || !g[i]) continue;
        if (core && core[i]) { m[i] = 2; continue; }
        const x = i % W;
        let shut = 0;
        for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i >= W ? i - W : -1, i < N - W ? i + W : -1])
          if (j < 0 || m[j] || (core && core[j])) shut++;
        if (shut >= 3) m[i] = 2;
      }
      for (let i = 0; i < N; i++) if (m[i]) m[i] = 1;
    }
    return m;
  }

  /** The paint as a mask for hiding the sharp ink (solid black print excluded). */
  coverMask() {
    if (this.coverC && !this.coverDirty) return this.coverC;
    const c = this.coverC || (this.coverC = makeCanvas(1, 1));
    if (c.width !== this.W || c.height !== this.H) { c.width = this.W; c.height = this.H; }
    const ctx = c.getContext('2d');
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(this.colorCanvas, 0, 0);
    if (this.solidsCanvas && this.solidsCanvas.width === this.W) {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.drawImage(this.solidsCanvas, 0, 0);
    }
    ctx.globalCompositeOperation = 'source-over';
    this.coverDirty = false;
    return c;
  }

  /** This part of the paint (null: all of it) differs from the copy strokes start from. */
  markStale(r) {
    if (!r) this.stale = 'all';
    else if (this.stale !== 'all') {
      const s = this.stale, b = { x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h };
      this.stale = s ? { x0: Math.min(s.x0, b.x0), y0: Math.min(s.y0, b.y0), x1: Math.max(s.x1, b.x1), y1: Math.max(s.y1, b.y1) } : b;
    }
  }

  /** Bring that copy up to date: only what changed, not the whole page for every stroke. */
  syncBackup() {
    const s = this.stale;
    this.stale = null;
    if (!s) return;
    const x = s === 'all' ? 0 : s.x0, y = s === 'all' ? 0 : s.y0, w = s === 'all' ? this.W : s.x1 - x, h = s === 'all' ? this.H : s.y1 - y;
    this.bctx.clearRect(x, y, w, h);
    this.bctx.drawImage(this.colorCanvas, x, y, w, h, x, y, w, h);
  }

  /** The paint changed: the ink over it is redrawn to match. */
  paintChanged(rect = null) {
    this.markStale(rect);
    this.coverDirty = true;
    this.paintVer++;
    if (this.stitch) { this.stitched(rect); return; }
    this.scheduleGrainMask();
    if (!this.coverOn()) return;
    // (with every line kept, the lines don't depend on the paint)
    if (this.settings.keepLines === false) {
      this.outlineDirty = true;
      cancelAnimationFrame(this.outlineRaf);
      this.outlineRaf = requestAnimationFrame(() => { if (this.outlineDirty) this.drawOutline(); });
    }
    this.requestInk(rect);
  }

  /**
   * Take paint off the sharp ink right away (while brushing or while a fill
   * spreads), without redrawing it. src is drawn at page position (dx, dy);
   * clip: optional circle { x, y, r } in page coordinates.
   */
  eraseInk(src, sx, sy, sw, sh, dx, dy, clip = null) {
    const xf = this.inkXf;
    if (!xf || !this.coverOn() || !this.viewport.classList.contains('inked')) return;
    const ctx = this.inkCanvas.getContext('2d');
    ctx.save();
    ctx.setTransform(xf.dpr * xf.s, 0, 0, xf.dpr * xf.s, xf.dpr * xf.x, xf.dpr * xf.y);
    if (clip) { ctx.beginPath(); ctx.arc(clip.x, clip.y, clip.r, 0, Math.PI * 2); ctx.clip(); }
    ctx.globalCompositeOperation = 'destination-out';
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(src, sx, sy, sw, sh, dx, dy, sw, sh);
    ctx.restore();
  }

  drawLines() {
    const out = new ImageData(this.W, this.H);
    // Photo pages were darkened at import (that keeps fills inside the
    // lines), so on screen their lines are drawn softer: dark gray, not black.
    const k = this.photo ? this.settings.lineStrength * 0.3 : this.settings.lineStrength / 2.2;
    if (this.asIs) { this.lctx.putImageData(this.lineData, 0, 0); return; } // exactly as uploaded
    // "Show the original page": the printed lines and numbers (made solid)
    // are what you see, while fills still stop at the clean redrawn lines.
    if (!this.trace || this.showOriginal()) {
      makeLineImage(this.lineData, k, out);
      this.lctx.putImageData(out, 0, 0);
      return;
    }
    // Clean page: white, the kept print (numbers not retyped, small details,
    // solid black areas) as cleaned pixels, then the lines as even strokes,
    // then the retyped numbers.
    const d = out.data, keep = this.keepKinds(), src = this.cleanGray, gone = this.retypeMask;
    const hidden = this.focusHide, hideRegion = this.focusHideRegion;
    d.fill(255);
    // Printed like a published page: ink is solid black with soft edges, so
    // gray or dotted print comes out crisp (the scan's own grays are dropped).
    const lo = 110, hi = 225;
    for (let i = 0; i < keep.length; i++) {
      if (!keep[i] || (gone && gone[i]) || (hidden && hidden[i])) continue;
      const s = src[i] <= lo ? 0 : src[i] >= hi ? 255 : ((src[i] - lo) * 255) / (hi - lo);
      const v = Math.max(0, Math.min(255, Math.round(255 - (255 - s) * k)));
      const o = i * 4;
      d[o] = d[o + 1] = d[o + 2] = v;
    }
    // Numbers left as printed: drawn from the page as printed (the cleaned
    // page darkens faint print, which fills the holes of an 8 or a 6), each
    // at its own ink level so every one comes out at the same stroke weight.
    const raw = this.printGray || src;
    for (const m of this.rawMarks || []) {
      if (hideRegion && hideRegion[m.region]) continue;
      const span = Math.max(1, m.hi - m.lo), W = this.W;
      for (let y = m.y; y < m.y + m.h; y++) for (let x = m.x; x < m.x + m.w; x++) {
        const i = y * W + x;
        if (keep[i] !== 1 || (gone && gone[i]) || (hidden && hidden[i])) continue;
        let r = raw[i];
        if (m.grow) {
          if (x > 0 && raw[i - 1] < r) r = raw[i - 1];
          if (x < W - 1 && raw[i + 1] < r) r = raw[i + 1];
          if (y > 0 && raw[i - W] < r) r = raw[i - W];
          if (y < this.H - 1 && raw[i + W] < r) r = raw[i + W];
        }
        const s = r <= m.lo ? 0 : r >= m.hi ? 255 : ((r - m.lo) * 255) / span;
        const v = Math.max(0, Math.min(255, Math.round(255 - (255 - s) * k)));
        const o = i * 4;
        d[o] = d[o + 1] = d[o + 2] = v;
      }
    }
    this.lctx.putImageData(out, 0, 0);
    const tone = Math.max(0, Math.min(200, Math.round(255 - 235 * k)));
    this.strokeTrace(this.lctx, `rgb(${tone},${tone},${tone})`);
    if (this.sharpMarks) {
      // the unsure numbers, from their sharp print, in the same ink tone
      const v = Math.max(0, Math.min(200, Math.round(255 - 245 * k)));
      const tmp = this._tint || (this._tint = makeCanvas(1, 1));
      const ctx = this.lctx;
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      for (const m of this.sharpMarks) {
        if (hideRegion && hideRegion[m.region]) continue;
        tmp.width = m.canvas.width; tmp.height = m.canvas.height;
        const tc = tmp.getContext('2d');
        tc.drawImage(m.canvas, 0, 0);
        tc.globalCompositeOperation = 'source-in';
        tc.fillStyle = `rgb(${v},${v},${v})`;
        tc.fillRect(0, 0, tmp.width, tmp.height);
        ctx.drawImage(tmp, m.x, m.y, m.w, m.h);
      }
      ctx.restore();
    }
    if (this.retyped) {
      const ctx = this.lctx;
      ctx.save();
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      // As dark and as heavy as the printed numbers, so both read the same.
      const v = Math.max(0, Math.min(200, Math.round(255 - 245 * k)));
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      for (const t of this.retyped) {
        if (hideRegion && hideRegion[t.region]) continue;
        ctx.font = `bold ${t.size}px ${RETYPE_FONT}`;
        ctx.fillText(t.code, t.x, t.y);
      }
      ctx.restore();
    }
  }

  /**
   * Where a typed number of ink size iw x ih, centered at (cx, cy) in shape
   * `region`, sits clear of the drawn lines: the nearest spot (within about
   * half its height) where its box plus a pixel touches no line and stays in
   * its shape, at full size or a little smaller. { cx, cy, scale }.
   */
  fitNumber(cx, cy, iw, ih, region) {
    const core = this.lineCore(), L = this.part?.label, W = this.W, H = this.H;
    const keepIt = { cx, cy, scale: 1 };
    if (!core || !L) return keepIt;
    // (only go by the shape when the number really sits in it)
    if (region) {
      let inIt = 0;
      for (let y = Math.max(0, Math.round(cy - ih / 2)); y <= Math.min(H - 1, Math.round(cy + ih / 2)); y++) {
        for (let x = Math.max(0, Math.round(cx - iw / 2)); x <= Math.min(W - 1, Math.round(cx + iw / 2)); x++) if (L[y * W + x] === region) inIt++;
      }
      if (inIt < iw * ih * 0.25) region = 0;
    }
    const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 1 : core[y * W + x] || (region && L[y * W + x] !== region) ? 1 : 0);
    const R = Math.ceil(ih * 0.6) + 2;
    const hw0 = Math.ceil(iw / 2) + 1, hh0 = Math.ceil(ih / 2) + 1;
    const x0 = Math.floor(cx - hw0 - R), y0 = Math.floor(cy - hh0 - R);
    const ww = 2 * (hw0 + R) + 2, hh = 2 * (hh0 + R) + 2;
    // blocked pixels around it, summed for quick box counts
    const S = new Int32Array((ww + 1) * (hh + 1));
    for (let y = 0; y < hh; y++) {
      let row = 0;
      for (let x = 0; x < ww; x++) {
        row += at(x0 + x, y0 + y);
        S[(y + 1) * (ww + 1) + x + 1] = S[y * (ww + 1) + x + 1] + row;
      }
    }
    const box = (ax, ay, bx, by) => { // inclusive local coords
      ax = Math.max(0, ax); ay = Math.max(0, ay); bx = Math.min(ww - 1, bx); by = Math.min(hh - 1, by);
      if (bx < ax || by < ay) return 1e9;
      return S[(by + 1) * (ww + 1) + bx + 1] - S[ay * (ww + 1) + bx + 1] - S[(by + 1) * (ww + 1) + ax] + S[ay * (ww + 1) + ax];
    };
    const blockedAt = (px, py, hw, hh2) => box(Math.round(px - hw) - x0, Math.round(py - hh2) - y0, Math.round(px + hw) - x0, Math.round(py + hh2) - y0);
    const here = blockedAt(cx, cy, iw / 2 + 1, ih / 2 + 1);
    if (!here) return keepIt;
    let least = null; // too narrow even when smaller: the spot that touches least
    for (const sc of [1, 0.88, 0.76, 0.66]) {
      const hw = (iw * sc) / 2 + 1, h2 = (ih * sc) / 2 + 1;
      let best = null;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const d = dx * dx + dy * dy;
        if (d > R * R || (best && d >= best.d)) continue;
        const n = blockedAt(cx + dx, cy + dy, hw, h2);
        if (!n) best = { d, dx, dy };
        else if (sc === 0.66) {
          const v = n * 4 + Math.sqrt(d); // touch the least, without wandering off
          if (!least || v < least.v) least = { n, v, dx, dy };
        }
      }
      if (best) return { cx: cx + best.dx, cy: cy + best.dy, scale: sc };
    }
    if (least && least.n < here) return { cx: cx + least.dx, cy: cy + least.dy, scale: 0.66 };
    return keepIt;
  }

  /**
   * Retype the printed numbers that were read with confidence, in a clean
   * font at the same size and place. Anything else stays as printed (cleaned),
   * so a number that might be misread never looks confidently wrong.
   * glyphs: [{ x, y, w, h, code }] (box of the mark grown by 1px, as read).
   */
  retype(glyphs, others = []) {
    if (!this.trace) return 0;
    // A new reading of the page: the focus is worked out again after it.
    this.focusHide = null;
    this.focusHideRegion = null;
    this.focusSig = null;
    const W = this.W, H = this.H, keep = this.keepKinds();
    const mask = new Uint8Array(W * H);
    const c = makeCanvas(1, 1).getContext('2d');
    const out = [];
    // Printed numbers on a page share one size, so near-typical ones use the
    // median height and the retyped text comes out even.
    const hs = glyphs.map((g) => g.h).sort((a, b) => a - b);
    const medH = hs.length ? hs[hs.length >> 1] : 0;
    for (const g of glyphs) {
      // the printed mark's pixels
      let any = 0;
      for (let y = Math.max(0, g.y - 1); y < Math.min(H, g.y + g.h + 1); y++) {
        for (let x = Math.max(0, g.x - 1); x < Math.min(W, g.x + g.w + 1); x++) {
          const i = y * W + x;
          if (keep[i] === 1) any++;
        }
      }
      if (!any && !g.synthetic) continue; // (a number typed in from the answer has no print)
      c.font = `bold 100px ${RETYPE_FONT}`;
      const m = c.measureText(g.code);
      const inkH = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
      if (!(inkH > 0)) continue;
      const gh = Math.abs(g.h - medH) <= medH * 0.25 ? medH : g.h;
      const size = (100 * Math.max(4, gh - 2)) / inkH;
      const r = size / 100;
      const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
      const iw = (m.actualBoundingBoxRight + m.actualBoundingBoxLeft) * r, ih = inkH * r;
      const mid = ((m.actualBoundingBoxRight - m.actualBoundingBoxLeft) * r) / 2; // ink center, from the text's x
      // A number printed up against a line (thin strips) is moved off it,
      // and made a little smaller if the strip is too narrow for it.
      const fit = this.fitNumber(cx, cy, iw, ih, g.region);
      const f = fit.scale;
      out.push({
        code: g.code, size: size * f, region: g.region,
        x: fit.cx - mid * f,
        y: fit.cy + ((m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) * r * f) / 2,
      });
      for (let y = Math.max(0, g.y - 1); y < Math.min(H, g.y + g.h + 1); y++) {
        for (let x = Math.max(0, g.x - 1); x < Math.min(W, g.x + g.w + 1); x++) if (keep[y * W + x] === 1) mask[y * W + x] = 1;
      }
    }
    this.retyped = out.length ? out : null;
    this.retypeMask = out.length ? mask : null;
    // The numbers left as printed, each with its own ink range (see
    // updateLines). The edge of a printed stroke is about halfway between its
    // darkest ink and the paper; from there the edge is moved out a little,
    // up to the ink the clean font has at that size, so these read about as
    // heavy as the retyped ones without closing up their holes.
    const src = this.printGray || this.cleanGray;
    this.rawMarks = [];
    const inkCache = new Map();
    const fontInk = (code, size) => {
      const key = code + '|' + Math.round(size);
      if (inkCache.has(key)) return inkCache.get(key);
      const cw = Math.ceil(size * 1.6) + 4;
      const cx = makeCanvas(cw, cw).getContext('2d', { willReadFrequently: true });
      cx.font = `bold ${size}px ${RETYPE_FONT}`;
      cx.textBaseline = 'middle';
      cx.fillText(code, 2, cw / 2);
      const dd = cx.getImageData(0, 0, cw, cw).data;
      let n = 0;
      for (let i = 3; i < dd.length; i += 4) n += dd[i] / 255;
      inkCache.set(key, n);
      return n;
    };
    // Numbers not read for sure but with a sharp print (PDF pages): drawn
    // from that sharp print, scaled down smoothly, so they read like the
    // book's own numbers instead of a smudge of the faint scan.
    this.sharpMarks = [];
    let sharpMask = this.retypeMask;
    for (const g of others) {
      if (!g.hi) continue;
      const { ink, w, h } = g.hi;
      let peak = 0;
      for (let i = 0; i < ink.length; i++) if (ink[i] > peak) peak = ink[i];
      if (peak < 20) continue;
      const cv = makeCanvas(w, h), cx = cv.getContext('2d');
      const img = cx.createImageData(w, h);
      // Smooth the scan's dots into solid strokes (two soft blurs), then
      // cut at a fixed share of the ink with a narrow soft edge: crisp
      // strokes of the printed shape, about as heavy as the typed numbers.
      const r = Math.max(1, Math.round(w / (g.w + 2) * 0.5));
      let a0 = Float32Array.from(ink);
      for (let pass = 0; pass < 2; pass++) {
        const t = new Float32Array(a0.length), b = new Float32Array(a0.length);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          let sm = 0, n = 0;
          for (let dx = -r; dx <= r; dx++) { const xx = x + dx; if (xx >= 0 && xx < w) { sm += a0[y * w + xx]; n++; } }
          t[y * w + x] = sm / n;
        }
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          let sm = 0, n = 0;
          for (let dy = -r; dy <= r; dy++) { const yy = y + dy; if (yy >= 0 && yy < h) { sm += t[yy * w + x]; n++; } }
          b[y * w + x] = sm / n;
        }
        a0 = b;
      }
      let pk = 0;
      for (let i = 0; i < a0.length; i++) if (a0[i] > pk) pk = a0[i];
      for (let i = 0; i < a0.length; i++) {
        const t = a0[i] / (pk || 1);
        const a = t <= 0.13 ? 0 : t >= 0.23 ? 1 : (t - 0.13) / 0.1;
        img.data[i * 4 + 3] = Math.round(a * 255);
      }
      cx.putImageData(img, 0, 0);
      this.sharpMarks.push({ x: g.x - 1, y: g.y - 1, w: g.w + 2, h: g.h + 2, canvas: cv, region: g.region });
      if (!sharpMask) sharpMask = this.retypeMask = new Uint8Array(W * H);
      for (let y = Math.max(0, g.y - 1); y < Math.min(H, g.y + g.h + 1); y++) {
        for (let x = Math.max(0, g.x - 1); x < Math.min(W, g.x + g.w + 1); x++) if (keep[y * W + x] === 1) sharpMask[y * W + x] = 1;
      }
      g.drawn = true;
    }
    if (!this.sharpMarks.length) this.sharpMarks = null;
    for (const g of others) {
      if (g.drawn) continue;
      const x0 = Math.max(0, g.x - 1), y0 = Math.max(0, g.y - 1);
      const x1 = Math.min(W, g.x + g.w + 1), y1 = Math.min(H, g.y + g.h + 1);
      let lo0 = 255, paper = 0;
      const vals = [];
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = y * W + x, v = src[i];
        if (v < lo0) lo0 = v;
        if (v > paper) paper = v;
        if (keep[i] === 1) vals.push(v);
      }
      if (paper - lo0 < 25 || !vals.length) continue;
      c.font = `bold 100px ${RETYPE_FONT}`;
      const m = c.measureText(g.code || '8');
      const inkH = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
      const gh = Math.abs(g.h - medH) <= medH * 0.25 ? medH : g.h;
      const want = inkH > 0 ? fontInk(g.code || '8', (100 * Math.max(4, gh - 2)) / inkH) : 0;
      let f = 0.5, ink = 0;
      for (const ff of [0.5, 0.55, 0.6, 0.65, 0.7]) {
        const t = lo0 + (paper - lo0) * ff;
        let n = 0;
        for (const v of vals) if (v < t) n++;
        if (n > want && ff > 0.5) break;
        f = ff;
        ink = n;
      }
      const t = lo0 + (paper - lo0) * f, band = (paper - lo0) * 0.1;
      // A thin print (sharp, light strokes) is thickened by a pixel instead.
      this.rawMarks.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, region: g.region,
        lo: Math.round(t - band), hi: Math.round(t + band), grow: ink < want * 0.9 });
    }
    if (!this.rawMarks.length) this.rawMarks = null;
    this.updateLines();
    return out.length;
  }

  gap() {
    // Photographed lines are rougher, so fills close one more pixel there.
    return (this.settings.gap ?? 1) + (this.photo ? 1 : 0);
  }

  /**
   * Before the numbers are read, small pockets are folded into their
   * neighbours (they're mostly bits of line junctions and the holes inside
   * printed numbers). Once the numbers are known, mergeFragments sorts those
   * out properly, so small real shapes (like a strip crossing another band)
   * can keep their own identity. This rebuilds the shapes at that finer level.
   */
  refinePartition() {
    this.part = buildPartition(this.barrier, this.W, this.H, this.trace?.tiny ? this.coarseTiny() : Math.round(this.pageArea() * 0.000008), this.lineCore());
  }

  /**
   * The drawn lines as a pixel mask (1 on the line), or null on a page that
   * isn't redrawn. Shapes meet under it, so paint always reaches the line.
   */
  lineCore() {
    if (!this.trace || this.asIs || !this.W) return null;
    if (this.coreMask && this.coreTrace === this.trace && this.coreHidden === this.hiddenPolys && this.coreMask.length === this.W * this.H) return this.coreMask;
    const c = makeCanvas(this.W, this.H);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    this.strokeTrace(ctx, '#000');
    const d = ctx.getImageData(0, 0, this.W, this.H).data;
    c.width = c.height = 0;
    const m = new Uint8Array(this.W * this.H);
    for (let i = 0; i < m.length; i++) if (d[i * 4 + 3] >= 128) m[i] = 1;
    // Solid black print is a wall too: a shape never reaches round a solid
    // piece into the paper on its far side (that left white pockets next to
    // thick black bands once the shape beside them was filled).
    const keep = this.trace.keep ? this.keepKinds() : null;
    if (keep) for (let i = 0; i < m.length; i++) if (keep[i] === 2) m[i] = 1;
    this.coreMask = m; this.coreTrace = this.trace; this.coreHidden = this.hiddenPolys;
    return m;
  }

  coarseTiny() {
    // (a page of little squares, dots or cells says how small its pockets can be)
    if (this.trace?.tiny) return Math.round(this.trace.tiny * (this.W / this.trace.W) ** 2);
    return this.photo ? Math.round(this.pageArea() * 0.000008) : Math.round(this.pageArea() * 0.00003);
  }

  updateBarrier() {
    this.barrier = makeBarrier(this.gray, this.W, this.H, this.settings.threshold, this.gap());
    // Trace the page: every pixel belongs to exactly one shape.
    // Only pockets clearly too small to be a real shape are merged; photo
    // pages have thicker lines (darkened at import), so real small shapes
    // there have less open paper and need a smaller cutoff.
    this.part = buildPartition(this.barrier, this.W, this.H, this.coarseTiny(), this.lineCore());
    this.computeColorable();
  }

  /**
   * Which open pixels belong to shapes you're meant to color: everything
   * except the blank margin around the drawing (the open area touching the
   * page edge). Used for the progress percentage.
   */
  computeColorable() {
    const W = this.W, H = this.H, b = this.barrier;
    const margin = new Uint8Array(W * H);
    const seed = (x, y) => { if (!b[y * W + x] && !margin[y * W + x]) floodFill(b, margin, W, H, x, y, 1); };
    for (let x = 0; x < W; x += 8) { seed(x, 0); seed(x, H - 1); }
    for (let y = 0; y < H; y += 8) { seed(0, y); seed(W - 1, y); }
    let total = 0, open = 0;
    for (let i = 0; i < margin.length; i++) {
      if (!b[i]) open++;
      if (!b[i] && !margin[i]) total++;
      else margin[i] = 1; // 1 = not counted
    }
    this.frame = null;
    if (total < open * 0.3) {
      // The drawing's frame has a gap, so the "margin" swallowed the picture.
      // Fall back to counting every open pixel.
      for (let i = 0; i < margin.length; i++) margin[i] = b[i];
      total = open;
    } else {
      this.frame = this.findFrame(margin);
    }
    this.baseSkip = margin;
    this.skip = margin;
    this.colorableTotal = total;
    if (this.analysis) this.useAnalysis(this.analysis);
  }

  /**
   * The picture's frame: rows and columns that are mostly inside the drawing
   * (skip = 0). Leaves out the margins, page number and color key. Pulled in
   * a few pixels so the printed frame line itself is cropped away.
   */
  findFrame(skip) {
    const W = this.W, H = this.H;
    const rows = new Int32Array(H), cols = new Int32Array(W);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) if (!skip[row + x]) { rows[y]++; cols[x]++; }
    }
    const span = (arr) => {
      let max = 0;
      for (const v of arr) if (v > max) max = v;
      let a = 0, b = arr.length - 1;
      while (a < b && arr[a] < max * 0.25) a++;
      while (b > a && arr[b] < max * 0.25) b--;
      return [a, b];
    };
    const [y0, y1] = span(rows), [x0, x1] = span(cols);
    const inset = this.gap() + 3;
    const f = { x: x0 + inset, y: y0 + inset, w: x1 - x0 + 1 - 2 * inset, h: y1 - y0 + 1 - 2 * inset };
    // Only crop when it clearly found a picture (not most of the page lost).
    return f.w > W * 0.4 && f.h > H * 0.4 ? f : null;
  }

  /**
   * Once the printed numbers are known: shapes without a number are meant to
   * stay white, so they don't count toward progress (a page can reach 100%).
   */
  /**
   * The redrawn lines as a mask for reading numbers printed against them
   * (see lineMask), or null on a page that isn't redrawn.
   */
  numberLines() {
    if (!this.trace) return null;
    return lineMask(this.trace, this.W, this.H, this.pageEdge() / 2800);
  }

  /**
   * Numbers found against a line (see analyzePage): the redraw had turned
   * them into little knots of line. Show them as printed marks again (so
   * they're retyped or shown cleaned like any other number) and drop the
   * knots from the drawing. Returns how many were put back.
   */
  /**
   * Is traced line p a wall between two different shapes (a real line that
   * runs past a number), rather than a number's own strokes? A number's
   * strokes have the same shape on both sides.
   */
  polyIsWall(p) {
    const { coords: c, starts, width } = this.trace;
    const L = this.part?.label, R = this.part?.regions, W = this.W, H = this.H;
    if (!L) return false;
    const d = (width || 3) / 2 + 2.5;
    let diff = 0, tot = 0;
    for (let j = starts[p]; j < starts[p + 1] - 1; j++) {
      const ax = c[2 * j], ay = c[2 * j + 1], bx = c[2 * j + 2], by = c[2 * j + 3];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 0.5) continue;
      const nx = -(by - ay) / len, ny = (bx - ax) / len;
      for (let t = 0.5 / len; t < 1; t += 1.5 / len) {
        const x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
        const x1 = Math.round(x + nx * d), y1 = Math.round(y + ny * d), x2 = Math.round(x - nx * d), y2 = Math.round(y - ny * d);
        if (x1 < 0 || y1 < 0 || x2 < 0 || y2 < 0 || x1 >= W || x2 >= W || y1 >= H || y2 >= H) continue;
        const a = L[y1 * W + x1], b = L[y2 * W + x2];
        if (!R[a] || !R[b]) continue;
        tot++;
        if (a !== b) diff++;
      }
    }
    return tot >= 3 && diff >= tot * 0.6;
  }

  useTouchMarks(an) {
    if (!this.trace) return 0;
    const keep = this.keepKinds();
    const hidden = new Set(this.hiddenPolys || []);
    let n = 0;
    for (const g of an.glyphs) {
      if (!g.touch || !g.px) continue;
      for (const i of g.px) if (!keep[i]) keep[i] = 1;
      for (const k of g.knotPolys || []) if (!this.polyIsWall(k)) hidden.add(k);
      n++;
    }
    this.hiddenPolys = hidden.size ? hidden : null;
    const soft = this.softenNumberSolids(an);
    if (n || soft) { this.solidsSig = null; this.updateLines(); }
    return n;
  }

  /**
   * A bold printed number can come out of the redraw as solid black print,
   * which stays on top of the paint as a black smudge. A small solid patch
   * that sits on a number is the number: it's made print again (covered by
   * the color like any other number). Real solid areas (eyes, dark bands)
   * are bigger than a number, or sit away from the numbers. Returns how many.
   */
  softenNumberSolids(an) {
    const glyphs = an?.glyphs || [];
    if (!glyphs.length) return 0;
    const W = this.W, H = this.H, keep = this.keepKinds();
    const hs = glyphs.map((g) => g.h).sort((a, b) => a - b);
    const numH = hs[hs.length >> 1] || 20;
    const maxSide = numH * 1.6;
    // where the numbers are (a little wider than each box)
    const near = new Uint8Array(W * H);
    const pad = Math.round(numH * 0.25);
    for (const g of glyphs) {
      for (let y = Math.max(0, g.y - pad); y < Math.min(H, g.y + g.h + pad); y++) {
        near.fill(1, y * W + Math.max(0, g.x - pad), y * W + Math.min(W, g.x + g.w + pad));
      }
    }
    const seen = new Uint8Array(W * H), stack = [];
    let n = 0;
    for (let s = 0; s < keep.length; s++) {
      if (keep[s] !== 2 || seen[s]) continue;
      const px = [];
      let x0 = W, y0 = H, x1 = -1, y1 = -1, on = 0;
      seen[s] = 1; stack.push(s);
      while (stack.length) {
        const i = stack.pop(), x = i % W, y = (i / W) | 0;
        px.push(i);
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (near[i]) on++;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const j = yy * W + xx;
          if (keep[j] === 2 && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
      if (x1 - x0 + 1 > maxSide || y1 - y0 + 1 > maxSide || on * 2 < px.length) continue;
      for (const i of px) keep[i] = 1;
      n++;
    }
    return n;
  }

  useAnalysis(an) {
    this.analysis = an;
    if (!this.baseSkip) return;
    const skip = this.baseSkip.slice();
    const blank = new Uint8Array(an.regions.length);
    for (let r = 1; r < an.regions.length; r++) if (an.regions[r] && !an.regions[r].glyphs.length) blank[r] = 1;
    let total = 0;
    for (let i = 0; i < skip.length; i++) {
      if (!skip[i] && blank[an.region[i]]) skip[i] = 1;
      if (!skip[i]) total++;
    }
    if (total > this.colorableTotal * 0.2) { this.skip = skip; this.colorableTotal = total; }
  }

  /**
   * Scans sometimes have a break in a dividing line, which joins two shapes
   * into one. Each shape carries one printed number, so a "shape" holding
   * different numbers (say a 1 and a C) is really two. Split it by closing
   * line gaps harder inside just that shape until each number ends up in
   * its own part. Returns how many shapes were split.
   */
  /**
   * The opposite fix: thin strips get cut into pieces where a printed number
   * sits across them or where closing line gaps pinches a narrow spot. Those
   * pieces have no number of their own, so they'd stay white and a filled
   * strip looks dashed. Two pieces with no printed line between them along a
   * wide front are the same printed shape, so number-less pieces are joined
   * to the numbered shape they open into (only when that is unambiguous).
   * Returns how many pieces were joined.
   */
  mergeFragments(an) {
    // Photo pages: many real shapes have numbers the reader missed, so a
    // number-less shape there is often a real one. Leave them alone.
    if (this.photo) return 0;
    const W = this.W, H = this.H, N = W * H, L = this.part.label, gray = this.printGray;
    const thr = this.settings.threshold ?? 240;
    // Only the ink of printed numbers can join pieces (a number printed
    // across a thin strip cuts it in two). Open paper never does: that's how
    // a shape whose number wasn't read got swallowed by its neighbour.
    const open = new Uint8Array(N);
    for (const R of an.regions) {
      if (!R) continue;
      for (const g of R.glyphs) {
        const x0 = Math.max(0, g.x - 1), y0 = Math.max(0, g.y - 1);
        const x1 = Math.min(W - 1, g.x + g.w), y1 = Math.min(H - 1, g.y + g.h);
        const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
        const comp = new Int32Array(bw * bh), touches = [0], st = [];
        let next = 1;
        for (let yy = 0; yy < bh; yy++) for (let xx = 0; xx < bw; xx++) {
          const k = yy * bw + xx;
          if (comp[k] || gray[(y0 + yy) * W + x0 + xx] >= thr) continue;
          const c = next++; touches.push(0); comp[k] = c; st.push(k);
          while (st.length) {
            const q = st.pop(), qx = q % bw, qy = (q / bw) | 0;
            if (qx === 0 || qy === 0 || qx === bw - 1 || qy === bh - 1) touches[c] = 1; // runs out of the box: a line
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
              const nx = qx + dx, ny = qy + dy;
              if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
              const nk = ny * bw + nx;
              if (!comp[nk] && gray[(y0 + ny) * W + x0 + nx] < thr) { comp[nk] = c; st.push(nk); }
            }
          }
        }
        for (let k = 0; k < comp.length; k++) if (comp[k] && !touches[comp[k]]) open[(y0 + ((k / bw) | 0)) * W + x0 + (k % bw)] = 1;
      }
    }
    // Half-width of open paper (city-block distance to the nearest line).
    const dist = new Uint16Array(N);
    for (let i = 0; i < N; i++) dist[i] = open[i] ? 65535 : 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; if (!dist[i]) continue;
      let d = dist[i];
      if (x > 0 && dist[i - 1] + 1 < d) d = dist[i - 1] + 1;
      if (y > 0 && dist[i - W] + 1 < d) d = dist[i - W] + 1;
      dist[i] = d;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x; if (!dist[i]) continue;
      let d = dist[i];
      if (x < W - 1 && dist[i + 1] + 1 < d) d = dist[i + 1] + 1;
      if (y < H - 1 && dist[i + W] + 1 < d) d = dist[i + W] + 1;
      dist[i] = d;
    }
    const count = an.regions.length;
    const half = new Uint16Array(count);
    for (let i = 0; i < N; i++) { const r = L[i]; if (dist[i] > half[r] && dist[i] < 65535) half[r] = dist[i]; }
    // Open contact between neighbouring shapes.
    const contact = new Map();
    const add = (a, b) => { const k = a < b ? a * 1048576 + b : b * 1048576 + a; contact.set(k, (contact.get(k) || 0) + 1); };
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const i = row + x; if (!open[i]) continue;
        const a = L[i];
        if (x < W - 1 && open[i + 1] && L[i + 1] !== a) add(a, L[i + 1]);
        if (y < H - 1 && open[i + W] && L[i + W] !== a) add(a, L[i + W]);
      }
    }
    const codeOf = new Array(count).fill(null);
    for (let r = 1; r < count; r++) {
      const R = an.regions[r]; if (!R || !R.glyphs.length) continue;
      const c = {}; for (const g of R.glyphs) c[g.tpl] = (c[g.tpl] || 0) + 1;
      codeOf[r] = Object.entries(c).sort((a, b) => b[1] - a[1])[0][0];
    }
    // Link shapes along wide line-free fronts (at least one side number-less).
    const adj = new Map();
    const link = (a, b) => { if (!adj.has(a)) adj.set(a, []); adj.get(a).push(b); };
    for (const [k, n] of contact) {
      const a = Math.floor(k / 1048576), b = k % 1048576;
      if (!a || !b || !an.regions[a] || !an.regions[b]) continue;
      if (codeOf[a] !== null && codeOf[b] !== null) continue;
      const width = 2 * Math.min(half[a], half[b]);
      if (n >= 3 && n >= width * 0.6) { link(a, b); link(b, a); }
    }
    // Pieces linked together with exactly one number among them all join it.
    const target = new Int32Array(count);
    const parent = new Int32Array(count); for (let r = 0; r < count; r++) parent[r] = r;
    const find = (r) => { while (parent[r] !== r) { parent[r] = parent[parent[r]]; r = parent[r]; } return r; };
    for (const [a, list] of adj) for (const b of list) parent[find(a)] = find(b);
    const groups = new Map();
    for (const r of adj.keys()) { const g = find(r); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); }
    for (const members of groups.values()) {
      const codes = new Set(members.map((r) => codeOf[r]).filter((c) => c !== null));
      if (codes.size !== 1) continue;
      const keep = members.filter((r) => codeOf[r] !== null).sort((x, y) => an.regions[y].area - an.regions[x].area)[0];
      for (const r of members) if (codeOf[r] === null) target[r] = keep;
    }
    // Otherwise each number-less piece goes to the numbered shape it is fewest steps
    // from, but only if every shape at that distance has the same number.
    const hop = new Int32Array(count).fill(-1);
    const owners = new Array(count).fill(null);
    let frontier = [];
    for (let r = 1; r < count; r++) if (codeOf[r] !== null && adj.has(r)) { hop[r] = 0; owners[r] = [r]; frontier.push(r); }
    while (frontier.length) {
      const nextF = [];
      for (const a of frontier) {
        for (const b of adj.get(a) || []) {
          if (codeOf[b] !== null) continue;
          if (hop[b] === -1) { hop[b] = hop[a] + 1; owners[b] = []; nextF.push(b); }
          if (hop[b] === hop[a] + 1) for (const o of owners[a]) if (!owners[b].includes(o)) owners[b].push(o);
        }
      }
      frontier = nextF;
    }
    let joined = 0;
    for (let r = 1; r < count; r++) if (target[r]) joined++;
    for (let r = 1; r < count; r++) {
      if (target[r] || codeOf[r] !== null || !owners[r] || !owners[r].length) continue;
      const codes = new Set(owners[r].map((o) => codeOf[o]));
      if (codes.size !== 1) continue;
      let best = owners[r][0];
      for (const o of owners[r]) if (an.regions[o].area > an.regions[best].area) best = o;
      target[r] = best; joined++;
    }
    // Leftover small pockets with no number (line junctions, holes inside
    // printed numbers) go to the neighbour they share the most border with.
    const tiny = this.coarseTiny();
    const border = new Map();
    const addB = (a, b) => { if (!border.has(a)) border.set(a, new Map()); const m = border.get(a); m.set(b, (m.get(b) || 0) + 1); };
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const i = row + x, a = L[i];
        if (x < W - 1 && L[i + 1] !== a) { addB(a, L[i + 1]); addB(L[i + 1], a); }
        if (y < H - 1 && L[i + W] !== a) { addB(a, L[i + W]); addB(L[i + W], a); }
      }
    }
    const small = (r) => codeOf[r] === null && !target[r] && (this.part.regions[r]?.openArea ?? Infinity) <= tiny;
    for (let r = 1; r < count; r++) {
      if (!an.regions[r] || !small(r)) continue;
      let best = 0, bestN = -1, bestNum = false;
      for (const [b, n] of border.get(r) || []) {
        if (!b || !an.regions[b] || small(b)) continue;
        const num = codeOf[b] !== null || !!target[b];
        if ((num && !bestNum) || (num === bestNum && n > bestN)) { best = b; bestN = n; bestNum = num; }
      }
      if (best) { target[r] = target[best] || best; joined++; }
    }
    if (!joined) return 0;
    for (let i = 0; i < N; i++) { const t = target[L[i]]; if (t) L[i] = t; }
    for (let r = 1; r < count; r++) {
      const t = target[r]; if (!t) continue;
      for (const list of [this.part.regions, an.regions]) {
        const A = list[t], B = list[r];
        A.area += B.area; A.x0 = Math.min(A.x0, B.x0); A.y0 = Math.min(A.y0, B.y0);
        A.x1 = Math.max(A.x1, B.x1); A.y1 = Math.max(A.y1, B.y1);
        list[r] = null;
      }
    }
    return joined;
  }

  /**
   * Outlines (usually the 1s) are thin strips, and printed numbers or tight
   * spots cut them into pieces. Find which thin shapes continue into which:
   * neighbouring thin shapes separated only by a short wall (about as long
   * as the strip is wide). A tap on a strip then carries on through those
   * cuts into pieces that have no number of their own or the same number,
   * so an outline comes out as one solid line.
   */
  computeStripLinks(an) {
    this.stripLinks = null;
    const W = this.W, H = this.H, N = W * H, L = this.part.label, gray = this.gray;
    const thr = this.settings.threshold ?? 240;
    const count = this.part.regions.length;
    // half-width of each shape's open paper (city-block distance to a line)
    const dist = new Uint16Array(N);
    for (let i = 0; i < N; i++) dist[i] = gray[i] >= thr ? 65535 : 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; if (!dist[i]) continue;
      let d = dist[i];
      if (x > 0 && dist[i - 1] + 1 < d) d = dist[i - 1] + 1;
      if (y > 0 && dist[i - W] + 1 < d) d = dist[i - W] + 1;
      dist[i] = d;
    }
    const half = new Uint16Array(count);
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x; if (!dist[i]) continue;
      let d = dist[i];
      if (x < W - 1 && dist[i + 1] + 1 < d) d = dist[i + 1] + 1;
      if (y < H - 1 && dist[i + W] + 1 < d) d = dist[i + W] + 1;
      dist[i] = d;
      if (d < 65535 && d > half[L[i]]) half[L[i]] = d;
    }
    const maxHalf = Math.max(4, Math.round(this.pageEdge() * 0.0035));
    const thin = (r) => r && this.part.regions[r] && half[r] > 0 && half[r] <= maxHalf;
    // Where printed numbers sit: a number printed across a strip is a cut
    // to carry on through; a printed line between two shapes is not.
    const numBox = new Uint8Array(N);
    for (const R of an.regions) {
      if (!R) continue;
      for (const g of R.glyphs) {
        for (let y = Math.max(0, g.y - 3); y < Math.min(H, g.y + g.h + 3); y++) numBox.fill(1, y * W + Math.max(0, g.x - 3), y * W + Math.min(W, g.x + g.w + 3));
      }
    }
    const pg = this.printGray || gray;
    // shared border length between thin neighbours, and how much of it is a printed line
    const wall = new Map(), lined = new Map();
    const add = (a, b, i, j) => {
      if (a === b || !thin(a) || !thin(b)) return;
      const k = a < b ? a * 1048576 + b : b * 1048576 + a;
      wall.set(k, (wall.get(k) || 0) + 1);
      if (!numBox[i] && !numBox[j] && Math.min(pg[i], pg[j]) < thr) lined.set(k, (lined.get(k) || 0) + 1);
    };
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const i = row + x;
        if (x < W - 1) add(L[i], L[i + 1], i, i + 1);
        if (y < H - 1) add(L[i], L[i + W], i, i + W);
      }
    }
    const codeOf = new Array(count).fill(null);
    for (let r = 1; r < an.regions.length; r++) {
      const R = an.regions[r]; if (!R || !R.glyphs.length) continue;
      const c = {}; for (const g of R.glyphs) c[g.tpl] = (c[g.tpl] || 0) + 1;
      codeOf[r] = Object.entries(c).sort((a, b) => b[1] - a[1])[0][0];
    }
    const links = new Map();
    for (const [k, n] of wall) {
      const a = Math.floor(k / 1048576), b = k % 1048576;
      const across = 2 * Math.max(half[a], half[b]) + 6; // strip width incl. its lines
      if (n > across * 1.6) continue; // long shared border: side by side, not one strip
      if ((lined.get(k) || 0) > n * 0.5) continue; // a printed line between them: two shapes
      if (codeOf[a] !== null && codeOf[b] !== null && codeOf[a] !== codeOf[b]) continue;
      if (!links.has(a)) links.set(a, []);
      if (!links.has(b)) links.set(b, []);
      links.get(a).push(b); links.get(b).push(a);
    }
    this.stripLinks = { links, codeOf };
    return links.size;
  }

  /**
   * For the finished look only (the kid's paint is untouched): close gaps in
   * colored outlines. A thin strip piece with no number that was left
   * uncolored, sitting between pieces of the same color (or a stub at the
   * end of one), takes that color, so outlines come out unbroken.
   * Returns a canvas to use as the paint layer.
   */
  bridgeOutlines() {
    const S = this.stripLinks || { links: new Map(), codeOf: [] };
    const W = this.W, L = this.part.label;
    const data = this.cctx.getImageData(0, 0, W, this.H).data;
    const colorOf = new Map(); // region -> packed rgb, or -1 = uncolored
    const regionColor = (r) => {
      if (colorOf.has(r)) return colorOf.get(r);
      const R = this.part.regions[r];
      let col = -1;
      if (R) {
        const counts = new Map(); let n = 0;
        const step = Math.max(1, Math.floor(Math.sqrt(R.area / 60)));
        for (let y = R.y0; y <= R.y1; y += step) for (let x = R.x0; x <= R.x1; x += step) {
          const i = y * W + x; if (L[i] !== r) continue;
          n++;
          const o = i * 4; if (data[o + 3] < 128) continue;
          const k = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
          counts.set(k, (counts.get(k) || 0) + 1);
        }
        for (const [k, c] of counts) if (c > n * 0.6) col = k;
      }
      colorOf.set(r, col);
      return col;
    };
    const give = new Map();
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const [r, nbrs] of S.links) {
        if (S.codeOf[r] !== null || give.has(r) || regionColor(r) !== -1) continue;
        const cols = nbrs.map((n) => (give.has(n) ? give.get(n) : regionColor(n))).filter((c) => c !== -1);
        if (!cols.length) continue;
        const first = cols[0];
        if (cols.some((c) => c !== first)) continue;
        if (cols.length >= 2 || nbrs.length === 1) { give.set(r, first); changed = true; }
      }
      if (!changed) break;
    }
    // Thin number-less strips joined (through other such strips) to a
    // colored outline are outline too: printed "1"s the reader missed.
    // Draw them in that outline's color instead of leaving them white.
    const outlineCode = (() => {
      const n = new Map();
      for (const r of S.links.keys()) { const c = S.codeOf[r]; if (c !== null) n.set(c, (n.get(c) || 0) + 1); }
      let best = null, bn = 0; for (const [c, k] of n) if (k > bn) { best = c; bn = k; }
      return best;
    })();
    if (outlineCode !== null) {
      const queue = [];
      for (const r of S.links.keys()) {
        if (S.codeOf[r] !== outlineCode) continue;
        const col = regionColor(r);
        if (col !== -1) queue.push([r, col]);
      }
      const reached = new Set(queue.map(([r]) => r));
      while (queue.length) {
        const [r, col] = queue.shift();
        for (const n of S.links.get(r) || []) {
          if (reached.has(n) || S.codeOf[n] !== null) continue;
          reached.add(n);
          if (regionColor(n) !== -1) continue; // the kid colored it: keep theirs
          if (!give.has(n)) give.set(n, col);
          queue.push([n, col]);
        }
      }
    }
    // Number-less shapes in the background: some pages leave a sliver
    // between the background's swirls without a number, and the book colors
    // it with the background. A number-less shape whose numbered neighbours
    // are all the background, all colored alike, takes that color. Shapes
    // inside the picture (eye whites, patterns on clothes) border other
    // codes, so they stay white as printed.
    const an = this.analysis;
    const bg = an ? this.backgroundCode(an) : null;
    if (bg !== null) {
      const codeAt = (r) => { const R = an.regions[r]; if (!R || !R.glyphs.length) return null; const c = {}; for (const g of R.glyphs) c[g.tpl] = (c[g.tpl] || 0) + 1; return +Object.entries(c).sort((a, b) => b[1] - a[1])[0][0]; };
      const reach = Math.round((this.trace ? this.trace.width : 2) + this.gap() + 4);
      for (let r = 1; r < an.regions.length; r++) {
        const R = an.regions[r];
        if (!R || R.glyphs.length || give.has(r) || this.isMargin(r) || regionColor(r) !== -1) continue;
        const nb = [...neighbours(an, this.barrier, r, reach)].filter((n) => !this.isMargin(n));
        const known = nb.filter((n) => codeAt(n) !== null);
        if (known.length < 2 || known.length * 2 < nb.length || known.some((n) => codeAt(n) !== bg)) continue;
        const col = regionColor(known[0]);
        if (col === -1 || known.some((n) => regionColor(n) !== col)) continue;
        give.set(r, col);
      }
    }
    this.bridged = give; // these get color, so they aren't white shapes any more
    if (!give.size) return this.colorCanvas;
    const c = makeCanvas(W, this.H);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(this.colorCanvas, 0, 0);
    for (const [r, col] of give) {
      const m = shapeMask(this.part, W, r); if (!m) continue;
      const img = ctx.getImageData(m.x, m.y, m.w, m.h), d = img.data;
      for (let i = 0; i < m.mask.length; i++) if (m.mask[i]) { d[i * 4] = col >> 16; d[i * 4 + 1] = (col >> 8) & 255; d[i * 4 + 2] = col & 255; d[i * 4 + 3] = 255; }
      ctx.putImageData(img, m.x, m.y);
    }
    return c;
  }

  /**
   * Thin pieces the strip at shape `id` continues into (see
   * computeStripLinks). Deliberately short: only number-less pieces (the
   * bits a printed number or pinch cut off), at most two steps each way,
   * never through a junction where outlines meet, never into a piece with a
   * number (that one gets its own tap).
   */
  stripRun(id) {
    const S = this.stripLinks;
    if (!S || !S.links.has(id)) return [];
    const deg = (r) => (S.links.get(r) || []).length;
    const out = [], seen = new Set([id]);
    let frontier = [id];
    for (let step = 0; step < 2 && frontier.length; step++) {
      const next = [];
      for (const r of frontier) {
        for (const n of S.links.get(r) || []) {
          if (seen.has(n)) continue;
          seen.add(n);
          if (S.codeOf[n] !== null) continue; // has its own number
          if (deg(n) > 2) continue;           // a junction: stop here
          out.push(n); next.push(n);
        }
      }
      frontier = next;
    }
    return out;
  }

  /**
   * A cut between two shapes where the printed line had a gap (see
   * splitMergedShapes), added to the redrawn lines as a straight stroke
   * across the gap. pts: [x, y, ...] of the cut.
   */
  addSeamLine(pts) {
    if (!this.trace || pts.length < 4) return false;
    const n = pts.length / 2;
    let mx = 0, my = 0;
    for (let k = 0; k < n; k++) { mx += pts[2 * k]; my += pts[2 * k + 1]; }
    mx /= n; my /= n;
    let sxx = 0, syy = 0, sxy = 0;
    for (let k = 0; k < n; k++) { const dx = pts[2 * k] - mx, dy = pts[2 * k + 1] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy), ux = Math.cos(ang), uy = Math.sin(ang);
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k < n; k++) { const t = (pts[2 * k] - mx) * ux + (pts[2 * k + 1] - my) * uy; if (t < lo) lo = t; if (t > hi) hi = t; }
    const w = this.trace.width || 3;
    // a long cut isn't a gap in a line: leave it
    if (hi - lo > Math.max(60, w * 18)) return false;
    lo -= w; hi += w; // reach into the lines on either side
    const ax = mx + ux * lo, ay = my + uy * lo, bx = mx + ux * hi, by = my + uy * hi;
    const t = this.trace;
    const coords = new Float32Array(t.coords.length + 4);
    coords.set(t.coords); coords.set([ax, ay, bx, by], t.coords.length);
    const starts = new Uint32Array(t.starts.length + 1);
    starts.set(t.starts); starts[t.starts.length] = coords.length / 2;
    this.trace = { ...t, coords, starts };
    this.seamsAdded = (this.seamsAdded || 0) + 1;
    return true;
  }

  /**
   * Wherever two shapes meet with no drawn line over the seam (a gap in the
   * printed line that only the gap closing shut, a cut made by
   * splitMergedShapes), draw the gap closed, so color on one side always
   * ends on a drawn line. Returns how many strokes were added.
   */
  sealSeams() {
    if (!this.trace || !this.part) return 0;
    const W = this.W, H = this.H, N = W * H, L = this.part.label, R = this.part.regions;
    const core = this.lineCore();
    if (!core) return 0;
    const seam = new Uint8Array(N);
    let any = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, a = L[i];
      if (!R[a] || core[i]) continue;
      if (x < W - 1 && !core[i + 1] && L[i + 1] !== a && R[L[i + 1]]) { seam[i] = seam[i + 1] = 1; any++; }
      if (y < H - 1 && !core[i + W] && L[i + W] !== a && R[L[i + W]]) { seam[i] = seam[i + W] = 1; any++; }
    }
    if (!any) return 0;
    const seen = new Uint8Array(N), stack = [];
    let added = 0;
    for (let s = 0; s < N; s++) {
      if (!seam[s] || seen[s]) continue;
      const pts = [];
      seen[s] = 1; stack.push(s);
      while (stack.length) {
        const i = stack.pop(), x = i % W, y = (i / W) | 0;
        pts.push(x + 0.5, y + 0.5);
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const j = yy * W + xx;
          if (seam[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
      if (pts.length < 6) continue; // a pixel or two: the line's own edge
      if (this.addSeamLine(pts)) added++;
    }
    return added;
  }

  splitMergedShapes(an) {
    const W = this.W, L = this.part.label, bar = this.barrier;
    let splits = 0;
    const count = an.regions.length;
    for (let r = 1; r < count; r++) {
      const R = an.regions[r];
      if (!R || R.glyphs.length < 2) continue;
      if (new Set(R.glyphs.map((g) => g.tpl)).size < 2) continue;
      const x0 = R.x0, y0 = R.y0, bw = R.x1 - x0 + 1, bh = R.y1 - y0 + 1, n = bw * bh;
      const inR = new Uint8Array(n);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (L[(y0 + y) * W + x0 + x] === r) inR[y * bw + x] = 1;

      for (let extra = 1; extra <= 6; extra++) {
        const local = new Uint8Array(n);
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) local[y * bw + x] = bar[(y0 + y) * W + x0 + x];
        dilate(local, bw, bh, extra);
        const blk = new Uint8Array(n);
        for (let i = 0; i < n; i++) blk[i] = !inR[i] || local[i] ? 1 : 0;
        const comp = new Int32Array(n);
        let next = 1;
        for (let i = 0; i < n; i++) if (!blk[i] && !comp[i]) floodFill(blk, comp, bw, bh, i % bw, (i / bw) | 0, next++);
        // which part each printed number sits in (nearest open pixel to its center)
        const gcomp = R.glyphs.map((g) => {
          const cx = Math.round(g.x + g.w / 2) - x0, cy = Math.round(g.y + g.h / 2) - y0;
          for (let rad = 0; rad <= 14 + extra * 2; rad++) {
            for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
              if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
              const x = cx + dx, y = cy + dy;
              if (x < 0 || y < 0 || x >= bw || y >= bh) continue;
              const c = comp[y * bw + x];
              if (c) return c;
            }
          }
          return 0;
        });
        if (gcomp.some((c) => !c)) continue;
        const codesIn = new Map();
        R.glyphs.forEach((g, k) => { const s = codesIn.get(gcomp[k]) || new Set(); s.add(g.tpl); codesIn.set(gcomp[k], s); });
        if (codesIn.size < 2 || [...codesIn.values()].some((s) => s.size > 1)) continue;

        // Accept: each part with numbers becomes a shape; the rest is shared out.
        const ids = new Map();
        let firstDone = false;
        for (const c of codesIn.keys()) {
          if (!firstDone) { ids.set(c, r); firstDone = true; }
          else {
            const id = this.part.regions.length;
            ids.set(c, id);
            this.part.regions.push({ id, area: 0, x0: W, y0: this.H, x1: -1, y1: -1, seed: 0 });
            an.regions.push({ id, area: 0, x0: W, y0: this.H, x1: -1, y1: -1, seed: 0, glyphs: [] });
          }
        }
        const lab = new Int32Array(n);
        const queue = new Int32Array(n);
        let qh = 0, qt = 0;
        for (let i = 0; i < n; i++) if (inR[i] && comp[i] && ids.has(comp[i])) { lab[i] = ids.get(comp[i]); queue[qt++] = i; }
        while (qh < qt) {
          const i = queue[qh++], l = lab[i], x = i % bw;
          const nb = [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, i >= bw ? i - bw : -1, i < n - bw ? i + bw : -1];
          for (const j of nb) if (j >= 0 && inR[j] && !lab[j]) { lab[j] = l; queue[qt++] = j; }
        }
        // write back and recompute sizes/bounds
        const touched = new Set(ids.values());
        for (const id of touched) {
          for (const list of [this.part.regions, an.regions]) Object.assign(list[id], { area: 0, x0: W, y0: this.H, x1: -1, y1: -1 });
        }
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
          const i = y * bw + x;
          if (!inR[i] || !lab[i]) continue;
          const gi = (y0 + y) * W + x0 + x, id = lab[i];
          L[gi] = id;
          for (const list of [this.part.regions, an.regions]) {
            const Q = list[id];
            if (!Q.area) Q.seed = gi;
            Q.area++;
            if (x0 + x < Q.x0) Q.x0 = x0 + x;
            if (x0 + x > Q.x1) Q.x1 = x0 + x;
            if (y0 + y < Q.y0) Q.y0 = y0 + y;
            if (y0 + y > Q.y1) Q.y1 = y0 + y;
          }
        }
        // The cut runs where the printed line had a gap: draw it as a line,
        // so the paint on one side always ends on a drawn line.
        const seam = [];
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
          const i = y * bw + x;
          if (!lab[i]) continue;
          if ((x < bw - 1 && lab[i + 1] && lab[i + 1] !== lab[i]) || (y < bh - 1 && lab[i + bw] && lab[i + bw] !== lab[i])) seam.push(x0 + x + 0.5, y0 + y + 0.5);
        }
        this.addSeamLine(seam);
        const glyphs = R.glyphs;
        an.regions[r].glyphs = [];
        glyphs.forEach((g, k) => { const id = ids.get(gcomp[k]); g.region = id; an.regions[id].glyphs.push(g); });
        splits++;
        break;
      }
    }
    return splits;
  }

  /** Is region r the blank margin around the picture (touches the page edge, no number)? */
  isMargin(r) {
    const R = this.analysis?.regions[r];
    if (!R || R.glyphs.length) return false;
    return R.x0 <= 1 || R.y0 <= 1 || R.x1 >= this.W - 2 || R.y1 >= this.H - 2;
  }

  /**
   * The background's code: the code most shapes along the picture's edge
   * carry (the shapes next to the margin, or touching the page edge when
   * there's no margin). null unless one code clearly leads.
   */
  backgroundCode(an) {
    if (this.bgCodeFor === an) return this.bgCode;
    const counts = new Map();
    let total = 0;
    const count = (r) => {
      const R = an.regions[r];
      if (!R || !R.glyphs.length) return;
      for (const g of R.glyphs) if (g.tpl != null) { counts.set(g.tpl, (counts.get(g.tpl) || 0) + 1); total++; }
    };
    const edge = [];
    for (let r = 1; r < an.regions.length; r++) {
      const R = an.regions[r];
      if (!R) continue;
      if (this.isMargin(r)) edge.push(...neighbours(an, this.barrier, r, Math.round(this.gap() + 6)));
      else if (R.glyphs.length && (R.x0 <= 1 || R.y0 <= 1 || R.x1 >= this.W - 2 || R.y1 >= this.H - 2)) edge.push(r);
    }
    for (const r of new Set(edge)) count(r);
    let best = null, bn = 0;
    for (const [c, n] of counts) if (n > bn) { best = c; bn = n; }
    this.bgCodeFor = an;
    this.bgCode = total >= 8 && bn >= total * 0.6 ? best : null;
    return this.bgCode;
  }

  /** Per-pixel 1 for shapes meant to stay white (no printed number). */
  whiteMask() {
    const an = this.analysis;
    if (!an) return null;
    const blank = new Uint8Array(an.regions.length);
    for (let r = 1; r < an.regions.length; r++) if (an.regions[r] && !an.regions[r].glyphs.length && !this.bridged?.has(r)) blank[r] = 1;
    const m = new Uint8Array(this.W * this.H);
    for (let i = 0; i < m.length; i++) if (blank[an.region[i]]) m[i] = 1;
    return m;
  }

  /** Replace the paint layer with an image (saved progress). */
  /** Empty the paint: nothing at all, or a drawing page's own paper. */
  barePaper() {
    this.cctx.clearRect(0, 0, this.W, this.H);
    if (this.paper) { this.cctx.fillStyle = `rgb(${this.paper.join()})`; this.cctx.fillRect(0, 0, this.W, this.H); }
  }

  loadPaint(source) {
    this.settle();
    this.mayShrink = true;
    this.barePaper();
    if (this.basePaint) { this.basePaint.width = this.basePaint.height = 0; this.basePaint = null; }
    if (source && !this.crop) this.cctx.drawImage(source, 0, 0, this.W, this.H);
    else if (source) {
      // Saved paint covers the full page; show the picture's part of it, and
      // keep any paint outside the crop so saving never loses it.
      const c = this.crop, FW = this.fullW, FH = this.fullH;
      this.cctx.drawImage(source, -c.x, -c.y, FW, FH);
      const full = makeCanvas(FW, FH);
      const fctx = full.getContext('2d', { willReadFrequently: true });
      fctx.drawImage(source, 0, 0, FW, FH);
      fctx.clearRect(c.x, c.y, c.w, c.h);
      const d = fctx.getImageData(0, 0, FW, FH).data;
      let outside = false;
      for (let i = 3; i < d.length; i += 4) if (d[i]) { outside = true; break; }
      if (outside) this.basePaint = full;
      else full.width = full.height = 0;
    }
    this.hand = null; // loadHand() puts the saved one back
    this.undoStack = [];
    this.redoStack = [];
    this.emitHistory();
    this.paintChanged();
  }

  /** The paint layer's pixels (RGBA). */
  paintData() {
    this.settle();
    return this.cctx.getImageData(0, 0, this.W, this.H).data;
  }

  /** Fraction (0..1) of the colorable area that has paint. */
  progress(d = this.W ? this.paintData() : null) {
    if (!this.W || !this.colorableTotal || this.paper) return 0; // (a drawing is never 'all colored in')
    const skip = this.skip;
    let painted = 0;
    for (let i = 0, p = 3; i < skip.length; i++, p += 4) if (!skip[i] && d[p] > 0) painted++;
    return painted / this.colorableTotal;
  }

  // ---------------------------------------------------------------- smooth finish

  /** Show the finished look: dividers between colored shapes hidden (or go back). */
  setSmooth(on) {
    this.settle();
    if (this.stitch) {
      // a finished cross stitch is the cloth without the pattern on it
      this.smoothCanvas.width = this.smoothCanvas.height = 1;
      this.setFinishInk(null);
      this.setDisplaySize(this.W, this.H);
      this.setLocked(on);
      this.drawCloth();
      return;
    }
    if (on) {
      const paint = this.bridgeOutlines();
      // Sharp: the lines and print go over it as screen-resolution ink, so
      // the picture is crisp at any zoom (the page-size picture with its own
      // lines still shows while the view moves).
      const sharp = !!(this.inkCanvas && this.bareCanvas && this.trace && !this.asIs
        && !this.showOriginal() && (this.made || this.settings.sharpInk !== false));
      // A clean page's finished look is the picture alone: no numbers.
      const c = this.withNumbers('none', () => finishedLook(paint, this.lineCanvas, this.barrier, this.gap() + 10, this.whiteMask(), { bare: sharp }));
      if (paint !== this.colorCanvas) { paint.width = paint.height = 0; }
      this.setFinishInk(c);
      // Solid black print (eyes, dark areas) stays on top of the colors, as on screen.
      if (this.coverOn()) this.drawSolids();
      if (this.coverOn() && this.solidsCanvas && this.solidsCanvas.width === this.W) {
        c.getContext('2d').drawImage(this.solidsCanvas, 0, 0);
      }
      // Frame it: crop to the picture (no color key, page number or margins).
      const f = this.frame || { x: 0, y: 0, w: this.W, h: this.H };
      this.smoothCanvas.width = f.w;
      this.smoothCanvas.height = f.h;
      this.smoothCanvas.getContext('2d').drawImage(c, f.x, f.y, f.w, f.h, 0, 0, f.w, f.h);
      c.width = c.height = 0;
      this.setDisplaySize(f.w, f.h);
    } else {
      this.smoothCanvas.width = 1;
      this.smoothCanvas.height = 1;
      this.setFinishInk(null);
      this.setDisplaySize(this.W, this.H);
    }
    this.setLocked(on);
    this.scheduleGrainMask();
  }

  /**
   * The finished look's sharp ink: c is finishedLook's result (with .bare and
   * .shows when sharp), or null to drop it.
   */
  setFinishInk(c) {
    const b = this.bareCanvas;
    if (!c || !c.bare || !b) {
      this.fin = null;
      if (b) { b.width = 1; b.height = 1; }
      if (c && c.bare) c.bare.width = c.bare.height = 0;
      this.stage.classList.remove('has-bare');
      return;
    }
    const W = this.W, H = this.H, N = W * H, shows = c.shows;
    // Solid black print stays on top of the colors.
    if (this.coverOn()) {
      const keep = this.keepKinds();
      for (let i = 0; i < N; i++) if (keep[i] === 2) shows[i] = 1;
    }
    // Where the print may show (a pixel wider, for the ink's soft edge).
    const pc = makeCanvas(W, H);
    const pctx = pc.getContext('2d');
    const img = pctx.createImageData(W, H), d = img.data;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (shows[i] || (x > 0 && shows[i - 1]) || (x < W - 1 && shows[i + 1]) || (y > 0 && shows[i - W]) || (y < H - 1 && shows[i + W])) d[i * 4 + 3] = 255;
    }
    pctx.putImageData(img, 0, 0);
    // Numbers hidden, as on the page-size picture.
    const an = this.analysis, keep = this.keepKinds(), hide = new Uint8Array(N);
    for (const gl of an?.glyphs || []) {
      for (let y = Math.max(0, gl.y - 1); y < Math.min(H, gl.y + gl.h + 1); y++) {
        for (let x = Math.max(0, gl.x - 1); x < Math.min(W, gl.x + gl.w + 1); x++) if (keep[y * W + x] === 1) hide[y * W + x] = 1;
      }
    }
    if (this.fin?.print) this.fin.print.width = this.fin.print.height = 0;
    this.fin = { segVis: this.settings.keepLines !== false ? null : this.segVisFor((i) => !shows[i]), print: pc, hide };
    const f = this.frame || { x: 0, y: 0, w: W, h: H };
    b.width = f.w;
    b.height = f.h;
    b.getContext('2d').drawImage(c.bare, f.x, f.y, f.w, f.h, 0, 0, f.w, f.h);
    c.bare.width = c.bare.height = 0;
    this.stage.classList.add('has-bare');
  }

  /** Size of what's on screen (the whole page, or the framed picture). */
  setDisplaySize(w, h) {
    const changed = w !== this.dispW || h !== this.dispH;
    this.dispW = w;
    this.dispH = h;
    this.stage.style.width = w + 'px';
    this.stage.style.height = h + 'px';
    if (changed) this.fit();
  }

  setLocked(on) {
    const was = this.locked;
    this.locked = on;
    this.stage.classList.toggle('smooth', on);
    if (!!was !== !!on && this.keyH) this.fit();
    this.requestInk();
  }

  // ---------------------------------------------------------------- sharp ink

  /** Whether the lines are drawn as sharp ink over the page right now. */
  inkActive() {
    if (this.stitch) return !!(this.inkCanvas && this.W);
    return !!(this.inkCanvas && this.trace && this.W && !this.asIs && (!this.locked || this.fin)
      && !this.showOriginal() && (this.made || this.settings.sharpInk !== false));
  }

  /** Redraw the ink soon, for the same view (something on the page changed). */
  requestInk(rect = null) {
    if (!this.inkCanvas) return;
    // rect: only this part of the page changed, so only it is redrawn
    if (!rect) this.inkRect = 'all';
    else if (this.inkRect !== 'all') {
      const q = this.inkRect, b = { x0: rect.x, y0: rect.y, x1: rect.x + rect.w, y1: rect.y + rect.h };
      this.inkRect = q ? { x0: Math.min(q.x0, b.x0), y0: Math.min(q.y0, b.y0), x1: Math.max(q.x1, b.x1), y1: Math.max(q.y1, b.y1) } : b;
    }
    cancelAnimationFrame(this.inkRaf);
    this.inkRaf = requestAnimationFrame(() => this.drawInkNow());
  }

  /**
   * The view is moving: the sharp ink is drawn again for every frame, so the
   * page stays crisp under the fingers. Where that's too slow (a busy page
   * seen whole), the page's own lines show while it moves (they move with
   * it), and the sharp ink is drawn once it has settled.
   */
  viewMoved() {
    if (!this.inkCanvas) return;
    clearTimeout(this.inkTimer);
    const on = this.viewport.classList.contains('inked'), glide = this.stage.classList.contains('glide');
    const active = this.inkActive();
    const ready = this.stitch || this.inkGeo?.trace === this.trace; // (the first drawing of a page takes its time)
    if (ready && active && !glide && this.view.s >= (this.liveFrom?.trace === this.trace ? this.liveFrom.s : 0)) {
      this.live = true;
      if (!this.liveRaf) this.liveRaf = requestAnimationFrame(() => this.drawLiveInk());
      return;
    }
    this.live = false;
    if (on) this.viewport.classList.remove('inked');
    if (!active) return;
    this.inkTimer = setTimeout(() => {
      // still coloring (fingers resting in the middle of a zoom are fine)
      if (this.busy() && !this.gesture) { this.viewMoved(); return; }
      if (this.liveFrom) this.liveFrom.s *= 0.9; // it may have been a passing hiccup
      this.drawInkNow();
    }, glide ? 480 : 140);
  }

  /** One frame of sharp ink in a moving view, keeping an eye on how long it takes. */
  drawLiveInk() {
    this.liveRaf = 0;
    if (!this.live) return; // dropped since: drawn when it settles
    const t = performance.now(), s = this.view.s, trace = this.trace;
    this.drawInkNow();
    requestAnimationFrame(() => {
      this.liveSlow = performance.now() - t > 50 ? (this.liveSlow || 0) + 1 : 0;
      if (this.liveSlow < 3 || trace !== this.trace) return;
      // too much to draw this far out: live again from a bit closer in
      this.liveSlow = 0;
      this.liveFrom = { trace, s: s * 1.3 };
    });
  }

  /** Shapes of the ink, worked out once per page (and when the numbers change). */
  inkShapes() {
    const g = this.inkGeo;
    const tiles = g && g.trace === this.trace && g.hiddenPolys === this.hiddenPolys
      ? g.tiles : lineTiles(this.trace, this.hiddenPolys);
    if (g && g.trace === this.trace && g.retypeMask === this.retypeMask && g.rawMarks === this.rawMarks && g.sharpMarks === this.sharpMarks) {
      g.tiles = tiles; g.hiddenPolys = this.hiddenPolys;
      return g;
    }
    const W = this.W, H = this.H, keep = this.keepKinds(), src = this.cleanGray, gone = this.retypeMask;
    const alpha = new Uint8Array(W * H);
    const lo = 110, hi = 225;
    for (let i = 0; i < keep.length; i++) {
      if (!keep[i] || (gone && gone[i])) continue;
      const v = src[i];
      alpha[i] = v <= lo ? 255 : v >= hi ? 0 : Math.round(255 - ((v - lo) * 255) / (hi - lo));
    }
    // numbers left as printed: from the print, each at its own ink level
    const raw = this.printGray || src;
    const numberAt = new Int32Array(this.rawMarks?.length ? W * H : 0);
    for (const m of this.rawMarks || []) {
      const span = Math.max(1, m.hi - m.lo);
      for (let y = m.y; y < m.y + m.h; y++) for (let x = m.x; x < m.x + m.w; x++) {
        const i = y * W + x;
        if (keep[i] !== 1 || (gone && gone[i])) continue;
        let r = raw[i];
        if (m.grow) {
          if (x > 0 && raw[i - 1] < r) r = raw[i - 1];
          if (x < W - 1 && raw[i + 1] < r) r = raw[i + 1];
          if (y > 0 && raw[i - W] < r) r = raw[i - W];
          if (y < H - 1 && raw[i + W] < r) r = raw[i + W];
        }
        alpha[i] = r <= m.lo ? 255 : r >= m.hi ? 0 : Math.round(255 - ((r - m.lo) * 255) / span);
        numberAt[i] = m.region + 1;
      }
    }
    const marks = markOutlines(alpha, W, H, (i) => (numberAt.length ? numberAt[i] - 1 : -1));
    const sharp = (this.sharpMarks || []).map((m) => {
      const loops = canvasOutlines(m.canvas, m.x, m.y, m.w, m.h);
      return { loops, region: m.region, box: { x0: m.x, y0: m.y, x1: m.x + m.w, y1: m.y + m.h } };
    });
    this.inkGeo = { trace: this.trace, retypeMask: this.retypeMask, rawMarks: this.rawMarks, sharpMarks: this.sharpMarks,
      hiddenPolys: this.hiddenPolys, tiles, marks, sharp };
    return this.inkGeo;
  }

  drawInkNow() {
    const cv = this.inkCanvas;
    if (!cv) return;
    if (!this.inkActive()) { this.viewport.classList.remove('inked'); return; }
    const r = this.viewport.getBoundingClientRect();
    if (!r.width || !r.height) return;
    // Screen resolution, within what a tablet handles comfortably.
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (r.width * r.height * dpr * dpr > 9e6) dpr = Math.sqrt(9e6 / (r.width * r.height));
    const cw = Math.round(r.width * dpr), ch = Math.round(r.height * dpr);
    const { x, y, s } = this.view;
    let part = this.inkRect && this.inkRect !== 'all' && this.settings.keepLines !== false ? this.inkRect : null;
    const area = this.inkRect !== 'all' ? this.inkRect : null;
    this.inkRect = null;
    const xf = this.inkXf;
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; part = null; }
    if (this.locked || !this.coverOn() || !xf || xf.dpr !== dpr || xf.x !== x || xf.y !== y || xf.s !== s || !this.viewport.classList.contains('inked')) part = null;
    const ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (this.stitch) { this.drawStitches(ctx, cw, ch, dpr, area); return; }
    const g = this.inkShapes();
    if (part) {
      const px0 = Math.max(0, Math.floor(dpr * (x + part.x0 * s)) - 2), py0 = Math.max(0, Math.floor(dpr * (y + part.y0 * s)) - 2);
      const px1 = Math.min(cw, Math.ceil(dpr * (x + part.x1 * s)) + 2), py1 = Math.min(ch, Math.ceil(dpr * (y + part.y1 * s)) + 2);
      if (px1 <= px0 || py1 <= py0) return; // off screen
      ctx.save();
      ctx.beginPath();
      ctx.rect(px0, py0, px1 - px0, py1 - py0);
      ctx.clip();
      try {
        ctx.clearRect(px0, py0, px1 - px0, py1 - py0);
        this.drawCoveredInk(ctx, g, dpr, { x0: (px0 / dpr - x) / s, y0: (py0 / dpr - y) / s, x1: (px1 / dpr - x) / s, y1: (py1 / dpr - y) / s });
      } finally { ctx.restore(); }
      return;
    }
    ctx.clearRect(0, 0, cw, ch);
    const k = this.settings.lineStrength / 2.2;
    const tone = (a) => { const v = Math.max(0, Math.min(200, Math.round(255 - a * k))); return `rgb(${v},${v},${v})`; };
    if (this.locked) {
      // Finished look: the framed picture, its lines and print drawn sharp.
      const f = this.frame || { x: 0, y: 0 }, fin = this.fin;
      ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * (x - s * f.x), dpr * (y - s * f.y));
      const vis = { x0: -x / s + f.x, y0: -y / s + f.y, x1: (r.width - x) / s + f.x, y1: (r.height - y) / s + f.y };
      const marks = g.marks.filter((m) => m.region < 0 && !fin.hide[m.pixel]);
      drawInk(ctx, vis, { scale: dpr * s, trace: null, tiles: null, marks, sharp: null, retyped: null, font: RETYPE_FONT, markTone: tone(245), lineTone: tone(235) });
      ctx.globalCompositeOperation = 'destination-in';
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(fin.print, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      drawInk(ctx, vis, { scale: dpr * s, trace: this.trace, tiles: g.tiles, marks: [], sharp: null, retyped: null, font: RETYPE_FONT,
        markTone: tone(245), lineTone: tone(235), segVis: fin.segVis });
      this.inkXf = null;
      this.viewport.classList.add('inked');
      return;
    }
    this.inkXf = { dpr, x, y, s };
    this.drawCoveredInk(ctx, g, dpr, { x0: -x / s, y0: -y / s, x1: (r.width - x) / s, y1: (r.height - y) / s });
    this.viewport.classList.add('inked');
  }

  /** The page's sharp lines and numbers within vis (page coordinates), for coloring. */
  drawCoveredInk(ctx, g, dpr, vis) {
    const { x, y, s } = this.view;
    const k = this.settings.lineStrength / 2.2;
    const tone = (a) => { const v = Math.max(0, Math.min(200, Math.round(255 - a * k))); return `rgb(${v},${v},${v})`; };
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * x, dpr * y);
    const hide = this.focusHide, hideRegion = this.focusHideRegion;
    const marks = hide || hideRegion
      ? g.marks.filter((m) => !(hide && hide[m.pixel]) && !(hideRegion && m.region >= 0 && hideRegion[m.region]))
      : g.marks;
    const sharp = hideRegion ? g.sharp.filter((m) => !hideRegion[m.region]) : g.sharp;
    const retyped = hideRegion ? (this.retyped || []).filter((t) => !hideRegion[t.region]) : this.retyped;
    if (this.coverOn()) {
      // colored shapes cover their numbers; the lines stay
      drawInk(ctx, vis, { scale: dpr * s, trace: null, tiles: null, marks, sharp, retyped, font: RETYPE_FONT, markTone: tone(245), lineTone: tone(235) });
      ctx.globalCompositeOperation = 'destination-out';
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.coverMask(), 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      drawInk(ctx, vis, { scale: dpr * s, trace: this.trace, tiles: g.tiles, marks: [], sharp: null, retyped: null, font: RETYPE_FONT,
        markTone: tone(245), lineTone: tone(235), segVis: this.lineVis() });
    } else {
      drawInk(ctx, vis, { scale: dpr * s, trace: this.trace, tiles: g.tiles, marks, sharp, retyped, font: RETYPE_FONT,
        markTone: tone(245), lineTone: tone(235) });
    }
  }

  // ---------------------------------------------------------------- cross stitch

  /** Show this page as cross stitch (a Stitches, see stitch.js), or as usual (null). */
  setStitches(s) {
    if (this.stitch && this.stitch !== s) this.stitch.forget();
    cancelAnimationFrame(this.sewRaf);
    this.sewRaf = 0;
    this.sewFrom = null;
    this.stitch = s;
    this.viewport.classList.toggle('stitching', !!s);
    if (!s) { const c = this.stage.querySelector('.cloth-layer'); if (c) c.width = c.height = 1; return; }
    s.read(this.cctx);
    this.drawCloth();
    this.requestInk();
  }

  /**
   * The cloth as a page-size picture: what shows while the view moves too
   * fast to draw it sharp. rect: only there (page coordinates).
   */
  drawCloth(rect = null) {
    const s = this.stitch, c = this.stage.querySelector('.cloth-layer');
    if (!s || !c) return;
    const k = Math.min(1, 1600 / Math.max(this.W, this.H)), w = Math.round(this.W * k), h = Math.round(this.H * k);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; rect = null; }
    s.draw(c.getContext('2d'), { k, todo: !this.locked, tint: this.stitchTint, span: rect && s.span({ x0: rect.x, y0: rect.y, x1: rect.x + rect.w, y1: rect.y + rect.h }) });
  }

  /** The paint changed: new color is sewn in, from where it was tapped. */
  stitched(rect) {
    const s = this.stitch, from = this.sewFrom;
    this.sewFrom = null;
    s.read(this.cctx, rect, from);
    this.drawCloth(rect);
    this.requestInk(rect);
    this.keepSewing();
  }

  keepSewing() {
    if (this.sewRaf || !this.stitch?.going.size) return;
    const step = () => {
      this.sewRaf = 0;
      if (!this.stitch) return;
      const r = this.stitch.busyRect(performance.now());
      if (r && this.viewport.classList.contains('inked')) this.requestInk(r);
      if (this.stitch.going.size) this.sewRaf = requestAnimationFrame(step);
    };
    this.sewRaf = requestAnimationFrame(step);
  }

  /** The cloth at the screen's own resolution. area: only there, when the view is still the same. */
  drawStitches(ctx, cw, ch, dpr, area) {
    const { x, y, s } = this.view, k = s * dpr, ox = x * dpr, oy = y * dpr, xf = this.inkXf, st = this.stitch;
    const same = xf && xf.dpr === dpr && xf.x === x && xf.y === y && xf.s === s && this.viewport.classList.contains('inked');
    const seen = st.span({ x0: -ox / k, y0: -oy / k, x1: (cw - ox) / k, y1: (ch - oy) / k });
    let span = seen;
    if (area && same && !st.hint) {
      // (a needle reaches over the squares around it)
      const a = st.span(area, 1);
      span = { c0: Math.max(a.c0, seen.c0), r0: Math.max(a.r0, seen.r0), c1: Math.min(a.c1, seen.c1), r1: Math.min(a.r1, seen.r1) };
      if (span.c1 <= span.c0 || span.r1 <= span.r0) return;
    } else ctx.clearRect(0, 0, cw, ch);
    st.draw(ctx, { ox, oy, k, span, todo: !this.locked, tint: this.stitchTint, now: performance.now() });
    this.inkXf = { dpr, x, y, s };
    this.viewport.classList.add('inked');
  }

  /** Drag over the cloth: every square of the color in use is sewn on the way (or picked out, with the eraser). */
  beginSewing(e, ix, iy) {
    this.settle();
    this.clearHint();
    this.action = { type: 'sew', id: e.pointerId, x: ix, y: iy, cells: new Set(), first: this.stitch.at(ix, iy), rub: this.erasing, rgb: hexToRgb(this.color) };
    this.sewTo(ix, iy);
  }

  sewTo(x, y) {
    const a = this.action, s = this.stitch;
    const n = Math.max(1, Math.ceil(Math.hypot(x - a.x, y - a.y) / (s.size * 0.4)));
    const color = (0xff000000 | (a.rgb[0] << 16) | (a.rgb[1] << 8) | a.rgb[2]) >>> 0;
    let any = false;
    for (let i = 1; i <= n; i++) {
      const c = s.at(a.x + ((x - a.x) * i) / n, a.y + ((y - a.y) * i) / n);
      if (c < 0 || a.cells.has(c) || s.code[c] < 0) continue;
      if (a.rub ? !s.sewn[c] : s.sewn[c] === color || s.code[c] !== s.want) continue;
      a.cells.add(c);
      s.sew(c, a.rub ? null : a.rgb);
      any = true;
    }
    a.x = x; a.y = y;
    if (!any) return;
    this.requestInk();
    this.keepSewing();
  }

  /** The finger is up: what was sewn goes on the page as one step to undo. */
  endSewing(a, cancelled) {
    if (!a.cells.size) {
      // nothing of this color there: a tap picks the color of the square, as in tap mode
      const c = this.stitch.at(a.x, a.y);
      if (!cancelled && !a.rub && c >= 0 && c === a.first) {
        const [x, y] = this.stitch.middle(c);
        this.cb.allowFill?.(this.part.label[Math.round(y) * this.W + Math.round(x)], { x, y });
      }
      return;
    }
    const s = this.stitch;
    const masks = cancelled ? [] : [...a.cells].map((c) => { const [x, y] = s.middle(c); return this.part.label[Math.round(y) * this.W + Math.round(x)]; })
      .filter(Boolean).map((id) => shapeMask(this.part, this.W, id)).filter(Boolean);
    if (masks.length) this.paintShapes(masks, a.rub ? null : a.rgb);
    else { s.read(this.cctx); this.requestInk(); }
  }

  // ---------------------------------------------------------------- view

  /**
   * The printed color key under a cropped page: the rows below the picture's
   * frame, shown as printed (a picture only, not part of the page to color),
   * so the key can be checked while coloring.
   */
  drawKeyStrip(pageData, c, FW, FH) {
    const cv = this.keyCanvas || (this.keyCanvas = this.stage.querySelector('.key-strip'));
    if (!cv) return;
    cv.width = cv.height = 1;
    this.keyH = 0;
    this.stage.classList.remove('has-key');
    if (!c || this.asIs) return;
    const d = pageData.data, x0 = c.x, x1 = c.x + c.w;
    const ink = (y) => {
      let n = 0;
      for (let x = x0; x < x1; x++) {
        const i = (y * FW + x) * 4, lo = Math.min(d[i], d[i + 1], d[i + 2]), hi = Math.max(d[i], d[i + 1], d[i + 2]);
        if (lo < 190 || hi - lo > 60) n++;
      }
      return n;
    };
    let y = c.y + c.h;
    // past the picture's own bottom frame line
    const look = Math.min(FH, y + Math.round(FH * 0.03));
    for (let k = y; k < look; k++) if (ink(k) > c.w * 0.6) y = k + 1;
    while (y < FH && ink(y) > c.w * 0.6) y++;
    let top = -1, bot = -1, gap = 0;
    const maxGap = Math.round(FH * 0.06), maxH = Math.round(FH * 0.25);
    for (let k = y; k < FH; k++) {
      const n = ink(k);
      if (n >= 2 && n < c.w * 0.9) {
        if (top < 0) top = k;
        bot = k; gap = 0;
      } else if (top >= 0 && ++gap > maxGap) break;
      if (top >= 0 && k - top > maxH) break;
    }
    if (top < 0) return;
    const pad = Math.max(4, Math.round(FH * 0.006));
    const a = Math.max(y, top - pad), b = Math.min(FH, bot + 1 + pad);
    if (b - a < 8) return;
    cv.width = c.w; cv.height = b - a;
    const img = new ImageData(c.w, b - a);
    for (let k = a; k < b; k++) img.data.set(d.subarray((k * FW + x0) * 4, (k * FW + x1) * 4), (k - a) * c.w * 4);
    cv.getContext('2d').putImageData(img, 0, 0);
    cv.style.width = c.w + 'px';
    cv.style.height = b - a + 'px';
    this.keyH = b - a;
    this.stage.classList.add('has-key');
  }

  /** Height of the key strip under the page, when it shows. */
  keyShown() {
    return this.keyH && !this.locked && this.settings?.showKey !== false ? this.keyH : 0;
  }

  fit() {
    const r = this.viewport.getBoundingClientRect();
    if (!r.width || !this.W) return;
    const w = this.dispW || this.W, h = (this.dispH || this.H) + this.keyShown();
    // a drawing page keeps clear of the tools on the left
    const left = this.paper ? 166 : 0;
    const s = Math.min((r.width - left) / w, r.height / h) * 0.94;
    this.fitS = s;
    this.view = { s, x: left + (r.width - left - w * s) / 2, y: (r.height - h * s) / 2 };
    this.applyView();
  }

  applyView() {
    const s = this.view.s, vw = this.viewport.clientWidth, vh = this.viewport.clientHeight;
    if (vw && vh && this.W) {
      // part of the page always stays in sight
      const w = (this.dispW || this.W) * s, h = (this.dispH || this.H) * s;
      const mx = Math.min(140, w / 2, vw / 2), my = Math.min(140, h / 2, vh / 2);
      this.view.x = Math.min(vw - mx, Math.max(mx - w, this.view.x));
      this.view.y = Math.min(vh - my, Math.max(my - h, this.view.y));
    }
    const { x, y } = this.view;
    this.stage.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    this.cb.onZoom?.(s / this.fitS);
    this.viewMoved();
  }

  clampScale(s) {
    return Math.min(Math.max(s, this.fitS * 0.5), Math.max(4, this.fitS * 2));
  }

  zoomAt(cx, cy, s) {
    const r = this.viewport.getBoundingClientRect();
    s = this.clampScale(s);
    const lx = cx - r.left, ly = cy - r.top;
    const ix = (lx - this.view.x) / this.view.s;
    const iy = (ly - this.view.y) / this.view.s;
    this.view = { s, x: lx - ix * s, y: ly - iy * s };
    this.applyView();
  }

  zoomBy(f) {
    const r = this.viewport.getBoundingClientRect();
    this.zoomAt(r.left + r.width / 2, r.top + r.height / 2, this.view.s * f);
  }

  toImage(cx, cy) {
    const r = this.vrect || this.viewport.getBoundingClientRect();
    return [(cx - r.left - this.view.x) / this.view.s, (cy - r.top - this.view.y) / this.view.s];
  }

  // ---------------------------------------------------------------- input

  onKey(e) {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); this.redo(); return; }
    if (mod) return;
    if (k === '0') this.fit();
    if (k === '=' || k === '+') this.zoomBy(1.25);
    if (k === '-') this.zoomBy(0.8);
  }

  onWheel(e) {
    e.preventDefault();
    if (!this.W) return;
    const lineMode = e.deltaMode === 1;
    const looksLikeMouseWheel = lineMode || (e.deltaX === 0 && Math.abs(e.deltaY) >= 40 && Number.isInteger(e.deltaY));
    if (e.ctrlKey || e.metaKey || looksLikeMouseWheel) {
      const dy = lineMode ? e.deltaY * 40 : e.deltaY;
      const f = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015));
      this.zoomAt(e.clientX, e.clientY, this.view.s * f);
    } else {
      this.view.x -= e.deltaX;
      this.view.y -= e.deltaY;
      this.applyView();
    }
  }

  onDown(e) {
    if (!this.W) return;
    this.inputAt = performance.now();
    this.dropLost(e);
    // Buttons and banners layered over the canvas handle their own taps.
    if (e.target !== this.viewport && !this.stage.contains(e.target)) return;
    e.preventDefault();
    this.vrect = this.viewport.getBoundingClientRect();
    try { this.viewport.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const p = { x: e.clientX, y: e.clientY, type: e.pointerType };

    if (e.pointerType === 'touch') {
      // Every touch is kept track of. One that may be the hand holding the
      // pencil never draws, fills or drags by itself, but two fingers can
      // always zoom, whatever the pencil just did.
      const now = performance.now();
      Object.assign(p, { x0: p.x, y0: p.y, t: now, hand: this.isPalm(e) });
      const others = [...this.touches.entries()].sort((q, r) => r[1].t - q[1].t);
      this.touches.set(e.pointerId, p);
      if (this.penActive()) return;
      const g = this.gesture?.type === 'pinch' ? this.gesture : null;
      if (g) {
        this.pointers.set(e.pointerId, p);
        // a hand that was resting there isn't one of the two fingers zooming
        const rest = g.ids.findIndex((id) => { const q = this.touches.get(id); return q && now - q.t > TOGETHER_MS && Math.hypot(q.x - q.x0, q.y - q.y0) < TAP_SLOP; });
        if (rest >= 0) {
          this.pointers.delete(g.ids[rest]);
          this.startPinch(g.ids[1 - rest], e.pointerId);
        } else g.fingers = Math.max(g.fingers, [...this.pointers.values()].filter((q) => q.type === 'touch').length);
        return;
      }
      const mate = others.find(([, q]) => !q.hand || now - q.t < TOGETHER_MS);
      if (mate) {
        this.cancelStroke(); // a started stroke or pending tap becomes part of the gesture
        this.action = null;
        this.pointers.set(mate[0], mate[1]);
        this.pointers.set(e.pointerId, p);
        this.startPinch(mate[0], e.pointerId);
        return;
      }
      if (p.hand) return;
    }
    this.pointers.set(e.pointerId, p);
    if (e.pointerType === 'pen') {
      // Apple Pencil: from now on the pencil draws and fingers only move
      // the page, so a hand resting on the screen doesn't color. Whatever a
      // hand had started (a pinch, a pan, a stroke, a tap) gives way to it.
      this.penSeen = true;
      this.penDown = e.pointerId;
      this.penAt = performance.now();
      if ((this.action?.type === 'stroke' || this.action?.type === 'sew') && this.pointers.get(this.action.id)?.type === 'touch') this.cancelStroke();
      if (this.action && this.pointers.get(this.action.id)?.type === 'touch') this.action = null;
      this.gesture = null;
      for (const [id, q] of this.touches) { q.hand = true; this.pointers.delete(id); }
    }
    if (this.gesture || this.action) return;
    if (e.pointerType === 'touch' && this.penRecent() && this.mode === 'brush') {
      this.gesture = { type: 'pan', id: e.pointerId, sx: e.clientX, sy: e.clientY, v: { ...this.view } };
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) {
      this.gesture = { type: 'pan', id: e.pointerId, sx: e.clientX, sy: e.clientY, v: { ...this.view } };
      return;
    }
    const [ix, iy] = this.toImage(e.clientX, e.clientY);
    if (this.mode === 'brush' && !this.locked) { if (this.stitch) this.beginSewing(e, ix, iy); else this.beginStroke(e, ix, iy); return; }
    this.action = { id: e.pointerId, cx: e.clientX, cy: e.clientY, ix, iy, v: { ...this.view }, t0: performance.now(), slop: e.pointerType === 'pen' ? PEN_SLOP : TAP_SLOP, touch: e.pointerType === 'touch' };
    if (this.free && !this.locked) this.holdToPick(e, ix, iy);
  }

  /**
   * A new touch while an old pencil or mouse touch still counts as down: the
   * old one's lifting was never reported (iPad does that now and then).
   * Finish it here, or everything after it would be ignored.
   */
  dropLost(e) {
    if (e.pointerType !== 'touch') {
      for (const [id, q] of [...this.pointers]) {
        if (id !== e.pointerId && q.type !== 'touch') this.onUp({ pointerId: id }, this.action?.type !== 'stroke');
      }
    }
    // nothing may be held by a touch that isn't there
    const a = this.action, g = this.gesture;
    if (a && !this.pointers.has(a.id)) { if (a.type === 'stroke' || a.type === 'sew') this.cancelStroke(); this.action = null; }
    if (g && !(g.type === 'pinch' ? g.ids.every((id) => this.pointers.has(id)) : this.pointers.has(g.id))) this.gesture = null;
  }

  /** Is the pencil in use (seen in the last couple of minutes)? */
  penRecent() { return !!this.penSeen && performance.now() - this.penAt < PEN_IDLE_MS; }

  /** Is the pencil on the page right now? (Its lifting is sometimes never reported.) */
  penActive() {
    if (this.penDown == null) return false;
    if (performance.now() - this.penAt < PEN_LOST_MS) return true;
    this.onUp({ pointerId: this.penDown }, this.action?.type !== 'stroke');
    this.penAt = 0; // long gone: what lands now isn't its hand
    return false;
  }

  /** A touch that may be the hand holding the pencil: it does nothing by itself. */
  isPalm(e) {
    if (this.penActive()) return true;
    if (!this.penRecent()) return false;
    return performance.now() - this.penAt < PALM_AFTER_MS || Math.max(e.width || 0, e.height || 0) > PALM_PX;
  }

  /** Something is touching the page: heavy work waits. */
  busy() {
    // (a touch that says nothing for 2 seconds is resting, or gone)
    return (this.pointers.size > 0 || !!this.action) && performance.now() - (this.inputAt || 0) < 2000;
  }

  onMove(e) {
    if (this.pointers.has(e.pointerId)) this.inputAt = performance.now();
    if (e.pointerId === this.penDown) this.penAt = performance.now();
    const p = this.pointers.get(e.pointerId) || this.touches.get(e.pointerId);
    if (!p && e.pointerType !== 'touch') {
      // hovering: the hand that comes down with the pencil is expected
      if (e.pointerType === 'pen' && this.penSeen) this.penAt = performance.now();
      this.showRing(e);
      return;
    }
    if (!p) return;
    if (this.hold?.id === e.pointerId && Math.hypot(e.clientX - this.hold.x, e.clientY - this.hold.y) > 7) { this.hold = null; clearTimeout(this.holdTimer); }
    p.x = e.clientX;
    p.y = e.clientY;
    const g = this.gesture;
    if (g) {
      if (g.type === 'pinch' && g.ids.includes(e.pointerId)) this.updatePinch();
      else if (g.type === 'pan' && g.id === e.pointerId) {
        this.view = { s: g.v.s, x: g.v.x + (e.clientX - g.sx), y: g.v.y + (e.clientY - g.sy) };
        this.applyView();
      }
      return;
    }
    const a = this.action;
    if (!a || a.id !== e.pointerId) return;
    if (a.type === 'sew') {
      for (const ev of (e.getCoalescedEvents?.() || [e]).concat(e)) this.sewTo(...this.toImage(ev.clientX, ev.clientY));
      return;
    }
    if (a.type === 'stroke') {
      const list = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
      for (const ev of (list.length ? list : [e])) {
        const [ix, iy] = this.toImage(ev.clientX, ev.clientY);
        this.penPoint(ix, iy, ev);
      }
      this.schedule();
      return;
    }
    if (Math.hypot(e.clientX - a.cx, e.clientY - a.cy) > a.slop) {
      // It's a drag, not a tap: move the page from where the finger started.
      this.action = null;
      this.gesture = { type: 'pan', id: e.pointerId, sx: a.cx, sy: a.cy, v: a.v };
      this.onMove(e);
    }
  }

  onUp(e, cancelled) {
    if (this.hold?.id === e.pointerId) { this.hold = null; clearTimeout(this.holdTimer); }
    this.pointers.delete(e.pointerId);
    this.touches.delete(e.pointerId);
    if (e.pointerId === this.penDown) { this.penDown = null; this.penAt = performance.now(); }
    const g = this.gesture;
    if (g) {
      if (g.type === 'pinch' && g.ids.includes(e.pointerId)) {
        this.gesture = null;
        if (!cancelled && !g.moved && !g.wary && performance.now() - g.t0 < GESTURE_TAP_MS) {
          if (g.fingers >= 3) this.redo(); else this.undo();
          this.cb.onGestureTap?.(g.fingers >= 3 ? 'redo' : 'undo');
        }
        // A finger left over from a pinch must not turn into a tap: it moves
        // the page, and zooms again when a second finger comes back.
        const id = g.ids[0] === e.pointerId ? g.ids[1] : g.ids[0], q = this.touches.get(id);
        this.pointers.clear();
        if (g.moved && q) {
          this.pointers.set(id, q);
          q.hand = false;
          this.gesture = { type: 'pan', id, sx: q.x, sy: q.y, v: { ...this.view } };
        }
      } else if (g.type === 'pan' && g.id === e.pointerId) {
        this.gesture = null;
      }
      return;
    }
    const a = this.action;
    if (!a || a.id !== e.pointerId) return;
    if (a.type === 'sew') { this.action = null; this.endSewing(a, cancelled); return; }
    if (a.type === 'stroke') {
      if (cancelled) { this.cancelStroke(); return; }
      this.endStroke();
      this.flush(true);
      this.commitStroke();
      this.wetClear();
      return;
    }
    this.action = null;
    if (cancelled || this.locked) return;
    // with the pencil in use, a touch that rests a while is a hand, not a tap
    if (a.touch && this.penRecent() && performance.now() - a.t0 > 450) return;
    this.doFill(a.ix, a.iy);
  }

  // ---------------------------------------------------------------- brush

  beginStroke(e, ix, iy) {
    this.settle();
    this.clearHint();
    this.syncBackup();
    this.hideRing();
    // Brush size: set in screen points, so zooming in gives a finer brush.
    const size = this.brushScreen ? Math.max(2, this.brushScreen / (this.view.s || 1)) : this.brushSize;
    // Stay inside the lines: the stroke only colors the shape it starts in
    // (a start on a line picks the shape next to it, like a tap does).
    let clip = null;
    // Color by number with the brush as a free layer: no lines to stay in
    const layer = !!this.paper || (!this.free && this.brushLayer);
    const rub = !this.free && this.erasing;
    if (this.brushClip && this.part && !layer && !rub) {
      const [sx, sy] = this.pickTapPoint(ix, iy);
      const xi = Math.round(sx), yi = Math.round(sy);
      const id = xi >= 0 && yi >= 0 && xi < this.W && yi < this.H ? this.part.label[yi * this.W + xi] : 0;
      if (id) clip = this.shapeClip(id, !(this.free && this.medium));
    }
    // Coloring books: markers, watercolor, pencil and eraser lay their color
    // down like the real thing (see media.js) instead of solid paint.
    const media = this.free && this.medium ? this.medium : null;
    this.action = { type: 'stroke', id: e.pointerId, pen: e.pointerType === 'pen', last: { x: ix, y: iy }, bbox: null, size, clip, media, wet: media && media !== 'blend' ? new WetStroke(media) : null, layer: layer || rub, rub, even: !this.free, live: this.free,
      load: media === 'blend' ? { n: 0, c: null } : null, stamps: [], tilt: 0, at: { x: ix, y: iy } };
    if (this.free) this.strokeC.style.display = '';
    this.penPoint(ix, iy, e);
    this.schedule();
    // Coloring books: hold still on a color to pick it up.
    if (this.free ? media !== 'eraser' && media !== 'blend' : !rub) this.holdToPick(e, ix, iy);
  }

  /**
   * The shape a stroke stays inside. Kept for the next stroke, which is
   * mostly in the same shape: a big one takes a while to work out, and the
   * color should show up at once. picture: also as a canvas to cut with.
   */
  shapeClip(id, picture) {
    let c = this.clipKept;
    if (!c || c.part !== this.part || c.id !== id) {
      this.dropClip();
      const m = shapeMask(this.part, this.W, id);
      if (!m) return null;
      c = this.clipKept = { part: this.part, id, m, x: m.x, y: m.y, canvas: null };
    }
    if (picture && !c.canvas) {
      const { m } = c;
      c.canvas = makeCanvas(m.w, m.h);
      const cx = c.canvas.getContext('2d'), img = cx.createImageData(m.w, m.h), px = new Uint32Array(img.data.buffer);
      for (let i = 0; i < m.mask.length; i++) if (m.mask[i]) px[i] = 0xff000000;
      cx.putImageData(img, 0, 0);
    }
    return c;
  }

  dropClip() {
    if (this.clipKept?.canvas) this.clipKept.canvas.width = this.clipKept.canvas.height = 0;
    this.clipKept = null;
  }

  /** A point of the stroke as the pencil gave it: its tilt, press and steadying. */
  penPoint(ix, iy, e) {
    const a = this.action;
    if (a.pen) {
      const t = penTilt(e);
      a.tilt = a.mid ? a.tilt * 0.7 + t * 0.3 : t;
    }
    a.end = { x: ix, y: iy };
    [ix, iy] = this.smoothPoint(a, ix, iy, e);
    const p = a.pen ? e.pressure : e.pressure || 0.5;
    this.strokeTo(ix, iy, a.pen && this.feel !== 1 ? Math.pow(Math.max(0, p), this.feel) : p);
  }

  /**
   * Takes the shake out of the hand. Slow movement is smoothed a lot, quick
   * movement hardly at all (so it doesn't fall behind). On number pages what's
   * still missing up to the pencil is drawn as the line's loose tip; the wide
   * coloring-book brushes have no tip, so they're smoothed a bit less.
   */
  smoothPoint(a, x, y, e) {
    const s = this.view.s || 1, t = e.timeStamp || performance.now(), f = a.f;
    if (!f) { a.f = { x, y, rx: x, ry: y, vx: 0, vy: 0, t }; return [x, y]; }
    let dt = (t - f.t) / 1000;
    if (!(dt > 0.0005)) dt = 1 / 240;
    dt = Math.min(dt, 0.1);
    f.t = t;
    const ease = (hz) => 1 - Math.exp(-2 * Math.PI * hz * dt);
    const kv = ease(4);
    f.vx += ((x - f.rx) / dt - f.vx) * kv;
    f.vy += ((y - f.ry) / dt - f.vy) * kv;
    f.rx = x; f.ry = y;
    const much = this.smoothing * (a.even ? 1 : 0.6);
    if (!(much > 0)) { f.x = x; f.y = y; return [x, y]; }
    const k = ease((2.4 + 0.012 * Math.hypot(f.vx, f.vy) * s) / much);
    f.x += (x - f.x) * k;
    f.y += (y - f.y) * k;
    return [f.x, f.y];
  }

  // ---- the line while it's being drawn (number pages): on a light layer of
  // its own the size of the screen, so the big page isn't sent to the screen
  // again at every step. It goes into the page when the pencil lifts.

  wetOn(a) { return !!a.even && !a.media && !!this.wetCanvas && this.viewport.classList.contains('inked') && !!this.inkXf; }

  wetSize() {
    const c = this.wetCanvas;
    if (!c) return 1;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(this.viewport.clientWidth * dpr), h = Math.round(this.viewport.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return dpr;
  }

  wetClear() {
    const c = this.wetCanvas;
    if (c && this.wetUsed) c.getContext('2d').clearRect(0, 0, c.width, c.height);
    this.wetUsed = false;
  }

  /** Get the slow first things out of the way before the pen touches down. */
  warmPen() {
    clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(() => {
      if (!this.W) return;
      this.strokeC.style.display = this.free && this.mode === 'brush' && !this.locked ? '' : 'none';
      if (this.mode !== 'brush' || this.locked) return;
      if (this.busy()) { this.warmPen(); return; }
      this.syncBackup();
      if (this.free) {
        // (makes the paper and marker textures)
        if (this.medium) layStroke(new Uint8ClampedArray(4), new Float32Array(1), 1, 1, [0, 0, 0], this.medium, 0, 0);
        return;
      }
      this.wetSize();
      if (this.coverOn()) this.lineOnlyMask();
    }, 250);
  }

  wetFlush(a, done) {
    const join = (p, q) => (!p ? q : !q ? p : { x0: Math.min(p.x0, q.x0), y0: Math.min(p.y0, q.y0), x1: Math.max(p.x1, q.x1), y1: Math.max(p.y1, q.y1) });
    a.inkDirty = join(a.inkDirty, this.dirty);
    // the numbers under the line go a few times a second, and all at the end
    const now = performance.now();
    if (!a.rub && a.inkDirty && this.coverOn() && (done || now - (a.inkAt || 0) > 90)) {
      const r = this.clampRect(a.inkDirty);
      a.inkDirty = null;
      a.inkAt = now;
      if (r) this.eraseUnder(a, r);
    }
    if (done) { this.dirty = null; return; } // it goes into the page now
    // the tip: from the smoothed line on to where the pencil is, and a hair
    // further, as the screen shows it a moment late
    const f = a.f, s = this.view.s || 1, w = a.w || a.size;
    let tip = null;
    if (f && a.mid && a.last) {
      const v = Math.hypot(f.vx, f.vy) * s, ahead = v > 120 ? Math.min(0.012, 14 / v) : 0;
      tip = { x: f.rx + f.vx * ahead, y: f.ry + f.vy * ahead };
      const m = w / 2 + 2;
      tip.box = { x0: Math.min(a.mid.x, a.last.x, tip.x) - m, y0: Math.min(a.mid.y, a.last.y, tip.y) - m, x1: Math.max(a.mid.x, a.last.x, tip.x) + m, y1: Math.max(a.mid.y, a.last.y, tip.y) + m };
    }
    const r = this.clampRect(join(join(this.dirty, a.tipBox), tip?.box));
    a.tipBox = tip?.box || null;
    this.dirty = null;
    if (!r) return;
    const t = this.scratch(r), tc = t.getContext('2d');
    tc.globalCompositeOperation = 'copy';
    tc.drawImage(this.strokeC, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    tc.globalCompositeOperation = 'source-over';
    if (tip) {
      tc.strokeStyle = this.color;
      tc.lineWidth = w;
      tc.lineCap = tc.lineJoin = 'round';
      tc.beginPath();
      tc.moveTo(a.mid.x - r.x, a.mid.y - r.y);
      tc.quadraticCurveTo(a.last.x - r.x, a.last.y - r.y, tip.x - r.x, tip.y - r.y);
      tc.stroke();
    }
    if (a.clip) {
      tc.globalCompositeOperation = 'destination-in';
      tc.drawImage(a.clip.canvas, a.clip.x - r.x, a.clip.y - r.y);
    }
    if (a.rub) {
      // rubbing out shows the white paper
      tc.globalCompositeOperation = 'source-in';
      tc.fillStyle = '#fff';
      tc.fillRect(0, 0, r.w, r.h);
    }
    tc.globalCompositeOperation = 'source-over';
    // onto the screen, in whole screen dots so no seams show
    const dpr = this.wetSize(), c = this.wetCanvas.getContext('2d'), k = dpr * s, ox = dpr * this.view.x, oy = dpr * this.view.y;
    const x0 = Math.ceil(ox + r.x * k), y0 = Math.ceil(oy + r.y * k), x1 = Math.floor(ox + (r.x + r.w) * k), y1 = Math.floor(oy + (r.y + r.h) * k);
    if (x1 <= x0 || y1 <= y0) return;
    c.save();
    c.beginPath();
    c.rect(x0, y0, x1 - x0, y1 - y0);
    c.clip();
    c.clearRect(x0, y0, x1 - x0, y1 - y0);
    c.drawImage(t, 0, 0, r.w, r.h, ox + r.x * k, oy + r.y * k, r.w * k, r.h * k);
    c.restore();
    this.wetUsed = true;
  }

  /** A spare canvas at least as big as r. */
  scratch(r) {
    const t = this._clipTmp || (this._clipTmp = makeCanvas(1, 1));
    if (t.width < r.w || t.height < r.h) { t.width = Math.max(t.width, r.w); t.height = Math.max(t.height, r.h); }
    return t;
  }

  /** Take the numbers under the stroke off the sharp ink (lines stay). */
  eraseUnder(a, r) {
    const t = this.scratch(r), tc = t.getContext('2d');
    tc.globalCompositeOperation = 'copy';
    tc.drawImage(this.strokeC, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    if (a.clip) {
      tc.globalCompositeOperation = 'destination-in';
      tc.drawImage(a.clip.canvas, a.clip.x - r.x, a.clip.y - r.y);
    }
    tc.globalCompositeOperation = 'destination-out';
    if (this.solidsCanvas && this.solidsCanvas.width === this.W) tc.drawImage(this.solidsCanvas, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    tc.drawImage(this.lineOnlyMask(), r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    tc.globalCompositeOperation = 'source-over';
    this.eraseInk(t, 0, 0, r.w, r.h, r.x, r.y);
  }

  /** Held still on some color (no matter the tool): that color is picked up. */
  holdToPick(e, ix, iy) {
    clearTimeout(this.holdTimer);
    const x = e.clientX, y = e.clientY, id = e.pointerId;
    this.hold = { x, y, id };
    this.holdTimer = setTimeout(() => {
      if (this.hold?.id !== id || !this.action || this.action.id !== id) return;
      this.hold = null;
      const px = Math.round(ix), py = Math.round(iy);
      if (px < 0 || py < 0 || px >= this.W || py >= this.H) return;
      if (!this.free) {
        // color by number: the pen held on a shape takes that number's color
        const [tx, ty] = this.pickTapPoint(ix, iy), qx = Math.round(tx), qy = Math.round(ty);
        const spot = qx >= 0 && qy >= 0 && qx < this.W && qy < this.H ? this.part?.label[qy * this.W + qx] : 0;
        if (spot && this.cb.onHoldSpot?.(spot)) { this.cancelStroke(); this.action = null; }
        return;
      }
      // the color from before this stroke's own dot
      const stroke = this.action.type === 'stroke';
      if (!stroke) this.settle();
      const d = (stroke ? this.bctx : this.cctx).getImageData(px, py, 1, 1).data, al = d[3] / 255;
      if (this.paper && this.paper.every((v, k) => Math.abs(v - d[k]) < 6)) return; // bare paper: just a slow dot
      if (al < 0.3) return;
      if (stroke) this.cancelStroke();
      this.action = null;
      const hex = '#' + [0, 1, 2].map((k) => Math.round(255 + (d[k] - 255) * al).toString(16).padStart(2, '0')).join('');
      this.cb.onPick?.(hex);
    }, HOLD_MS);
  }

  /** Where the brush would land and how big it is, under a hovering pencil or mouse. */
  showRing(e) {
    if (this.mode !== 'brush' || this.locked || !this.W || this.stitch) { this.hideRing(); return; }
    let el = this.ring;
    if (!el) {
      el = this.ring = document.createElement('div');
      el.className = 'brush-ring';
      this.viewport.append(el);
    }
    const r = this.viewport.getBoundingClientRect();
    const d = Math.max(4, this.brushScreen || this.brushSize * this.view.s);
    el.style.width = el.style.height = `${d}px`;
    el.style.transform = `translate(${e.clientX - r.left - d / 2}px, ${e.clientY - r.top - d / 2}px)`;
    el.style.display = 'block';
  }

  hideRing() { if (this.ring) this.ring.style.display = 'none'; }

  /**
   * Carry the stroke on to (x1, y1). Drawn as a curve through the middles
   * of the points, so a quick stroke comes out round, not in straight bits;
   * the last half step is drawn by endStroke().
   */
  strokeTo(x1, y1, pressure) {
    const a = this.action;
    const p0 = a.last, first = !a.mid;
    if (!first && Math.hypot(x1 - p0.x, y1 - p0.y) < 0.35) return; // hasn't really moved
    // pressure eased a little, so the width doesn't jump
    const pr = Math.min(1, Math.max(0, pressure));
    const ez = a.even ? 0.15 : 0.45; // (the number pen's width changes slowly)
    a.pr = first ? pr : a.pr * (1 - ez) + pr * ez;
    const from = a.mid || { x: x1, y: y1 };
    const to = first ? from : { x: (p0.x + x1) / 2, y: (p0.y + y1) / 2 };
    this.strokeSeg(from, p0, to);
    a.last = { x: x1, y: y1 };
    a.mid = to;
  }

  /** Finish the curve at the last point touched. */
  endStroke() {
    const a = this.action;
    if (a?.mid && a.end) this.strokeTo(a.end.x, a.end.y, a.pr); // up to where the pencil lifted
    if (a?.mid && a.last) this.strokeSeg(a.mid, a.mid, a.last);
  }

  /** Lay the stroke down along the curve from p0 to p2 (c: its control point). */
  strokeSeg(p0, c, p2) {
    const a = this.action;
    // a pencil laid on its side shades wide and soft, like a real one
    const side = a.media === 'pencil' ? a.tilt : 0;
    // The pen on number pages: an ordinary press draws as wide as its ring
    // shows, only a light touch thins it. The eraser is always full width.
    const press = !a.pen || a.rub ? 1 : a.even ? 0.45 + 0.55 * Math.min(1, a.pr / 0.35) : 0.35 + 0.65 * a.pr;
    const w = Math.max(2, (a.size || this.brushSize) * press * (1 + 2.4 * side));
    a.w = w;
    const ctx = this.sctx;
    if (a.media === 'blend') {
      // stamps close together, laid down by flush()
      const len = Math.hypot(c.x - p0.x, c.y - p0.y) + Math.hypot(p2.x - c.x, p2.y - c.y);
      const n = Math.max(1, Math.ceil(len / Math.max(1.5, w * 0.08)));
      for (let k = a.stamps.length || a.load.c ? 1 : 0; k <= n; k++) {
        const t = k / n, u = 1 - t;
        a.stamps.push({ x: u * u * p0.x + 2 * u * t * c.x + t * t * p2.x, y: u * u * p0.y + 2 * u * t * c.y + t * t * p2.y, r: (a.size || this.brushSize) / 2, k: this.strength * (a.pen ? 0.55 + 0.45 * a.pr : 0.9) });
      }
    } else if (a.media) {
      // the stroke's paint is kept in a.wet: going back over a spot adds a layer
      const level = strokeLevel(a.media, a.pr, a.pen) * (1 - 0.5 * side);
      const len = Math.hypot(c.x - p0.x, c.y - p0.y) + Math.hypot(p2.x - c.x, p2.y - c.y);
      const n = Math.max(1, Math.min(8, Math.round(len / Math.max(3, w * 0.4))));
      let px = p0.x, py = p0.y;
      for (let k = 1; k <= n; k++) {
        const t = k / n, u = 1 - t;
        const x = u * u * p0.x + 2 * u * t * c.x + t * t * p2.x, y = u * u * p0.y + 2 * u * t * c.y + t * t * p2.y;
        a.wet.seg(px, py, x, y, w, level, this.W, this.H);
        px = x; py = y;
      }
    } else {
      ctx.fillStyle = ctx.strokeStyle = this.color;
      ctx.beginPath();
      if (p0.x === p2.x && p0.y === p2.y) {
        ctx.arc(p0.x, p0.y, w / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = w;
        ctx.moveTo(p0.x, p0.y);
        ctx.quadraticCurveTo(c.x, c.y, p2.x, p2.y);
        ctx.stroke();
      }
    }
    const r = Math.max(w, a.media === 'blend' ? a.size || this.brushSize : 0) / 2 + 2 + (a.media ? (a.size || this.brushSize) * (MEDIA[a.media]?.bleed || 0) * 1.6 : 0);
    const rect = { x0: Math.min(p0.x, c.x, p2.x) - r, y0: Math.min(p0.y, c.y, p2.y) - r, x1: Math.max(p0.x, c.x, p2.x) + r, y1: Math.max(p0.y, c.y, p2.y) + r };
    const join = (b) => (b ? { x0: Math.min(b.x0, rect.x0), y0: Math.min(b.y0, rect.y0), x1: Math.max(b.x1, rect.x1), y1: Math.max(b.y1, rect.y1) } : { ...rect });
    this.dirty = join(this.dirty);
    a.bbox = join(a.bbox);
  }

  clampRect(r) {
    if (!r) return null;
    const x0 = Math.max(0, Math.floor(r.x0)), y0 = Math.max(0, Math.floor(r.y0));
    const x1 = Math.min(this.W, Math.ceil(r.x1)), y1 = Math.min(this.H, Math.ceil(r.y1));
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  schedule() {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.flush());
  }

  /** Redraw the changed area: paint = paint before the stroke + stroke. */
  flush(done = false) {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    const a = this.action;
    if (a?.type === 'stroke' && this.wetOn(a)) { this.wetFlush(a, done); return; }
    const r = this.clampRect(this.dirty);
    this.dirty = null;
    if (!a || a.type !== 'stroke' || !r) return;
    if (a.media === 'blend') { this.blendPut(a, r); return; }
    if (a.media) { this.mediaPut(a, r, false); return; }
    if (a.live) {
      // it's on the page already: only cut it to the starting shape
      if (!a.clip) return;
      const s = this.sctx;
      s.save();
      s.beginPath();
      s.rect(r.x, r.y, r.w, r.h);
      s.clip();
      s.globalCompositeOperation = 'destination-in';
      s.drawImage(a.clip.canvas, a.clip.x, a.clip.y);
      s.restore();
      return;
    }
    const c = this.cctx;
    c.clearRect(r.x, r.y, r.w, r.h);
    c.drawImage(this.backup, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    if (a.rub) {
      c.globalCompositeOperation = 'destination-out';
      c.drawImage(this.strokeC, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
      c.globalCompositeOperation = 'source-over';
      return; // the print under it comes back when the stroke ends
    }
    const inkCover = this.coverOn() && this.viewport.classList.contains('inked');
    if (!a.clip && !inkCover) { c.drawImage(this.strokeC, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h); return; }
    // only the part of the stroke inside the starting shape shows
    const t = this._clipTmp || (this._clipTmp = makeCanvas(1, 1));
    if (t.width < r.w || t.height < r.h) { t.width = Math.max(t.width, r.w); t.height = Math.max(t.height, r.h); }
    const tc = t.getContext('2d');
    tc.globalCompositeOperation = 'copy';
    tc.drawImage(this.strokeC, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    if (a.clip) {
      tc.globalCompositeOperation = 'destination-in';
      tc.drawImage(a.clip.canvas, a.clip.x - r.x, a.clip.y - r.y);
    }
    tc.globalCompositeOperation = 'source-over';
    c.drawImage(t, 0, 0, r.w, r.h, r.x, r.y, r.w, r.h);
    if (inkCover) {
      // the marker covers the print under it as it goes
      tc.globalCompositeOperation = 'destination-out';
      if (this.solidsCanvas && this.solidsCanvas.width === this.W) tc.drawImage(this.solidsCanvas, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
      tc.drawImage(this.lineOnlyMask(), r.x, r.y, r.w, r.h, 0, 0, r.w, r.h); // lines settle when the stroke ends
      tc.globalCompositeOperation = 'source-over';
      this.eraseInk(t, 0, 0, r.w, r.h, r.x, r.y);
    }
  }

  /**
   * When the finger lifts, snap the stroke to the printed lines:
   *  - a shape that's now mostly this color (half or more) is filled
   *    completely and cleanly;
   *  - small bits that strayed over a line into a neighbouring shape are
   *    removed;
   *  - a big shape you're partway through keeps exactly what you brushed.
   * Before the printed shapes are known, the stroke stays as drawn.
   */
  commitStroke() {
    const a = this.action;
    this.action = null;
    this.markStale(this.clampRect(a.bbox) || { x: 0, y: 0, w: 1, h: 1 });
    if (a.media) { this.commitMedia(a); return; }
    const r = this.clampRect(a.bbox);
    if (!r) return;
    const sd = this.sctx.getImageData(r.x, r.y, r.w, r.h).data;
    this.sctx.clearRect(r.x, r.y, r.w, r.h);
    const W = this.W, L = this.part.label, shapes = this.part.regions;
    if (a.layer) {
      // Free brush: the stroke stays just as it was drawn, over any lines,
      // like a layer on top: no shapes are filled, and later fills go
      // under it (they never cover brushed color).
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.dirty = null;
      const before = this.bctx.getImageData(r.x, r.y, r.w, r.h);
      const out = new ImageData(new Uint8ClampedArray(before.data), r.w, r.h);
      const d = out.data;
      const [cr, cg, cb] = hexToRgb(this.color);
      const mark = new Uint8Array(r.w * r.h);
      let any = false;
      for (let i = 0, o = 0; i < mark.length; i++, o += 4) {
        const al = sd[o + 3];
        if (!al) continue;
        if (a.rub) {
          if (!d[o + 3]) continue;
          const left = Math.round(d[o + 3] * (1 - al / 255));
          if (left < 20) d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; else d[o + 3] = left;
          if (al >= 40) mark[i] = 1;
          any = true;
          continue;
        }
        const t = al / 255, ba = d[o + 3] / 255, oa = t + ba * (1 - t);
        // soft edge over what was there (still soft on bare paper, so a
        // fill put under it later shows no pale rim)
        for (const [k, c] of [[0, cr], [1, cg], [2, cb]]) d[o + k] = Math.round((c * t + d[o + k] * ba * (1 - t)) / oa);
        d[o + 3] = Math.round(oa * 255);
        if (al >= 40) { mark[i] = 1; any = true; }
      }
      if (!any) return;
      if (a.rub) this.mayShrink = true;
      this.cctx.putImageData(out, r.x, r.y);
      // the undo step first: it keeps the hand marks as they were before
      this.pushUndo({ ...r, before }, out, mark);
      const h = this.hand || (this.hand = new Uint8Array(W * this.H));
      for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) if (mark[y * r.w + x]) h[(r.y + y) * W + r.x + x] = a.rub ? 0 : 1;
      this.paintChanged(r);
      this.cb.onChange?.();
      return;
    }
    if (a.clip) {
      // keep only what fell inside the starting shape
      for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
        if (L[(r.y + y) * W + r.x + x] !== a.clip.id) sd[(y * r.w + x) * 4 + 3] = 0;
      }
    }

    let total = 0;
    const count = new Map();
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      if (sd[(y * r.w + x) * 4 + 3] < 40) continue;
      total++;
      const id = L[(r.y + y) * W + r.x + x];
      if (id) count.set(id, (count.get(id) || 0) + 1);
    }
    if (!total) return;

    // Decide per shape.
    const [cr, cg, cb] = hexToRgb(this.color);
    // the paint before this stroke, over the shapes it touched
    const box = { x0: W, y0: this.H, x1: -1, y1: -1 };
    for (const id of count.keys()) { const R = shapes[id]; if (R) { box.x0 = Math.min(box.x0, R.x0); box.y0 = Math.min(box.y0, R.y0); box.x1 = Math.max(box.x1, R.x1); box.y1 = Math.max(box.y1, R.y1); } }
    const bw = Math.max(1, box.x1 - box.x0 + 1);
    const base = box.x1 < 0 ? [] : this.bctx.getImageData(box.x0, box.y0, bw, box.y1 - box.y0 + 1).data;
    const from = (x, y) => ((y - box.y0) * bw + x - box.x0) * 4;
    const fill = [], keep = new Set();
    for (const [id, n] of count) {
      const R = shapes[id];
      if (!R) continue;
      const step = Math.max(1, Math.floor(Math.sqrt(R.area / 3000)));
      let seen = 0, same = 0;
      for (let y = R.y0; y <= R.y1; y += step) for (let x = R.x0; x <= R.x1; x += step) {
        const i = y * W + x;
        if (L[i] !== id) continue;
        seen++;
        const p = from(x, y);
        if (base[p + 3] === 255 && base[p] === cr && base[p + 1] === cg && base[p + 2] === cb) same++;
      }
      const coverage = n / R.area + (seen ? same / seen : 0);
      // a shape already fixed by hand in another color keeps exactly what's brushed
      if (coverage >= 0.5 && !this.handOtherColor(R, id, [cr, cg, cb], base, from)) fill.push(id);
      else if (n / total >= 0.2) keep.add(id);
      // else: a stray bit over a line, dropped
    }

    const masks = fill.map((id) => shapeMask(this.part, W, id)).filter(Boolean);
    let x0 = r.x, y0 = r.y, x1 = r.x + r.w, y1 = r.y + r.h;
    for (const m of masks) { x0 = Math.min(x0, m.x); y0 = Math.min(y0, m.y); x1 = Math.max(x1, m.x + m.w); y1 = Math.max(y1, m.y + m.h); }
    const U = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    const before = this.bctx.getImageData(U.x, U.y, U.w, U.h);
    const out = new ImageData(new Uint8ClampedArray(before.data), U.w, U.h);
    const d = out.data;
    const set = (gx, gy) => {
      const o = ((gy - U.y) * U.w + (gx - U.x)) * 4;
      d[o] = cr; d[o + 1] = cg; d[o + 2] = cb; d[o + 3] = 255;
    };
    const hand = this.keepsBrushed() ? this.hand : null;
    const brushed = [];
    // kept strokes stay inside their own shape (never cross a line)
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      if (sd[(y * r.w + x) * 4 + 3] < 40) continue;
      const gx = r.x + x, gy = r.y + y;
      const gi = gy * W + gx;
      if (keep.has(L[gi])) { set(gx, gy); brushed.push(gi); }
    }
    for (const m of masks) {
      for (let yy = 0; yy < m.h; yy++) for (let xx = 0; xx < m.w; xx++) {
        if (!m.mask[yy * m.w + xx]) continue;
        const gx = m.x + xx, gy = m.y + yy;
        if (hand && hand[gy * W + gx]) continue; // brushed before: stays
        set(gx, gy);
      }
    }
    this.cctx.putImageData(out, U.x, U.y);
    this.pushUndo({ ...U, before });
    if (brushed.length) {
      const h = this.hand || (this.hand = new Uint8Array(W * this.H));
      for (const gi of brushed) h[gi] = 1;
    }
    this.paintChanged(U);
    if (!fill.length && !keep.size) this.cb.onWrongPlace?.();
    this.cb.onChange?.();
  }

  /** The stroke's coverage (0..1) over rect r, kept to its shape when clipped. */
  strokeCoverage(a, r) {
    let cov;
    const bleed = MEDIA[a.media]?.bleed;
    if (bleed) {
      // watercolor runs a little past where the brush went: soft edges
      const br = Math.max(1, Math.round((a.size || this.brushSize) * bleed));
      const x0 = Math.max(0, r.x - br), y0 = Math.max(0, r.y - br);
      const x1 = Math.min(this.W, r.x + r.w + br), y1 = Math.min(this.H, r.y + r.h + br);
      const w = x1 - x0, h = y1 - y0;
      const big = boxBlur(boxBlur(a.wet.read(x0, y0, w, h), w, h, br), w, h, Math.max(1, br >> 1));
      cov = new Float32Array(r.w * r.h);
      for (let y = 0; y < r.h; y++) {
        const si = (r.y - y0 + y) * w + (r.x - x0), oi = y * r.w;
        for (let x = 0; x < r.w; x++) cov[oi + x] = big[si + x];
      }
    } else cov = a.wet.read(r.x, r.y, r.w, r.h);
    const m = a.clip?.m;
    if (m) {
      for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
        const mx = r.x + x - m.x, my = r.y + y - m.y;
        if (mx < 0 || my < 0 || mx >= m.w || my >= m.h || !m.mask[my * m.w + mx]) cov[y * r.w + x] = 0;
      }
    }
    return cov;
  }

  /** Show the page's paint as it's becoming (RGBA over rect r) on top of the paint as it is. */
  showLive(px, r) {
    const d = new Uint8ClampedArray(px);
    for (let o = 3; o < d.length; o += 4) {
      const al = d[o];
      if (al === 255) continue;
      // see-through paint: as it looks on white paper
      const k = al / 255;
      d[o - 3] = 255 + (d[o - 3] - 255) * k; d[o - 2] = 255 + (d[o - 2] - 255) * k; d[o - 1] = 255 + (d[o - 1] - 255) * k;
      d[o] = 255;
    }
    this.sctx.putImageData(new ImageData(d, r.w, r.h), r.x, r.y);
  }

  /** The paint with the stroke laid on it, over rect r: shown while drawing, or (wet) put into the page. */
  mediaPut(a, r, wet) {
    const cov = this.strokeCoverage(a, r);
    const base = this.bctx.getImageData(r.x, r.y, r.w, r.h);
    const out = layStroke(base.data, cov, r.w, r.h, hexToRgb(this.color), a.media, r.x, r.y, wet, this.strength, this.paper);
    if (wet) this.cctx.putImageData(new ImageData(out, r.w, r.h), r.x, r.y);
    else this.showLive(out, r);
    return base;
  }

  /** Drag the color under the stroke's new stamps along (r covers them): worked out in the backup, the page gets it at the end. */
  blendPut(a, r) {
    if (!a.stamps.length) return;
    const img = this.bctx.getImageData(r.x, r.y, r.w, r.h), m = a.clip?.m;
    const inside = m ? (x, y) => { const u = x - m.x, v = y - m.y; return u >= 0 && v >= 0 && u < m.w && v < m.h && !!m.mask[v * m.w + u]; } : () => true;
    smudge(img.data, r.w, r.h, r.x, r.y, a.stamps, a.load, inside);
    a.stamps = [];
    this.bctx.putImageData(img, r.x, r.y);
    this.showLive(img.data, r);
  }

  commitMedia(a) {
    if (a.media === 'eraser') this.mayShrink = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.dirty = null;
    const r = this.clampRect(a.bbox);
    if (!r) return;
    // the watercolor settles: its edges darken and the pigment granulates
    let before;
    if (a.media === 'blend') {
      before = this.cctx.getImageData(r.x, r.y, r.w, r.h);
      this.cctx.putImageData(this.bctx.getImageData(r.x, r.y, r.w, r.h), r.x, r.y);
    } else before = this.mediaPut(a, r, true);
    this.sctx.clearRect(r.x, r.y, r.w, r.h);
    this.pushUndo({ ...r, before }, this.cctx.getImageData(r.x, r.y, r.w, r.h));
    this.paintChanged(r);
    this.cb.onChange?.();
  }

  cancelStroke() {
    const a = this.action;
    if (a?.type === 'sew') { this.action = null; this.endSewing(a, true); return; }
    if (!a || a.type !== 'stroke') return;
    this.action = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.dirty = null;
    this.wetClear();
    const r = this.clampRect(a.bbox);
    if (r) {
      // (a coloring book's page hasn't been touched yet)
      if (!a.live) {
        this.cctx.clearRect(r.x, r.y, r.w, r.h);
        this.cctx.drawImage(this.backup, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
      }
      this.sctx.clearRect(r.x, r.y, r.w, r.h);
      this.paintChanged(r);
    }
  }

  startPinch(id1, id2) {
    const a = this.pointers.get(id1), b = this.pointers.get(id2);
    this.gesture = {
      type: 'pinch',
      ids: [id1, id2],
      d0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      v: { ...this.view },
      t0: performance.now(),
      fingers: 2,
      moved: false,
      // maybe a hand: only a clear pinch counts, and never as an undo tap
      wary: !!(a.hand || b.hand),
      p0: [{ x: a.x, y: a.y }, { x: b.x, y: b.y }],
    };
  }

  updatePinch() {
    const g = this.gesture;
    const a = this.pointers.get(g.ids[0]), b = this.pointers.get(g.ids[1]);
    if (!a || !b) return;
    const r = this.vrect;
    const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (g.wary && !g.moved) {
      const far = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) > TAP_SLOP;
      if (Math.abs(d - g.d0) < 2 * TAP_SLOP && !(far(a, g.p0[0]) && far(b, g.p0[1]))) return;
    }
    if (Math.abs(d - g.d0) > TAP_SLOP || Math.hypot(m.x - g.m0.x, m.y - g.m0.y) > TAP_SLOP) g.moved = true;
    if (!g.moved) return; // don't jiggle the page during a two-finger tap
    const s = this.clampScale(g.v.s * (d / g.d0));
    const ix = (g.m0.x - r.left - g.v.x) / g.v.s;
    const iy = (g.m0.y - r.top - g.v.y) / g.v.s;
    this.view = { s, x: m.x - r.left - ix * s, y: m.y - r.top - iy * s };
    this.applyView();
  }

  // ---------------------------------------------------------------- fill

  /**
   * Fill the traced shape at image coords (x, y) with the current color:
   * exactly its pixels, so neighbours never overlap and nothing is left
   * white. Tapping a shape that already has the current color clears it.
   * With "fill touching shapes" on, connected shapes that carry the same
   * printed code are filled in the same step (one undo).
   */
  doFill(x, y) {
    this.settle();
    this.clearHint();
    if (this.paper) return this.pourPaint(Math.round(x), Math.round(y));
    const tap = { x, y };
    const tile = this.tileAt(x, y);
    if (tile === null) return false; // the paper around dots or a honeycomb
    [x, y] = tile || this.pickTapPoint(x, y);
    const W = this.W, xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= W || yi >= this.H) return false;
    const id = this.part.label[yi * W + xi];
    const reg = id && shapeMask(this.part, W, id);
    if (!reg) return false;
    const [r, g, b] = hexToRgb(this.color);

    // Already this color? Judge by the whole shape, not the exact pixel
    // tapped (a finger often lands on a printed number or a line).
    const cur = this.cctx.getImageData(reg.x, reg.y, reg.w, reg.h).data;
    let total = 0, same = 0, bare = 0;
    const hand = this.keepsBrushed() ? this.hand : null;
    for (let i = 0; i < reg.mask.length; i++) {
      if (!reg.mask[i]) continue;
      const o = i * 4;
      const isSame = cur[o + 3] === 255 && cur[o] === r && cur[o + 1] === g && cur[o + 2] === b;
      if (hand && !isSame && hand[(reg.y + Math.floor(i / reg.w)) * W + reg.x + (i % reg.w)]) continue; // fixed by hand
      total++;
      if (isSame) same++;
      else if (cur[o + 3] < 128) bare++;
    }
    // (a spot rubbed out of a colored shape: the tap fills it in again)
    const holes = bare > Math.max(12, total * 0.003);
    const erase = total > 0 && same / total >= 0.8 && !holes;
    // Tapping a shape that's already this color clears it only when that's
    // turned on (kids tap twice by accident; Undo is there for real mistakes).
    if (erase && !this.settings.tapToClear) { this.cb.onAlreadyColored?.(); return false; }
    // The editor can stop a color going on a shape surely numbered for
    // another color (asks the kid to check; tapping again fills anyway).
    if (!erase && this.cb.allowFill && !this.cb.allowFill(id, tap)) return false;

    const masks = [reg];
    // A thin strip (an outline) fills through the cuts in it, so it comes
    // out as one solid line; clearing it clears the whole run too.
    for (const n of this.stripRun(id)) { const m = shapeMask(this.part, W, n); if (m) masks.push(m); }
    if (!erase) for (const n of this.touchingSameCode(x, y)) { const m = shapeMask(this.part, W, n); if (m) masks.push(m); }
    // the holes inside the printed numbers go with the shape they're in
    for (const n of this.numberHoles(masks.map((m) => m.id))) { const m = shapeMask(this.part, W, n); if (m) masks.push(m); }
    this.paintShapes(masks, erase ? null : [r, g, b], erase ? null : tap);
    if (!erase && reg.area > this.W * this.H * 0.2) this.cb.onLeak?.();
    if (this.settings.fillTouching && masks.length > 1) this.cb.onSpread?.(masks.length - 1);
    return true;
  }

  /**
   * Drawing pages have no printed shapes: the fill runs over everything of
   * the color tapped, up to the lines the kid drew.
   */
  pourPaint(px, py) {
    const W = this.W, H = this.H;
    if (px < 0 || py < 0 || px >= W || py >= H) return false;
    const img = this.cctx.getImageData(0, 0, W, H), d = img.data, at = (py * W + px) * 4;
    const T = [d[at], d[at + 1], d[at + 2]], C = hexToRgb(this.color), pattern = this.pattern;
    const off = (i) => Math.max(Math.abs(d[i * 4] - T[0]), Math.abs(d[i * 4 + 1] - T[1]), Math.abs(d[i * 4 + 2] - T[2]));
    if (!pattern && C.every((v, k) => v === T[k])) { this.cb.onAlreadyColored?.(); return false; }
    const NEAR = 30; // marker and pencil are never one flat color
    const mask = new Uint8Array(W * H), stack = [py * W + px];
    let x0 = px, x1 = px, y0 = py, y1 = py;
    while (stack.length) {
      const s = stack.pop();
      if (mask[s]) continue;
      const y = (s / W) | 0, row = y * W;
      let a = s, b = s;
      while (a > row && !mask[a - 1] && off(a - 1) <= NEAR) a--;
      while (b < row + W - 1 && !mask[b + 1] && off(b + 1) <= NEAR) b++;
      for (const up of [-W, W]) {
        let open = false;
        for (let i = a; i <= b; i++) {
          const j = i + up, ok = j >= 0 && j < mask.length && !mask[j] && off(j) <= NEAR;
          if (ok && !open) stack.push(j);
          open = ok;
        }
      }
      mask.fill(1, a, b + 1);
      if (a - row < x0) x0 = a - row;
      if (b - row > x1) x1 = b - row;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    // The soft edge of a drawn line is part line, part what was behind it: that
    // second part takes the new color, so no pale rim is left along the line.
    const rim = [];
    let edge = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = y * W + x;
      if (!mask[i]) continue;
      if (x > 0 && !mask[i - 1]) edge.push(i - 1);
      if (x < W - 1 && !mask[i + 1]) edge.push(i + 1);
      if (y > 0 && !mask[i - W]) edge.push(i - W);
      if (y < H - 1 && !mask[i + W]) edge.push(i + W);
    }
    for (let ring = 0; ring < 3; ring++) {
      const next = [];
      for (const i of edge) {
        if (mask[i]) continue;
        mask[i] = 2;
        const x = i % W, y = (i / W) | 0, me = off(i);
        let line = me;
        for (let v = Math.max(0, y - 3); v <= Math.min(H - 1, y + 3); v++) for (let u = Math.max(0, x - 3); u <= Math.min(W - 1, x + 3); u++) line = Math.max(line, off(v * W + u));
        rim.push([i, 1 - me / line]);
        if (me >= line * 0.95) continue; // the line itself
        for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i - W, i + W]) if (j >= 0 && j < mask.length && !mask[j]) next.push(j);
      }
      edge = next;
    }
    x0 = Math.max(0, x0 - 4); y0 = Math.max(0, y0 - 4); x1 = Math.min(W - 1, x1 + 4); y1 = Math.min(H - 1, y1 + 4);
    const box = { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }, size = Math.max(8, Math.round(Math.max(W, H) / 70));
    const color = (i) => (pattern ? patternColor(pattern, C, i % W, (i / W) | 0, size, box) : C);
    const before = this.cctx.getImageData(box.x, box.y, box.w, box.h);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = y * W + x;
      if (mask[i] !== 1) continue;
      const c = color(i);
      d[i * 4] = c[0]; d[i * 4 + 1] = c[1]; d[i * 4 + 2] = c[2]; d[i * 4 + 3] = 255;
    }
    for (const [i, share] of rim) { const c = color(i); for (let k = 0; k < 3; k++) d[i * 4 + k] = Math.round(d[i * 4 + k] + (c[k] - T[k]) * share); }
    this.cctx.putImageData(img, 0, 0, box.x, box.y, box.w, box.h);
    this.pushUndo({ ...box, before }, this.cctx.getImageData(box.x, box.y, box.w, box.h));
    this.paintChanged(box);
    this.cb.onChange?.();
    return true;
  }

  /**
   * Color (or clear, rgb = null) whole shapes as one undo step. With a tap
   * point `from`, the color spreads out from it like ink soaking into paper.
   */
  paintShapes(masks, rgb, from = null) {
    this.settle();
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    for (const m of masks) { x0 = Math.min(x0, m.x); y0 = Math.min(y0, m.y); x1 = Math.max(x1, m.x + m.w); y1 = Math.max(y1, m.y + m.h); }
    const bw = x1 - x0, bh = y1 - y0;
    const before = this.cctx.getImageData(x0, y0, bw, bh);
    const after = new ImageData(new Uint8ClampedArray(before.data), bw, bh);
    const d = after.data;
    // Pixels brushed by hand stay as they are; clearing a shape clears the
    // ones in the color being cleared.
    const hand = this.keepsBrushed() ? this.hand : null;
    const [kr, kg, kb] = hexToRgb(this.color);
    const unmark = [];
    if (!rgb) this.mayShrink = true;
    // coloring books: a pattern fill (dots, stripes...) in this color
    const pattern = rgb && this.free && this.pattern ? this.pattern : null;
    const pSize = Math.max(8, Math.round(Math.max(this.W, this.H) / 70));
    const box = { x: x0, y: y0, w: bw, h: bh };
    for (const m of masks) {
      for (let yy = 0; yy < m.h; yy++) {
        for (let xx = 0; xx < m.w; xx++) {
          if (!m.mask[yy * m.w + xx]) continue;
          const o = ((m.y - y0 + yy) * bw + (m.x - x0 + xx)) * 4;
          const gi = (m.y + yy) * this.W + m.x + xx;
          if (hand && hand[gi]) {
            if (rgb) {
              // the brushed color's soft edge: this color goes in under it
              const al = d[o + 3] / 255;
              if (al < 1) { for (let k = 0; k < 3; k++) d[o + k] = Math.round(d[o + k] * al + rgb[k] * (1 - al)); d[o + 3] = 255; }
              continue;
            }
            if (!(d[o] === kr && d[o + 1] === kg && d[o + 2] === kb)) continue;
            unmark.push(gi);
          }
          if (rgb && pattern) {
            const c = patternColor(pattern, rgb, m.x + xx, m.y + yy, pSize, box);
            d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = 255;
          } else if (rgb) { d[o] = rgb[0]; d[o + 1] = rgb[1]; d[o + 2] = rgb[2]; d[o + 3] = 255; }
          else { d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; }
        }
      }
    }
    this.pushUndo({ x: x0, y: y0, w: bw, h: bh, before }, after);
    for (const gi of unmark) hand[gi] = 0;
    const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (this.stitch) this.sewFrom = rgb && !still ? from : null;
    else if (rgb && from && bw * bh <= FILL_ANIM_MAX && !still) {
      this.spreadFill(after, masks, x0, y0, from);
      this.cb.onChange?.(); // anything that reads the paint finishes the fill first (settle)
      return;
    }
    this.cctx.putImageData(after, x0, y0);
    this.paintChanged(box);
    this.cb.onChange?.();
  }

  /** Show a fill spreading out from the tap; the paint is final when it ends. */
  spreadFill(after, masks, x0, y0, from) {
    const bw = after.width, bh = after.height;
    const img = makeCanvas(bw, bh);
    img.getContext('2d').putImageData(after, 0, 0);
    // the newly colored pixels, for taking the ink off under them
    let mask = null;
    if (this.coverOn()) {
      mask = makeCanvas(bw, bh);
      const mctx = mask.getContext('2d');
      const md = mctx.createImageData(bw, bh), d = md.data;
      for (const m of masks) {
        for (let yy = 0; yy < m.h; yy++) for (let xx = 0; xx < m.w; xx++) {
          if (m.mask[yy * m.w + xx]) d[((m.y - y0 + yy) * bw + (m.x - x0 + xx)) * 4 + 3] = 255;
        }
      }
      mctx.putImageData(md, 0, 0);
      mctx.globalCompositeOperation = 'destination-out';
      if (this.solidsCanvas && this.solidsCanvas.width === this.W) mctx.drawImage(this.solidsCanvas, x0, y0, bw, bh, 0, 0, bw, bh);
      mctx.drawImage(this.lineOnlyMask(), x0, y0, bw, bh, 0, 0, bw, bh); // the lines settle when it ends
    }
    const fx = Math.min(Math.max(from.x, x0), x0 + bw), fy = Math.min(Math.max(from.y, y0), y0 + bh);
    const maxR = Math.max(Math.hypot(fx - x0, fy - y0), Math.hypot(fx - x0 - bw, fy - y0), Math.hypot(fx - x0, fy - y0 - bh), Math.hypot(fx - x0 - bw, fy - y0 - bh)) + 2;
    // quick for a small shape on screen, a little slower for a big one
    const onScreen = maxR * (this.view.s || 1);
    const dur = Math.max(170, Math.min(380, 140 + onScreen * 0.7));
    const a = { after, img, mask, x0, y0, fx, fy, maxR, dur, t0: performance.now(), raf: 0 };
    this.anim = a;
    const step = (now) => {
      if (this.anim !== a) return;
      const t = Math.min(1, (now - a.t0) / a.dur);
      const e = 1 - (1 - t) ** 3;
      const r = Math.max(1, a.maxR * e);
      if (t >= 1) { this.settle(); return; }
      const c = this.cctx;
      c.save();
      c.beginPath();
      c.arc(a.fx, a.fy, r, 0, Math.PI * 2);
      c.clip();
      c.drawImage(a.img, a.x0, a.y0);
      c.restore();
      if (a.mask) this.eraseInk(a.mask, 0, 0, bw, bh, a.x0, a.y0, { x: a.fx, y: a.fy, r });
      a.raf = requestAnimationFrame(step);
    };
    a.raf = requestAnimationFrame(step);
  }

  /** A page of little squares, dots or cells: where each is (spots), how far apart, and the shape it is. */
  setCells(spots, pitch, region) {
    const at = new Map(), of = new Map(), W = this.W, H = this.H;
    const key = (x, y) => Math.floor(y / pitch) * 8192 + Math.floor(x / pitch);
    for (const s of spots) {
      const r = region[Math.min(H - 1, Math.round(s.y)) * W + Math.min(W - 1, Math.round(s.x))];
      if (!r) continue;
      const c = { x: s.x, y: s.y, r }, k = key(s.x, s.y);
      if (at.has(k)) at.get(k).push(c); else at.set(k, [c]);
      of.set(r, c);
    }
    this.cells = { pitch, at, of };
  }

  /** The cells still to color in the patch of one number around cell r0 (not r0 itself). */
  patchOf(r0, ci, st) {
    const { pitch, at, of } = this.cells, seen = new Set([r0]), queue = [r0], out = [], far = (pitch * 1.15) ** 2;
    for (let i = 0; i < queue.length; i++) {
      const c = of.get(queue[i]);
      if (!c) continue;
      const cx = Math.floor(c.x / pitch), cy = Math.floor(c.y / pitch);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        for (const n of at.get((cy + dy) * 8192 + cx + dx) || []) {
          if (seen.has(n.r) || (n.x - c.x) ** 2 + (n.y - c.y) ** 2 > far) continue;
          seen.add(n.r);
          if (st.regionCode[n.r] !== ci) continue;
          queue.push(n.r);
          if (!st.filled[n.r]) out.push(n.r);
        }
      }
    }
    return out;
  }

  /** Finish a spreading fill now (before anything reads or changes the paint). */
  settle() {
    const a = this.anim;
    if (!a) return;
    this.anim = null;
    cancelAnimationFrame(a.raf);
    this.cctx.putImageData(a.after, a.x0, a.y0);
    a.img.width = a.img.height = 0;
    if (a.mask) a.mask.width = a.mask.height = 0;
    this.paintChanged({ x: a.x0, y: a.y0, w: a.after.width, h: a.after.height });
  }

  /**
   * A tap that lands on a line or printed number is ambiguous. If a shape
   * right next to it already has the current color, that's the one meant
   * (tapping again clears it); otherwise use the tap as is.
   */
  /** A point inside the shape whose printed number is at (x, y), or null. */
  numberAt(x, y) {
    const an = this.analysis;
    if (!an?.glyphs || !this.part || x < 0 || y < 0 || x >= this.W || y >= this.H) return null;
    if (!this.barrier?.[y * this.W + x]) return null; // on paper already: the tap is plain
    const pad = 2;
    for (const g of an.glyphs) {
      if (!g.region || x < g.x - pad || x > g.x + g.w + pad || y < g.y - pad || y > g.y + g.h + pad) continue;
      const R = this.part.regions[g.region];
      if (!R) continue;
      // the shape's pixel nearest the number
      const L = this.part.label;
      let best = null, bd = Infinity;
      const r0 = Math.max(g.w, g.h) * 2;
      for (let yy = Math.max(0, y - r0); yy <= Math.min(this.H - 1, y + r0); yy++) {
        for (let xx = Math.max(0, x - r0); xx <= Math.min(this.W - 1, x + r0); xx++) {
          if (L[yy * this.W + xx] !== g.region || this.barrier[yy * this.W + xx]) continue;
          const d = (xx - x) ** 2 + (yy - y) ** 2;
          if (d < bd) { bd = d; best = [xx, yy]; }
        }
      }
      if (best) return best;
      return R.seed != null ? [R.seed % this.W, Math.floor(R.seed / this.W)] : null;
    }
    return null;
  }

  /** On a page of dots or honeycomb cells: a point in the one meant by a tap at (x, y), or null on bare paper. (Other pages: undefined.) */
  tileAt(x, y) {
    if (this.stitch) {
      const c = this.stitch.at(x, y);
      return c < 0 || this.stitch.code[c] < 0 ? null : this.stitch.middle(c); // (bare cloth stays bare)
    }
    if (!this.tiles) return undefined;
    let best = null, bd = (this.tiles.r * 1.6) ** 2;
    for (const s of this.tiles.spots) { const d = (s.x - x) ** 2 + (s.y - y) ** 2; if (d < bd) { bd = d; best = s; } }
    if (!best) return null;
    return [best.x, best.y - this.tiles.r * 0.8]; // above the number, inside the ring
  }

  pickTapPoint(x, y) {
    const W = this.W, H = this.H;
    const xi = Math.round(x), yi = Math.round(y);
    // A tap on a printed number means the shape the number is in (kids tap
    // the numbers), never the colored shape next door.
    const own = this.numberAt(xi, yi);
    if (own) return own;
    if (xi < 0 || yi < 0 || xi >= W || yi >= H || !this.barrier[yi * W + xi]) return [x, y];
    const [r, g, b] = hexToRgb(this.color);
    const R = 10;
    const d = this.cctx.getImageData(Math.max(0, xi - R), Math.max(0, yi - R), Math.min(W, xi + R + 1) - Math.max(0, xi - R), Math.min(H, yi + R + 1) - Math.max(0, yi - R));
    let best = null, bestD = Infinity;
    for (let yy = 0; yy < d.height; yy++) for (let xx = 0; xx < d.width; xx++) {
      const gx = Math.max(0, xi - R) + xx, gy = Math.max(0, yi - R) + yy;
      if (this.barrier[gy * W + gx]) continue;
      const o = (yy * d.width + xx) * 4;
      if (d.data[o + 3] === 255 && d.data[o] === r && d.data[o + 1] === g && d.data[o + 2] === b) {
        const dist = (gx - xi) ** 2 + (gy - yi) ** 2;
        if (dist < bestD) { bestD = dist; best = [gx, gy]; }
      }
    }
    return best || [x, y];
  }

  /** Index of the current color in the palette, or -1. */
  colorIndex() {
    const c = this.color.toLowerCase();
    return this.palette.findIndex((s) => s.color.toLowerCase() === c);
  }

  /**
   * Shapes connected to the tapped one through shapes with the same printed
   * code as the current color. Only spreads when the tapped shape itself
   * reads as that code, so a deliberate different color stays put.
   */
  touchingSameCode(x, y) {
    const an = this.analysis, st = this.getStatus?.();
    if (!this.settings.fillTouching || !an || !st) return [];
    const ci = this.colorIndex();
    if (ci < 0) return [];
    const W = this.W;
    const r0 = an.region[Math.round(y) * W + Math.round(x)];
    if (!r0 || st.regionCode[r0] !== ci) return [];
    if (this.cells) return this.patchOf(r0, ci, st);
    const reach = this.gap() * 2 + 6;
    const seen = new Set([r0]), queue = [r0], out = [];
    while (queue.length && out.length < 60) {
      const r = queue.shift();
      for (const n of neighbours(an, this.barrier, r, reach)) {
        if (seen.has(n)) continue;
        seen.add(n);
        if (st.regionCode[n] !== ci) continue;
        if (st.sure && !st.sure[n]) continue; // only numbers read with confidence
        queue.push(n);
        if (!st.filled[n]) out.push(n);
      }
    }
    return out;
  }

  /**
   * Little pockets inside a printed number (the hole of a 0, 6, 8, a, b...)
   * that came out as shapes of their own, touching only the shapes in `ids`.
   * Without them a filled shape keeps white specks where its numbers were.
   */
  numberHoles(ids) {
    if (this.cells) return []; // (little squares, dots or cells have none)
    const an = this.analysis;
    if (!an || !an.regions || !an.glyphs?.length || !ids.length) return [];
    const set = new Set(ids), out = [];
    const reach = this.gap() * 2 + 6;
    const inGlyph = (R) => an.glyphs.some((g) => R.x0 >= g.x - 3 && R.y0 >= g.y - 3 && R.x1 <= g.x + g.w + 3 && R.y1 <= g.y + g.h + 3);
    for (const id of ids) {
      if (!an.regions[id]) continue;
      for (const n of neighbours(an, this.barrier, id, reach)) {
        if (set.has(n)) continue;
        const R = an.regions[n];
        if (!R || (R.glyphs && R.glyphs.length) || !inGlyph(R)) continue;
        let alone = true;
        for (const k of neighbours(an, this.barrier, n, reach)) if (!set.has(k)) { alone = false; break; }
        if (!alone) continue;
        set.add(n); out.push(n);
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- focus

  /**
   * Focus on the color in use: the shapes still to color with it get a light
   * wash of that color. Every number stays on the page. status: codeStatus().
   */
  setFocus(code, color, status, pal = this.palette || []) {
    const an = this.analysis;
    const ci = code == null ? -1 : pal.findIndex((s) => s.code === code);
    const on = !!(an && status && ci >= 0 && this.settings.focus !== false && status.regionCode.length === an.regions.length);
    if (this.stitch) {
      // the squares of this color stand out on the cloth
      const s = this.stitch, glow = this.settings.focus !== false, want = code == null ? -1 : s.marks.indexOf(code);
      if (s.want === want && s.glow === glow && this.stitchTint === color) return;
      if (s.glow !== glow) s.forget();
      s.want = want; s.glow = glow; this.stitchTint = color;
      this.drawCloth();
      this.requestInk();
      return;
    }
    const c = this.focusCanvas || (this.focusCanvas = this.stage.querySelector('.focus-layer'));
    const W = this.W, H = this.H;
    if (!on) {
      this.focusSig = null;
      if (c) { c.width = 1; c.height = 1; }
      return;
    }
    const nR = an.regions.length;
    // Only numbers read with confidence count: a shape whose number might be
    // misread gets no wash (its printed number shows what to use).
    const sure = status.sure || new Uint8Array(nR).fill(1);
    const left = (status.remaining.get(code) || []).filter((r) => sure[r]);
    // Nothing changed since last time (most fills): keep what's shown.
    const sig = `${nR}|${code}|${color}|${left.join(',')}`;
    if (sig === this.focusSig && an === this.focusAn) return;
    this.focusSig = sig;
    this.focusAn = an;
    if (!c) return;
    const tint = new Uint8Array(nR);
    for (const id of left) tint[id] = 1;
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(W, H);
    const [r, g, b] = hexToRgb(color);
    // A soft wash: dark colors come out as a pale tint, never a heavy gray.
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const alpha = Math.round(38 + 42 * lum);
    const d = img.data, reg = an.region;
    for (let i = 0; i < W * H; i++) {
      if (!tint[reg[i]]) continue;
      const o = i * 4;
      d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = alpha;
    }
    ctx.putImageData(img, 0, 0);
  }

  /**
   * Run fn with the lines drawn showing all numbers ('all') or none ('none'),
   * then put back what the focus shows. Clean pages only.
   */
  withNumbers(which, fn) {
    const an = this.analysis;
    if (!this.trace || !an) return fn();
    const saved = [this.focusHide, this.focusHideRegion];
    if (which === 'all') {
      this.focusHide = null;
      this.focusHideRegion = null;
    } else {
      const W = this.W, H = this.H, keep = this.keepKinds(), hide = new Uint8Array(W * H);
      for (const gl of an.glyphs) {
        for (let y = Math.max(0, gl.y - 1); y < Math.min(H, gl.y + gl.h + 1); y++) {
          for (let x = Math.max(0, gl.x - 1); x < Math.min(W, gl.x + gl.w + 1); x++) if (keep[y * W + x] === 1) hide[y * W + x] = 1;
        }
      }
      this.focusHide = hide;
      this.focusHideRegion = new Uint8Array(an.regions.length).fill(1);
    }
    this.updateLines();
    try { return fn(); } finally {
      [this.focusHide, this.focusHideRegion] = saved;
      this.updateLines();
    }
  }

  // ---------------------------------------------------------------- hints

  /** Highlight shapes (region ids) so they're easy to find. */
  showHint(ids, color) {
    const an = this.analysis;
    if (!an) return;
    if (this.stitch) {
      this.stitch.hint = ids.map((id) => this.stitch.at((an.regions[id].x0 + an.regions[id].x1) / 2, (an.regions[id].y0 + an.regions[id].y1) / 2));
      this.requestInk();
      clearTimeout(this.hintTimer);
      this.hintTimer = setTimeout(() => this.clearHint(), 7000);
      return;
    }
    const W = this.W;
    const c = this.hintCanvas || (this.hintCanvas = this.stage.querySelector('.hint-layer'));
    if (!c) return;
    c.width = this.W;
    c.height = this.H;
    const ctx = c.getContext('2d');
    const [r, g, b] = hexToRgb(color);
    const tmp = document.createElement('canvas');
    const tctx = tmp.getContext('2d');
    const ringR = this.pageEdge() / 70;
    for (const id of ids) {
      const R = an.regions[id];
      const bw = R.x1 - R.x0 + 1, bh = R.y1 - R.y0 + 1;
      tmp.width = bw; tmp.height = bh;
      const img = new ImageData(bw, bh);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        if (an.region[(R.y0 + y) * W + R.x0 + x] !== id) continue;
        const o = (y * bw + x) * 4;
        img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = 170;
      }
      tctx.putImageData(img, 0, 0);
      ctx.drawImage(tmp, R.x0, R.y0);
      const cx = (R.x0 + R.x1) / 2, cy = (R.y0 + R.y1) / 2;
      const rad = Math.max(ringR, Math.hypot(bw, bh) / 2 + ringR / 3);
      ctx.lineWidth = ringR / 4;
      ctx.strokeStyle = '#ff2d55';
      ctx.beginPath();
      ctx.arc(cx, cy, rad, 0, Math.PI * 2);
      ctx.stroke();
    }
    tmp.width = tmp.height = 0;
    this.stage.classList.add('hinting');
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => this.clearHint(), 7000);
  }

  clearHint() {
    clearTimeout(this.hintTimer);
    if (this.stitch?.hint) { this.stitch.hint = null; this.requestInk(); }
    this.stage.classList.remove('hinting');
    const c = this.hintCanvas;
    if (c) { c.width = 1; c.height = 1; }
  }

  /** Center the view on a region, zooming in enough to see it. */
  focusRegion(id) {
    const R = this.analysis?.regions[id];
    if (!R) return;
    const r = this.viewport.getBoundingClientRect();
    const cx = (R.x0 + R.x1) / 2, cy = (R.y0 + R.y1) / 2;
    const fitRegion = Math.min(r.width / (R.x1 - R.x0 + 1), r.height / (R.y1 - R.y0 + 1)) * 0.5;
    const s = this.clampScale(Math.max(this.view.s, Math.min(this.fitS * 3, fitRegion)));
    this.view = { s, x: r.width / 2 - cx * s, y: r.height / 2 - cy * s };
    this.stage.classList.add('glide');
    this.applyView();
    clearTimeout(this.glideTimer);
    this.glideTimer = setTimeout(() => this.stage.classList.remove('glide'), 450);
  }

  /** Image point at the middle of the screen. */
  viewCenter() {
    const r = this.viewport.getBoundingClientRect();
    return [(r.width / 2 - this.view.x) / this.view.s, (r.height / 2 - this.view.y) / this.view.s];
  }

  clearPaint() {
    this.settle();
    this.mayShrink = true;
    if (this.basePaint) { this.basePaint.width = this.basePaint.height = 0; this.basePaint = null; }
    const before = this.cctx.getImageData(0, 0, this.W, this.H);
    this.barePaper();
    this.pushUndo({ x: 0, y: 0, w: this.W, h: this.H, before }, this.cctx.getImageData(0, 0, this.W, this.H), this.hand);
    this.hand = null;
    this.paintChanged();
    this.cb.onChange?.();
  }

  // ---------------------------------------------------------------- brushed by hand

  keepsBrushed() { return this.settings?.keepBrushed !== false; }

  /** Does shape `id` have pixels brushed by hand in a color other than rgb? */
  handOtherColor(R, id, rgb, data, from) {
    const h = this.hand;
    if (!h || !this.keepsBrushed()) return false;
    const W = this.W, L = this.part.label;
    for (let y = R.y0; y <= R.y1; y++) for (let x = R.x0; x <= R.x1; x++) {
      const i = y * W + x;
      if (!h[i] || L[i] !== id) continue;
      const p = from(x, y);
      if (data[p + 3] && !(data[p] === rgb[0] && data[p + 1] === rgb[1] && data[p + 2] === rgb[2])) return true;
    }
    return false;
  }

  /** A copy of the hand marks in a rectangle (null when nothing is brushed). */
  handRect({ x, y, w, h }) {
    if (!this.hand) return null;
    const out = new Uint8Array(w * h);
    for (let yy = 0; yy < h; yy++) out.set(this.hand.subarray((y + yy) * this.W + x, (y + yy) * this.W + x + w), yy * w);
    return out;
  }

  putHandRect({ x, y, w, h }, data) {
    if (!data && !this.hand) return;
    const hand = this.hand || (this.hand = new Uint8Array(this.W * this.H));
    for (let yy = 0; yy < h; yy++) {
      const row = (y + yy) * this.W + x;
      if (data) hand.set(data.subarray(yy * w, yy * w + w), row);
      else hand.fill(0, row, row + w);
    }
  }

  /** The hand marks to save: runs of [start, length] (null when none). */
  handData() {
    const h = this.hand;
    if (!h || !this.W) return null;
    const runs = [];
    for (let i = 0, N = h.length; i < N; i++) {
      if (!h[i]) continue;
      let j = i;
      while (j < N && h[j]) j++;
      runs.push(i, j - i);
      i = j;
    }
    return runs.length ? { w: this.W, h: this.H, runs: Uint32Array.from(runs) } : null;
  }

  /** Put saved hand marks back (only if they were saved for this page size). */
  loadHand(rec) {
    this.hand = null;
    if (!rec?.runs || rec.w !== this.W || rec.h !== this.H) return;
    const h = new Uint8Array(this.W * this.H), r = rec.runs;
    for (let k = 0; k + 1 < r.length; k += 2) h.fill(1, r[k], Math.min(h.length, r[k] + r[k + 1]));
    this.hand = h;
  }

  // ---------------------------------------------------------------- history

  /**
   * One undo step: the paint as it was over a rectangle. after (the paint
   * now) lets it keep only the parts that changed, so a long thin stroke
   * takes a little memory instead of a whole page of it. mark: pixels whose
   * hand marks change (kept even where the color stays the same).
   */
  pushUndo(entry, after = null, mark = null) {
    const tiles = after ? this.changedTiles(entry, after, mark) : [{ ...entry, hand: this.handRect(entry) }];
    if (!tiles.length) return;
    this.undoStack.push({ tiles, bytes: tiles.reduce((n, t) => n + t.before.data.length, 0) });
    this.redoStack = [];
    let total = this.undoStack.reduce((n, e) => n + e.bytes, 0);
    while (total > UNDO_BYTES && this.undoStack.length > 1) total -= this.undoStack.shift().bytes;
    this.emitHistory();
  }

  changedTiles({ x, y, w, h, before }, after, mark) {
    const T = 128, out = [];
    const A = new Uint32Array(before.data.buffer), B = new Uint32Array(after.data.buffer);
    for (let ty = 0; ty < h; ty += T) for (let tx = 0; tx < w; tx += T) {
      const tw = Math.min(T, w - tx), th = Math.min(T, h - ty);
      let diff = false;
      for (let yy = ty; yy < ty + th && !diff; yy++) {
        for (let i = yy * w + tx, e = i + tw; i < e; i++) if (A[i] !== B[i] || (mark && mark[i])) { diff = true; break; }
      }
      if (!diff) continue;
      const img = new ImageData(tw, th), D = new Uint32Array(img.data.buffer);
      for (let yy = 0; yy < th; yy++) D.set(A.subarray((ty + yy) * w + tx, (ty + yy) * w + tx + tw), yy * tw);
      const t = { x: x + tx, y: y + ty, w: tw, h: th, before: img };
      t.hand = this.handRect(t);
      out.push(t);
    }
    return out;
  }

  swap(from, to) {
    this.settle();
    if (this.locked) return false;
    const e = from.pop();
    if (!e) return false;
    this.mayShrink = true;
    const tiles = e.tiles.map((t) => {
      const cur = { x: t.x, y: t.y, w: t.w, h: t.h, before: this.cctx.getImageData(t.x, t.y, t.w, t.h), hand: this.handRect(t) };
      this.cctx.putImageData(t.before, t.x, t.y);
      this.putHandRect(t, t.hand);
      return cur;
    });
    to.push({ tiles, bytes: e.bytes });
    this.emitHistory();
    const x0 = Math.min(...tiles.map((t) => t.x)), y0 = Math.min(...tiles.map((t) => t.y));
    this.paintChanged({ x: x0, y: y0, w: Math.max(...tiles.map((t) => t.x + t.w)) - x0, h: Math.max(...tiles.map((t) => t.y + t.h)) - y0 });
    this.cb.onChange?.();
    return true;
  }

  undo() { return this.swap(this.undoStack, this.redoStack); }
  redo() { return this.swap(this.redoStack, this.undoStack); }

  emitHistory() {
    this.cb.onHistory?.({ canUndo: this.undoStack.length > 0, canRedo: this.redoStack.length > 0 });
  }

  // ---------------------------------------------------------------- output

  /** Full-size image: smooth finish if it's showing, otherwise paint + lines. */
  composite(width, allNumbers = false) {
    this.settle();
    if (this.stitch) return this.stitch.picture(width || this.W, !this.locked);
    if (allNumbers && this.focusHideRegion) return this.withNumbers('all', () => this.composite(width));
    const finished = this.locked && this.smoothCanvas.width > 1;
    const srcW = finished ? this.smoothCanvas.width : this.W, srcH = finished ? this.smoothCanvas.height : this.H;
    const s = width ? width / srcW : 1;
    const w = Math.round(srcW * s), h = Math.round(srcH * s);
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    if (finished) {
      ctx.drawImage(this.smoothCanvas, 0, 0, w, h);
    } else if (this.coverOn()) {
      // like the screen: the print, the colors over it, solid black on top
      ctx.globalCompositeOperation = 'multiply';
      ctx.drawImage(this.lineCanvas, 0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(this.colorCanvas, 0, 0, w, h);
      if (this.outlineDirty) this.drawOutline();
      if (this.outlineCanvas && this.outlineCanvas.width === this.W) ctx.drawImage(this.outlineCanvas, 0, 0, w, h);
      if (this.solidsCanvas && this.solidsCanvas.width === this.W) ctx.drawImage(this.solidsCanvas, 0, 0, w, h);
    } else {
      ctx.drawImage(this.colorCanvas, 0, 0, w, h);
      ctx.globalCompositeOperation = 'multiply';
      ctx.drawImage(this.lineCanvas, 0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
    }
    if (this.settings.markerTexture !== false && !this.asIs) {
      // the marker texture, as on screen
      const tile = markerTile().canvas;
      const pat = ctx.createPattern(tile, 'repeat');
      const size = Math.max(160, Math.round(this.pageEdge() / 6)) * s;
      pat.setTransform(new DOMMatrix([size / tile.width, 0, 0, size / tile.height, 0, 0]));
      ctx.globalCompositeOperation = 'overlay';
      ctx.fillStyle = pat;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
    }
    return c;
  }

  /** The paint as a PNG of the full page (same size as before any crop). */
  /**
   * Has the paint vanished by itself? An iPad short of memory can empty a
   * canvas without a word. True when much of the color seen last time is gone
   * and nobody undid, erased or cleared anything. kept(): it was saved like this.
   */
  paintLost() {
    if (!this.W || this.mayShrink || !(this.seenPaint > 4)) return false;
    return this.paintCells() < this.seenPaint * 0.5;
  }

  kept() { this.seenPaint = this.paintCells(); this.mayShrink = false; }

  /** How many cells of a coarse grid over the page have color. */
  paintCells() {
    this.settle();
    const c = this._cells || (this._cells = makeCanvas(128, 176)), x = c.getContext('2d', { willReadFrequently: true });
    x.globalCompositeOperation = 'copy';
    x.imageSmoothingQuality = 'high';
    x.drawImage(this.colorCanvas, 0, 0, c.width, c.height);
    const d = x.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
    return n;
  }

  paintBlob() {
    this.settle();
    if (!this.crop) return canvasToBlob(this.colorCanvas, 'image/png');
    const c = makeCanvas(this.fullW, this.fullH);
    const ctx = c.getContext('2d');
    if (this.basePaint) ctx.drawImage(this.basePaint, 0, 0);
    ctx.drawImage(this.colorCanvas, this.crop.x, this.crop.y);
    return canvasToBlob(c, 'image/png').finally(() => { c.width = 0; c.height = 0; });
  }

  thumbBlob() {
    const c = this.composite(320);
    return canvasToBlob(c, 'image/jpeg', 0.8).finally(() => { c.width = 0; c.height = 0; });
  }

  /** A bigger picture of the page for the gallery (the finished look when it's on). */
  artBlob() {
    const c = this.composite(1200);
    return canvasToBlob(c, 'image/jpeg', 0.88).finally(() => { c.width = 0; c.height = 0; });
  }

}
