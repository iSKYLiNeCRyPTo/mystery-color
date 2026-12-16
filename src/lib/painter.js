import { regionAt, floodFill } from './fill.js';
import { makeLineImage, makeBarrier, toGray, hexToRgb, canvasToBlob } from './imageproc.js';
import { finishedLook } from './smooth.js';

const UNDO_BYTES = 220 * 1024 * 1024;
const TAP_SLOP = 12;          // px a finger may move and still count as a tap
const GESTURE_TAP_MS = 350;   // two/three-finger tap window

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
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
    this.settings = {};
    this.locked = false; // true while the smooth finish is shown

    this.W = 0;
    this.H = 0;
    this.view = { x: 0, y: 0, s: 1 };
    this.fitS = 1;
    this.pointers = new Map();
    this.action = null;
    this.gesture = null;
    this.undoStack = [];
    this.redoStack = [];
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
      lostpointercapture: (e) => { if (this.pointers.has(e.pointerId)) this.onUp(e, false); },
      wheel: (e) => this.onWheel(e),
      contextmenu: (e) => e.preventDefault(),
      gesturestart: (e) => e.preventDefault(),
      gesturechange: (e) => e.preventDefault(),
    };
    for (const [k, fn] of Object.entries(this.handlers)) v.addEventListener(k, fn, { passive: false });
    this.keyDown = (e) => this.onKey(e);
    window.addEventListener('keydown', this.keyDown);
  }

  destroy() {
    for (const [k, fn] of Object.entries(this.handlers)) this.viewport.removeEventListener(k, fn);
    window.removeEventListener('keydown', this.keyDown);
    this.undoStack = [];
    this.redoStack = [];
  }

  /** pageOpts.photo: the page came from a photo (lines pre-darkened, rougher). */
  setPage(pageCanvas, settings, pageOpts = {}) {
    const W = pageCanvas.width, H = pageCanvas.height;
    this.W = W;
    this.H = H;
    this.photo = !!pageOpts.photo;
    this.settings = { ...settings };
    this.pageData = pageCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
    this.gray = toGray(this.pageData);

    for (const c of [this.colorCanvas, this.lineCanvas]) { c.width = W; c.height = H; }
    this.smoothCanvas.width = 1;
    this.smoothCanvas.height = 1;
    this.cctx = this.colorCanvas.getContext('2d', { willReadFrequently: true });
    this.lctx = this.lineCanvas.getContext('2d');

    this.stage.style.width = W + 'px';
    this.stage.style.height = H + 'px';
    this.setLocked(false);
    this.updateLines();
    this.updateBarrier();
    this.undoStack = [];
    this.redoStack = [];
    this.emitHistory();
    this.fit();
  }

  setSettings(next) {
    const prev = this.settings;
    this.settings = { ...next };
    if (!this.W) return;
    if (prev.lineStrength !== next.lineStrength) this.updateLines();
    if (prev.threshold !== next.threshold || prev.gap !== next.gap) this.updateBarrier();
  }

  updateLines() {
    const out = new ImageData(this.W, this.H);
    const k = this.photo ? Math.max(1, this.settings.lineStrength / 2) : this.settings.lineStrength;
    makeLineImage(this.pageData, k, out);
    this.lctx.putImageData(out, 0, 0);
  }

  gap() {
    return (this.settings.gap ?? 1) + (this.photo ? 1 : 0);
  }

  updateBarrier() {
    this.barrier = makeBarrier(this.gray, this.W, this.H, this.settings.threshold, this.gap());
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
    if (total < open * 0.3) {
      // The drawing's frame has a gap, so the "margin" swallowed the picture.
      // Fall back to counting every open pixel.
      for (let i = 0; i < margin.length; i++) margin[i] = b[i];
      total = open;
    }
    this.skip = margin;
    this.colorableTotal = total;
  }

  fillOpts() {
    const gap = this.gap();
    return {
      maxHole: this.settings.fillNumbers ? Math.round(this.W * this.H * 0.00006 * (1 + 0.5 * gap)) : 0,
      bleed: gap + 2,
    };
  }

  /** Replace the paint layer with an image (saved progress). */
  loadPaint(source) {
    this.cctx.clearRect(0, 0, this.W, this.H);
    if (source) this.cctx.drawImage(source, 0, 0, this.W, this.H);
    this.undoStack = [];
    this.redoStack = [];
    this.emitHistory();
  }

  /** Fraction (0..1) of the colorable area that has paint. */
  progress() {
    if (!this.W || !this.colorableTotal) return 0;
    const d = this.cctx.getImageData(0, 0, this.W, this.H).data;
    const skip = this.skip;
    let painted = 0;
    for (let i = 0, p = 3; i < skip.length; i++, p += 4) if (!skip[i] && d[p] > 0) painted++;
    return painted / this.colorableTotal;
  }

  // ---------------------------------------------------------------- smooth finish

  /** Show the finished look: dividers between colored shapes hidden (or go back). */
  setSmooth(on) {
    if (on) {
      const c = finishedLook(this.colorCanvas, this.lineCanvas, this.barrier, this.gap() + 10);
      this.smoothCanvas.width = this.W;
      this.smoothCanvas.height = this.H;
      this.smoothCanvas.getContext('2d').drawImage(c, 0, 0);
      c.width = c.height = 0;
    } else {
      this.smoothCanvas.width = 1;
      this.smoothCanvas.height = 1;
    }
    this.setLocked(on);
  }

  setLocked(on) {
    this.locked = on;
    this.stage.classList.toggle('smooth', on);
  }

  // ---------------------------------------------------------------- view

  fit() {
    const r = this.viewport.getBoundingClientRect();
    if (!r.width || !this.W) return;
    const s = Math.min(r.width / this.W, r.height / this.H) * 0.94;
    this.fitS = s;
    this.view = { s, x: (r.width - this.W * s) / 2, y: (r.height - this.H * s) / 2 };
    this.applyView();
  }

  applyView() {
    const { x, y, s } = this.view;
    this.stage.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    this.cb.onZoom?.(s / this.fitS);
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
    // Buttons and banners layered over the canvas handle their own taps.
    if (e.target !== this.viewport && !this.stage.contains(e.target)) return;
    e.preventDefault();
    this.vrect = this.viewport.getBoundingClientRect();
    try { this.viewport.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

    if (e.pointerType === 'touch') {
      const touches = [...this.pointers.entries()].filter(([, p]) => p.type === 'touch');
      if (this.gesture?.type === 'pinch') {
        this.gesture.fingers = Math.max(this.gesture.fingers, touches.length);
        return;
      }
      if (touches.length >= 2) {
        this.action = null; // a pending tap becomes part of the gesture
        this.startPinch(touches[0][0], touches[1][0]);
        return;
      }
    }
    if (this.gesture || this.action) return;
    if (e.pointerType === 'mouse' && e.button !== 0) {
      this.gesture = { type: 'pan', id: e.pointerId, sx: e.clientX, sy: e.clientY, v: { ...this.view } };
      return;
    }
    const [ix, iy] = this.toImage(e.clientX, e.clientY);
    this.action = { id: e.pointerId, cx: e.clientX, cy: e.clientY, ix, iy, v: { ...this.view } };
  }

  onMove(e) {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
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
    if (Math.hypot(e.clientX - a.cx, e.clientY - a.cy) > TAP_SLOP) {
      // It's a drag, not a tap: move the page from where the finger started.
      this.action = null;
      this.gesture = { type: 'pan', id: e.pointerId, sx: a.cx, sy: a.cy, v: a.v };
      this.onMove(e);
    }
  }

  onUp(e, cancelled) {
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    if (g) {
      if (g.type === 'pinch' && g.ids.includes(e.pointerId)) {
        this.gesture = null;
        if (!cancelled && !g.moved && performance.now() - g.t0 < GESTURE_TAP_MS) {
          if (g.fingers >= 3) this.redo(); else this.undo();
          this.cb.onGestureTap?.(g.fingers >= 3 ? 'redo' : 'undo');
        }
        // Fingers left over from a pinch must not turn into a tap.
        this.pointers.clear();
      } else if (g.type === 'pan' && g.id === e.pointerId) {
        this.gesture = null;
      }
      return;
    }
    const a = this.action;
    if (!a || a.id !== e.pointerId) return;
    this.action = null;
    if (cancelled || this.locked) return;
    this.doFill(a.ix, a.iy);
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
    };
  }

  updatePinch() {
    const g = this.gesture;
    const a = this.pointers.get(g.ids[0]), b = this.pointers.get(g.ids[1]);
    if (!a || !b) return;
    const r = this.vrect;
    const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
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
   * Fill the shape at image coords (x, y) with the current color. Tapping a
   * shape that already has the current color clears it instead.
   */
  doFill(x, y) {
    const reg = regionAt(this.barrier, this.W, this.H, x, y, this.fillOpts());
    if (!reg) return false;
    const before = this.cctx.getImageData(reg.x, reg.y, reg.w, reg.h);
    const after = new ImageData(new Uint8ClampedArray(before.data), reg.w, reg.h);
    const [r, g, b] = hexToRgb(this.color);
    const d = after.data;

    const tx = Math.max(0, Math.min(reg.w - 1, Math.round(x) - reg.x));
    const ty = Math.max(0, Math.min(reg.h - 1, Math.round(y) - reg.y));
    const t = (ty * reg.w + tx) * 4;
    const erase = reg.mask[ty * reg.w + tx] && d[t + 3] === 255 && d[t] === r && d[t + 1] === g && d[t + 2] === b;

    for (let i = 0; i < reg.mask.length; i++) {
      if (!reg.mask[i]) continue;
      const o = i * 4;
      if (erase) { d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; }
      else { d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255; }
    }
    this.cctx.putImageData(after, reg.x, reg.y);
    this.pushUndo({ x: reg.x, y: reg.y, w: reg.w, h: reg.h, before });
    this.cb.onChange?.();
    if (!erase && reg.area > this.W * this.H * 0.2) this.cb.onLeak?.();
    return true;
  }

  clearPaint() {
    const before = this.cctx.getImageData(0, 0, this.W, this.H);
    this.cctx.clearRect(0, 0, this.W, this.H);
    this.pushUndo({ x: 0, y: 0, w: this.W, h: this.H, before });
    this.cb.onChange?.();
  }

  // ---------------------------------------------------------------- history

  pushUndo(entry) {
    this.undoStack.push(entry);
    this.redoStack = [];
    let total = this.undoStack.reduce((n, e) => n + e.before.data.length, 0);
    while (total > UNDO_BYTES && this.undoStack.length > 1) total -= this.undoStack.shift().before.data.length;
    this.emitHistory();
  }

  swap(from, to) {
    if (this.locked) return false;
    const e = from.pop();
    if (!e) return false;
    const cur = this.cctx.getImageData(e.x, e.y, e.w, e.h);
    this.cctx.putImageData(e.before, e.x, e.y);
    to.push({ ...e, before: cur });
    this.emitHistory();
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
  composite(width) {
    const s = width ? width / this.W : 1;
    const w = Math.round(this.W * s), h = Math.round(this.H * s);
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    if (this.locked && this.smoothCanvas.width === this.W) {
      ctx.drawImage(this.smoothCanvas, 0, 0, w, h);
      return c;
    }
    ctx.drawImage(this.colorCanvas, 0, 0, w, h);
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(this.lineCanvas, 0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    return c;
  }

  paintBlob() {
    return canvasToBlob(this.colorCanvas, 'image/png');
  }

  thumbBlob() {
    const c = makeCanvas(320, Math.round((this.H * 320) / this.W));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(this.colorCanvas, 0, 0, c.width, c.height);
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(this.lineCanvas, 0, 0, c.width, c.height);
    return canvasToBlob(c, 'image/jpeg', 0.8).finally(() => { c.width = 0; c.height = 0; });
  }
}
