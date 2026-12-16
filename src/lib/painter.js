import { regionAt } from './fill.js';
import { makeLineImage, makeBarrier, toGray, hexToRgb, rgbToHex, canvasToBlob } from './imageproc.js';

const UNDO_BYTES = 220 * 1024 * 1024;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function clampRect(r, W, H) {
  if (!r) return null;
  const x0 = Math.max(0, Math.floor(r.x0)), y0 = Math.max(0, Math.floor(r.y0));
  const x1 = Math.min(W, Math.ceil(r.x1)), y1 = Math.min(H, Math.ceil(r.y1));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function unionRect(a, b) {
  if (!a) return { ...b };
  return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}

/**
 * The drawing engine. Owns the paint layer, the line layer (drawn with
 * mix-blend-mode: multiply on top) and all pointer handling:
 *   pen / mouse / single finger  -> current tool
 *   two fingers                  -> pinch zoom + pan (cancels a started stroke)
 *   wheel / ctrl+wheel / space   -> pan & zoom on desktop
 */
export class Painter {
  constructor(viewport, stage, colorCanvas, lineCanvas, callbacks = {}) {
    this.viewport = viewport;
    this.stage = stage;
    this.colorCanvas = colorCanvas;
    this.lineCanvas = lineCanvas;
    this.cb = callbacks;

    this.tool = 'fill';
    this.color = '#c0392b';
    this.size = 16;
    this.opacity = 1;
    this.inside = true;
    this.settings = {};

    this.W = 0;
    this.H = 0;
    this.view = { x: 0, y: 0, s: 1 };
    this.fitS = 1;
    this.pointers = new Map();
    this.action = null;
    this.gesture = null;
    this.space = false;
    this.dirty = null;
    this.raf = 0;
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
    this.keyUp = (e) => { if (e.code === 'Space') this.space = false; };
    window.addEventListener('keydown', this.keyDown);
    window.addEventListener('keyup', this.keyUp);
  }

  destroy() {
    for (const [k, fn] of Object.entries(this.handlers)) this.viewport.removeEventListener(k, fn);
    window.removeEventListener('keydown', this.keyDown);
    window.removeEventListener('keyup', this.keyUp);
    cancelAnimationFrame(this.raf);
    for (const c of [this.backup, this.strokeC, this.maskC]) if (c) { c.width = 0; c.height = 0; }
    this.undoStack = [];
    this.redoStack = [];
  }

  /**
   * pageOpts.photo: page came from a photo. Its lines were already deepened at
   * import, so they are drawn lighter here and fills close one extra pixel of
   * line gaps (photographed lines are rougher than scanned ones).
   */
  setPage(pageCanvas, settings, pageOpts = {}) {
    const W = pageCanvas.width, H = pageCanvas.height;
    this.photo = !!pageOpts.photo;
    this.W = W;
    this.H = H;
    this.settings = { ...settings };
    this.pageData = pageCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
    this.gray = toGray(this.pageData);

    for (const c of [this.colorCanvas, this.lineCanvas]) { c.width = W; c.height = H; }
    this.cctx = this.colorCanvas.getContext('2d', { willReadFrequently: true });
    this.lctx = this.lineCanvas.getContext('2d');
    this.backup = makeCanvas(W, H);
    this.bctx = this.backup.getContext('2d', { willReadFrequently: true });
    this.strokeC = makeCanvas(W, H);
    this.sctx = this.strokeC.getContext('2d');
    this.maskC = makeCanvas(W, H);
    this.mctx = this.maskC.getContext('2d');

    this.stage.style.width = W + 'px';
    this.stage.style.height = H + 'px';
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

  updateBarrier() {
    this.barrier = makeBarrier(this.gray, this.W, this.H, this.settings.threshold, this.gap());
  }

  gap() {
    return (this.settings.gap ?? 1) + (this.photo ? 1 : 0);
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
    return Math.min(Math.max(s, this.fitS * 0.5), Math.max(8, this.fitS * 2));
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
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.code === 'Space') { this.space = true; e.preventDefault(); return; }
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo(); else this.undo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); this.redo(); return; }
    if (mod) return;
    const map = { g: 'fill', f: 'fill', b: 'brush', e: 'eraser', i: 'picker', h: 'hand' };
    const k = e.key.toLowerCase();
    if (map[k]) this.cb.onToolKey?.(map[k]);
    if (k === '[') this.cb.onSizeKey?.(-1);
    if (k === ']') this.cb.onSizeKey?.(1);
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
    e.preventDefault();
    this.vrect = this.viewport.getBoundingClientRect();
    try { this.viewport.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

    if (e.pointerType === 'pen') this.cb.onPen?.();

    const touches = [...this.pointers.entries()].filter(([, p]) => p.type === 'touch');
    if (e.pointerType === 'touch' && touches.length >= 2) {
      this.cancelAction();
      this.startPinch(touches[0][0], touches[1][0]);
      return;
    }
    if (this.gesture) return;

    const pan = this.tool === 'hand' || this.space || e.button === 1 || e.button === 2 ||
      (e.pointerType === 'touch' && this.settings.fingerPans);
    if (pan) {
      this.gesture = { type: 'pan', id: e.pointerId, sx: e.clientX, sy: e.clientY, v: { ...this.view } };
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.action) return;
    this.beginAction(e);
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
    if (a.type === 'tap') {
      if (Math.hypot(e.clientX - a.cx, e.clientY - a.cy) > 12) a.moved = true;
      return;
    }
    if (a.type === 'stroke') {
      const list = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
      const events = list.length ? list : [e];
      for (const ev of events) {
        const [ix, iy] = this.toImage(ev.clientX, ev.clientY);
        const pr = ev.pressure || 0.5;
        this.drawSeg(a.last.x, a.last.y, ix, iy, pr);
        a.last = { x: ix, y: iy };
      }
      this.schedule();
    }
  }

  onUp(e, cancelled) {
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    if (g) {
      if ((g.type === 'pinch' && g.ids.includes(e.pointerId)) || (g.type === 'pan' && g.id === e.pointerId)) {
        this.gesture = null;
        // A finger left over from a pinch should not start drawing.
        for (const [id] of this.pointers) this.pointers.delete(id);
      }
      return;
    }
    const a = this.action;
    if (!a || a.id !== e.pointerId) return;
    if (a.type === 'tap') {
      this.action = null;
      if (cancelled || a.moved) return;
      if (this.tool === 'fill') this.doFill(a.ix, a.iy);
      else if (this.tool === 'picker') this.doPick(a.ix, a.iy);
      return;
    }
    if (a.type === 'stroke') {
      if (cancelled) { this.cancelAction(); return; }
      this.flush();
      this.commitStroke();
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
    };
  }

  updatePinch() {
    const g = this.gesture;
    const a = this.pointers.get(g.ids[0]), b = this.pointers.get(g.ids[1]);
    if (!a || !b) return;
    const r = this.vrect;
    const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const s = this.clampScale(g.v.s * (d / g.d0));
    const ix = (g.m0.x - r.left - g.v.x) / g.v.s;
    const iy = (g.m0.y - r.top - g.v.y) / g.v.s;
    this.view = { s, x: m.x - r.left - ix * s, y: m.y - r.top - iy * s };
    this.applyView();
  }

  // ---------------------------------------------------------------- tools

  beginAction(e) {
    const [ix, iy] = this.toImage(e.clientX, e.clientY);
    if (this.tool === 'fill' || this.tool === 'picker') {
      this.action = { type: 'tap', id: e.pointerId, cx: e.clientX, cy: e.clientY, ix, iy, moved: false };
      return;
    }
    if (this.tool !== 'brush' && this.tool !== 'eraser') return;

    this.bctx.globalCompositeOperation = 'copy';
    this.bctx.drawImage(this.colorCanvas, 0, 0);
    this.bctx.globalCompositeOperation = 'source-over';

    let mask = null;
    if (this.inside) {
      const reg = regionAt(this.barrier, this.W, this.H, ix, iy, this.fillOpts());
      if (reg) {
        this.mctx.clearRect(0, 0, this.W, this.H);
        const img = new ImageData(reg.w, reg.h);
        for (let i = 0; i < reg.mask.length; i++) if (reg.mask[i]) img.data[i * 4 + 3] = 255;
        this.mctx.putImageData(img, reg.x, reg.y);
        mask = reg;
      }
    }
    this.action = {
      type: 'stroke',
      id: e.pointerId,
      erase: this.tool === 'eraser',
      pen: e.pointerType === 'pen',
      last: { x: ix, y: iy },
      bbox: null,
      mask,
    };
    this.drawSeg(ix, iy, ix, iy, e.pressure || 0.5);
    this.schedule();
  }

  drawSeg(x0, y0, x1, y1, pressure) {
    const a = this.action;
    const w = Math.max(0.75, this.size * (a.pen ? 0.25 + 0.75 * Math.min(1, pressure) : 1));
    const ctx = this.sctx;
    ctx.fillStyle = ctx.strokeStyle = a.erase ? '#000' : this.color;
    if (x0 === x1 && y0 === y1) {
      ctx.beginPath();
      ctx.arc(x0, y0, w / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    const r = w / 2 + 2;
    const rect = { x0: Math.min(x0, x1) - r, y0: Math.min(y0, y1) - r, x1: Math.max(x0, x1) + r, y1: Math.max(y0, y1) + r };
    this.dirty = unionRect(this.dirty, rect);
    a.bbox = unionRect(a.bbox, rect);
  }

  schedule() {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.flush());
  }

  /** Recompose the changed area: paint = backup (+/-) stroke * opacity. */
  flush() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    const a = this.action;
    if (!a || a.type !== 'stroke') return;
    const r = clampRect(this.dirty, this.W, this.H);
    this.dirty = null;
    if (!r) return;
    if (a.mask) {
      this.sctx.globalCompositeOperation = 'destination-in';
      this.sctx.drawImage(this.maskC, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
      this.sctx.globalCompositeOperation = 'source-over';
    }
    const c = this.cctx;
    c.clearRect(r.x, r.y, r.w, r.h);
    c.drawImage(this.backup, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    c.globalAlpha = this.opacity;
    c.globalCompositeOperation = a.erase ? 'destination-out' : 'source-over';
    c.drawImage(this.strokeC, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
  }

  commitStroke() {
    const a = this.action;
    this.action = null;
    const r = clampRect(a.bbox, this.W, this.H);
    if (!r) return;
    const before = this.bctx.getImageData(r.x, r.y, r.w, r.h);
    this.sctx.clearRect(r.x, r.y, r.w, r.h);
    this.pushUndo({ ...r, before });
    this.cb.onChange?.();
  }

  cancelAction() {
    const a = this.action;
    this.action = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.dirty = null;
    if (a && a.type === 'stroke') {
      const r = clampRect(a.bbox, this.W, this.H);
      if (r) {
        this.cctx.clearRect(r.x, r.y, r.w, r.h);
        this.cctx.drawImage(this.backup, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
        this.sctx.clearRect(r.x, r.y, r.w, r.h);
      }
    }
  }

  /** Tap-to-fill the region at image coords (x, y). Returns true if painted. */
  doFill(x, y) {
    const reg = regionAt(this.barrier, this.W, this.H, x, y, this.fillOpts());
    if (!reg) return false;
    const before = this.cctx.getImageData(reg.x, reg.y, reg.w, reg.h);
    const after = new ImageData(new Uint8ClampedArray(before.data), reg.w, reg.h);
    const [r, g, b] = hexToRgb(this.color);
    const d = after.data;
    for (let i = 0; i < reg.mask.length; i++) {
      if (!reg.mask[i]) continue;
      const o = i * 4;
      d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255;
    }
    this.cctx.putImageData(after, reg.x, reg.y);
    this.pushUndo({ x: reg.x, y: reg.y, w: reg.w, h: reg.h, before });
    this.cb.onChange?.();
    if (reg.area > this.W * this.H * 0.2) this.cb.onLeak?.();
    return true;
  }

  /** Pick a color from the paint, or from the printed page (e.g. a key swatch). */
  doPick(x, y) {
    x = Math.max(0, Math.min(this.W - 1, Math.round(x)));
    y = Math.max(0, Math.min(this.H - 1, Math.round(y)));
    const p = this.cctx.getImageData(x, y, 1, 1).data;
    let hex;
    if (p[3] > 20) hex = rgbToHex(p[0], p[1], p[2]);
    else {
      const i = (y * this.W + x) * 4, d = this.pageData.data;
      hex = rgbToHex(d[i], d[i + 1], d[i + 2]);
    }
    this.cb.onPick?.(hex);
  }

  clearPaint() {
    const before = this.cctx.getImageData(0, 0, this.W, this.H);
    this.cctx.clearRect(0, 0, this.W, this.H);
    this.pushUndo({ x: 0, y: 0, w: this.W, h: this.H, before });
    this.cb.onChange?.();
  }

  // ---------------------------------------------------------------- history

  entryBytes(e) { return e.before.data.length; }

  pushUndo(entry) {
    this.undoStack.push(entry);
    this.redoStack = [];
    let total = this.undoStack.reduce((n, e) => n + this.entryBytes(e), 0);
    while (total > UNDO_BYTES && this.undoStack.length > 1) total -= this.entryBytes(this.undoStack.shift());
    this.emitHistory();
  }

  undo() {
    if (this.action) return;
    const e = this.undoStack.pop();
    if (!e) return;
    const cur = this.cctx.getImageData(e.x, e.y, e.w, e.h);
    this.cctx.putImageData(e.before, e.x, e.y);
    this.redoStack.push({ ...e, before: cur });
    this.emitHistory();
    this.cb.onChange?.();
  }

  redo() {
    if (this.action) return;
    const e = this.redoStack.pop();
    if (!e) return;
    const cur = this.cctx.getImageData(e.x, e.y, e.w, e.h);
    this.cctx.putImageData(e.before, e.x, e.y);
    this.undoStack.push({ ...e, before: cur });
    this.emitHistory();
    this.cb.onChange?.();
  }

  emitHistory() {
    this.cb.onHistory?.({ canUndo: this.undoStack.length > 0, canRedo: this.redoStack.length > 0 });
  }

  // ---------------------------------------------------------------- output

  composite(width) {
    const s = width ? width / this.W : 1;
    const w = Math.round(this.W * s), h = Math.round(this.H * s);
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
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
    const c = this.composite(320);
    return canvasToBlob(c, 'image/jpeg', 0.8).finally(() => { c.width = 0; c.height = 0; });
  }
}
