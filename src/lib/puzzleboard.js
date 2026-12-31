// The puzzle table: the board, the tray of pieces under it and the piece in
// hand. Nothing is drawn unless something changed, and a piece being dragged
// is moved by the browser alone, so it's easy on the battery.

import { cutPieces, drawPiece } from './jigsaw.js';

const MAX_ZOOM = 5;

export class PuzzleBoard {
  /**
   * els: { area, view, tray, inner, hand }; img: the picture; p: the puzzle.
   * cb: onChange(state) after every move, onZoom(zoomed), onDone().
   */
  constructor(els, img, p, cb) {
    Object.assign(this, els);
    this.img = img;
    this.cb = cb;
    this.ctx = this.view.getContext('2d');
    this.touches = new Map();
    this.items = new Map(); // tray pieces on screen: id -> canvas
    this.edgesOnly = false;
    this.off = [];
    const on = (el, type, fn, opt) => { el.addEventListener(type, fn, opt); this.off.push(() => el.removeEventListener(type, fn, opt)); };
    on(this.area, 'pointerdown', (e) => this.areaDown(e));
    on(this.tray, 'pointerdown', (e) => this.trayDown(e));
    on(this.tray, 'scroll', () => this.later('tray'), { passive: true });
    on(this.tray, 'wheel', (e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { this.tray.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
    on(this.area, 'wheel', (e) => { e.preventDefault(); const r = this.area.getBoundingClientRect(); this.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0022)); }, { passive: false });
    on(window, 'pointermove', (e) => this.move(e));
    on(window, 'pointerup', (e) => this.up(e, false));
    on(window, 'pointercancel', (e) => this.up(e, true));
    on(document, 'touchmove', (e) => { if (this.drag?.on) e.preventDefault(); }, { passive: false });
    this.start(p);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.area);
    this.ro.observe(this.tray);
  }

  destroy() {
    for (const f of this.off) f();
    this.ro.disconnect();
    cancelAnimationFrame(this.frame);
    this.gone = true;
    this.done.width = this.done.height = this.view.width = this.view.height = 0;
  }

  /** Lay out puzzle p (as saved, or freshly cut). */
  start(p) {
    this.p = p;
    this.cut = cutPieces(p);
    this.order = [...p.tray];
    this.loose = p.loose.map((l) => ({ ...l }));
    this.placed = new Set(p.placed);
    // the pieces in place, drawn once at the picture's own size
    this.done = this.done || document.createElement('canvas');
    this.done.width = p.w;
    this.done.height = p.h;
    this.dctx = this.done.getContext('2d');
    for (const id of this.placed) drawPiece(this.dctx, this.img, this.cut.pieces[id], this.cut);
    for (const c of this.items.values()) c.remove();
    this.items.clear();
    this.tray.scrollLeft = 0;
    if (this.vw) { this.fit(); this.layTray(); }
  }

  state() { return { tray: [...this.order], loose: this.loose.map((l) => ({ ...l })), placed: [...this.placed] }; }

  changed() {
    this.cb.onChange?.(this.state());
    if (this.placed.size === this.cut.pieces.length) this.cb.onDone?.();
  }

  // ---------------------------------------------------------------- view

  resize() {
    const r = this.area.getBoundingClientRect(), t = this.tray.getBoundingClientRect();
    if (!r.width || !r.height || this.gone) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), moved = r.width !== this.vw || r.height !== this.vh;
    this.dpr = dpr;
    this.vw = r.width;
    this.vh = r.height;
    if (moved) {
      this.view.width = Math.round(r.width * dpr);
      this.view.height = Math.round(r.height * dpr);
      this.fit();
    }
    if (t.height !== this.th || t.width !== this.tw) {
      this.th = t.height;
      this.tw = t.width;
      for (const c of this.items.values()) c.remove();
      this.items.clear();
    }
    this.layTray();
  }

  fit() {
    const { w, h } = this.p, m = 14;
    this.fitS = Math.min((this.vw - 2 * m) / w, (this.vh - 2 * m) / h);
    this.s = this.fitS;
    this.tx = (this.vw - w * this.s) / 2;
    this.ty = (this.vh - h * this.s) / 2;
    // the tablet was turned: pieces lying outside the table come back onto it
    for (const l of this.loose) this.keepOnTable(l);
    this.cb.onZoom?.(false);
    this.later('view');
  }

  /** Keep a loose piece within what the whole-board view shows. */
  keepOnTable(l) {
    const c = this.cut.pieces[l.id], { pw, ph } = this.cut, s = this.fitS;
    const ox = (this.vw / s - this.p.w) / 2, oy = (this.vh / s - this.p.h) / 2; // room around the board
    l.x = Math.max(-ox, Math.min(this.p.w + ox - pw, c.x + l.x)) - c.x;
    l.y = Math.max(-oy, Math.min(this.p.h + oy - ph, c.y + l.y)) - c.y;
  }

  zoomAt(cx, cy, f) {
    const s = Math.max(this.fitS, Math.min(this.fitS * MAX_ZOOM, this.s * f));
    this.tx = cx - ((cx - this.tx) * s) / this.s;
    this.ty = cy - ((cy - this.ty) * s) / this.s;
    this.s = s;
    this.clamp();
  }

  clamp() {
    // never further out than the whole table
    const k = this.s / this.fitS, x0 = (this.vw - this.p.w * this.fitS) / 2, y0 = (this.vh - this.p.h * this.fitS) / 2;
    this.tx = Math.min(x0 * k, Math.max(x0 * k - this.vw * (k - 1), this.tx));
    this.ty = Math.min(y0 * k, Math.max(y0 * k - this.vh * (k - 1), this.ty));
    this.cb.onZoom?.(k > 1.02);
    this.later('view');
  }

  later(what) {
    this.todo = { ...this.todo, [what]: true };
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const t = this.todo;
      this.todo = {};
      if (this.gone) return;
      if (t.view) this.drawView();
      if (t.tray) this.layTray();
    });
  }

  drawView() {
    const { ctx, s, dpr } = this, { w, h } = this.p;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.view.width, this.view.height);
    ctx.setTransform(s * dpr, 0, 0, s * dpr, this.tx * dpr, this.ty * dpr);
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#aeb3bd';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(this.done, 0, 0);
    const px = 1 / s;
    for (const l of this.loose) {
      const c = this.cut.pieces[l.id];
      ctx.save();
      ctx.translate(l.x, l.y);
      ctx.fillStyle = 'rgba(0,0,0,.35)';
      ctx.translate(1.5 * px, 2.5 * px);
      ctx.fill(c.path);
      ctx.translate(-1.5 * px, -2.5 * px);
      drawPiece(ctx, this.img, c, this.cut, px);
      ctx.restore();
    }
    if (this.flash !== undefined) {
      ctx.lineWidth = 3 * px;
      ctx.strokeStyle = '#fff';
      ctx.stroke(this.cut.pieces[this.flash].path);
    }
  }

  // ---------------------------------------------------------------- tray

  shown() { return this.edgesOnly ? this.order.filter((id) => this.cut.pieces[id].edge) : this.order; }

  setEdgesOnly(on) { this.edgesOnly = on; this.tray.scrollLeft = 0; this.layTray(); }

  /** Put the pieces in view in the tray (only those: there can be 300). */
  layTray() {
    if (!this.th) return;
    const list = this.shown(), slot = this.slot = Math.round(this.th * 0.92);
    this.inner.style.width = `${list.length * slot + 16}px`;
    const from = Math.max(0, Math.floor((this.tray.scrollLeft - slot) / slot)), to = Math.min(list.length, Math.ceil((this.tray.scrollLeft + this.tw + slot) / slot));
    const keep = new Set(list.slice(from, to));
    for (const [id, c] of this.items) if (!keep.has(id)) { c.remove(); this.items.delete(id); }
    for (let i = from; i < to; i++) {
      const id = list[i];
      let c = this.items.get(id);
      if (!c) {
        c = document.createElement('canvas');
        c.dataset.id = id;
        this.paintPiece(c, id, slot * 0.96);
        this.items.set(id, c);
        this.inner.appendChild(c);
      }
      c.style.transform = `translate(${8 + i * slot + slot * 0.02}px, ${(this.th - slot * 0.96) / 2}px)`;
      c.style.visibility = this.drag?.on && this.drag.id === id ? 'hidden' : '';
    }
  }

  /** Piece id alone on a canvas `size` points wide (its cell in the middle). */
  paintPiece(c, id, size, scale = 0) {
    const { pw, ph, pad } = this.cut, q = this.cut.pieces[id], dpr = this.dpr || 1;
    const s = scale || size / (Math.max(pw, ph) + 2 * pad), box = scale ? (Math.max(pw, ph) + 2 * pad) * s : size;
    c.width = c.height = Math.ceil(box * dpr);
    c.style.width = c.style.height = `${box}px`;
    const x = c.getContext('2d');
    x.setTransform(s * dpr, 0, 0, s * dpr, (box / 2 - (q.x + pw / 2) * s) * dpr, (box / 2 - (q.y + ph / 2) * s) * dpr);
    x.imageSmoothingQuality = 'high';
    drawPiece(x, this.img, q, this.cut, 1 / s);
    return box;
  }

  trayDown(e) {
    if (this.drag || (e.pointerType === 'mouse' && e.button)) return;
    const id = e.target.dataset?.id;
    if (id === undefined) return;
    // sideways scrolls the tray; pulled up, the piece comes out
    this.drag = { id: Number(id), pointer: e.pointerId, from: 'tray', x: e.clientX, y: e.clientY, type: e.pointerType, on: false };
  }

  // ---------------------------------------------------------------- hands

  toPicture(x, y) {
    const r = this.area.getBoundingClientRect();
    return [(x - r.left - this.tx) / this.s, (y - r.top - this.ty) / this.s];
  }

  looseAt(x, y) {
    const [ix, iy] = this.toPicture(x, y), { pw, ph } = this.cut;
    for (let i = this.loose.length - 1; i >= 0; i--) {
      const l = this.loose[i];
      if (this.ctx.isPointInPath(this.cut.pieces[l.id].path, ix - l.x, iy - l.y)) return i;
    }
    // small pieces are hard to hit: the nearest one under the fingertip
    let best = -1, bd = Math.max(Math.min(pw, ph) * 0.6, 20 / this.s);
    this.loose.forEach((l, i) => {
      const c = this.cut.pieces[l.id], d = Math.hypot(c.x + l.x + pw / 2 - ix, c.y + l.y + ph / 2 - iy);
      if (d < bd) { bd = d; best = i; }
    });
    return best;
  }

  areaDown(e) {
    if (e.pointerType === 'mouse' && e.button) return;
    if (this.drag) return; // a palm while a piece is in hand
    if (!this.touches.size) {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      const i = this.looseAt(e.clientX, e.clientY);
      if (i >= 0) {
        const [l] = this.loose.splice(i, 1);
        this.drag = { id: l.id, pointer: e.pointerId, from: 'table', back: l, type: e.pointerType, on: false };
        this.pickUp(e);
        this.later('view');
        return;
      }
    }
    this.touches.set(e.pointerId, [e.clientX, e.clientY]);
  }

  pickUp(e) {
    const d = this.drag;
    d.on = true;
    d.half = this.paintPiece(this.hand, d.id, 0, this.s) / 2;
    // with a finger the piece floats just above it, so it can be seen
    d.lift = d.type === 'touch' ? Math.min(d.half, 40) + 24 : 0;
    this.hand.style.display = 'block';
    this.carry(e);
    if (d.from === 'tray') this.layTray();
  }

  carry(e) {
    const d = this.drag;
    d.cx = e.clientX;
    d.cy = e.clientY - d.lift;
    this.hand.style.transform = `translate(${d.cx - d.half}px, ${d.cy - d.half}px)`;
  }

  move(e) {
    const d = this.drag;
    if (d && e.pointerId === d.pointer) {
      if (!d.on) {
        const dx = e.clientX - d.x, dy = e.clientY - d.y;
        if (dy < -8 && -dy > Math.abs(dx) * 0.6) this.pickUp(e);
        else if (d.type === 'mouse' && Math.hypot(dx, dy) > 8) this.pickUp(e);
        return;
      }
      this.carry(e);
      return;
    }
    const was = this.touches.get(e.pointerId);
    if (!was) return;
    const now = [e.clientX, e.clientY];
    if (this.touches.size === 1) {
      if (this.s > this.fitS * 1.001) { this.tx += now[0] - was[0]; this.ty += now[1] - was[1]; this.clamp(); }
    } else if (this.touches.size === 2) {
      const other = [...this.touches].find(([id]) => id !== e.pointerId)[1], r = this.area.getBoundingClientRect();
      const gap = (a) => Math.max(20, Math.hypot(a[0] - other[0], a[1] - other[1]));
      this.tx += (now[0] - was[0]) / 2;
      this.ty += (now[1] - was[1]) / 2;
      this.zoomAt((now[0] + other[0]) / 2 - r.left, (now[1] + other[1]) / 2 - r.top, gap(now) / gap(was));
    }
    this.touches.set(e.pointerId, now);
  }

  up(e, cancelled) {
    this.touches.delete(e.pointerId);
    const d = this.drag;
    if (!d || e.pointerId !== d.pointer) return;
    if (d.on && !cancelled) this.carry(e);
    this.drag = null;
    if (!d.on) return;
    this.hand.style.display = 'none';
    if (cancelled) {
      if (d.back) this.loose.push(d.back);
    } else this.drop(d, e);
    this.later('view');
    this.later('tray');
  }

  drop(d, e) {
    const c = this.cut.pieces[d.id], { pw, ph } = this.cut, size = Math.min(pw, ph);
    const t = this.tray.getBoundingClientRect();
    const takeOut = () => { if (d.from === 'tray') this.order.splice(this.order.indexOf(d.id), 1); };
    const [ix, iy] = this.toPicture(d.cx, d.cy), l = { id: d.id, x: ix - c.x - pw / 2, y: iy - c.y - ph / 2 };
    // close enough to its place: it clicks in
    if (Math.hypot(l.x, l.y) < Math.min(size * 0.7, Math.max(size * 0.4, 16 / this.s))) {
      takeOut();
      this.placed.add(d.id);
      drawPiece(this.dctx, this.img, c, this.cut);
      this.flash = d.id;
      clearTimeout(this.flashT);
      this.flashT = setTimeout(() => { this.flash = undefined; if (!this.gone) this.later('view'); }, 260);
    } else if (d.cy > t.top - 12) {
      // Back into the tray, where it was let go. It's where the piece is that
      // counts, not the finger: a piece floats above the fingertip, so for the
      // bottom row the finger is already over the tray.
      const list = this.shown().filter((id) => id !== d.id);
      const at = Math.max(0, Math.round((e.clientX - t.left + this.tray.scrollLeft - 8 - this.slot / 2) / this.slot));
      takeOut();
      if (at < list.length) this.order.splice(this.order.indexOf(list[at]), 0, d.id); else this.order.push(d.id);
    } else {
      takeOut();
      this.keepOnTable(l);
      this.loose.push(l);
    }
    this.changed();
  }

  /** Loose pieces go back in the tray. */
  tidy() {
    this.order.unshift(...this.loose.map((l) => l.id));
    this.loose = [];
    this.tray.scrollLeft = 0;
    this.later('view');
    this.later('tray');
    this.changed();
  }
}
