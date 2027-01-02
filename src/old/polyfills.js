// Parts of the browser that iOS 12's Safari doesn't have.
import 'core-js/stable';

const read = (blob, how) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r[how](blob);
});
if (!Blob.prototype.arrayBuffer) Blob.prototype.arrayBuffer = function arrayBuffer() { return read(this, 'readAsArrayBuffer'); };
if (!Blob.prototype.text) Blob.prototype.text = function text() { return read(this, 'readAsText'); };

// (enough for how the app uses it: the picture's size, drawing it, closing it)
if (!window.createImageBitmap) {
  window.createImageBitmap = async (blob) => {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      c.close = () => { c.width = c.height = 0; };
      return c;
    } finally { URL.revokeObjectURL(url); }
  };
}

// Sizes are looked at again whenever the window or the page changes.
if (!window.ResizeObserver) {
  const all = new Set();
  let due = false;
  const look = () => { due = false; for (const o of all) o.look(); };
  const soon = () => { if (!due) { due = true; requestAnimationFrame(look); } };
  window.ResizeObserver = class {
    constructor(fn) { this.fn = fn; this.seen = new Map(); all.add(this); }
    observe(el) { this.seen.set(el, ''); soon(); }
    unobserve(el) { this.seen.delete(el); }
    disconnect() { this.seen.clear(); all.delete(this); }
    look() {
      const list = [];
      for (const [el, was] of this.seen) {
        const r = el.getBoundingClientRect(), now = `${r.width}x${r.height}`;
        if (now !== was) { this.seen.set(el, now); list.push({ target: el, contentRect: r }); }
      }
      if (list.length) this.fn(list, this);
    }
  };
  for (const t of ['resize', 'orientationchange']) window.addEventListener(t, () => { soon(); setTimeout(soon, 400); });
  new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true });
}

// The workers are plain scripts in this version, never modules.
const PlainWorker = window.Worker;
window.Worker = function Worker(url) { return new PlainWorker(url); };
window.Worker.prototype = PlainWorker.prototype;

// Patterns take only the older kind of matrix here.
const setPattern = CanvasPattern.prototype.setTransform;
CanvasPattern.prototype.setTransform = function setTransform(m) {
  try { setPattern.call(this, m); } catch {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg').createSVGMatrix();
    for (const k of ['a', 'b', 'c', 'd', 'e', 'f']) s[k] = m[k];
    try { setPattern.call(this, s); } catch { /* the texture at its own size, then */ }
  }
};

/** Which way up a photo was taken (1 to 8), from its EXIF data. */
async function orientation(file) {
  const d = new DataView(await file.slice(0, 262144).arrayBuffer());
  if (d.byteLength < 12 || d.getUint16(0) !== 0xffd8) return 1;
  for (let p = 2; p + 10 < d.byteLength;) {
    const mark = d.getUint16(p), len = d.getUint16(p + 2);
    if (mark === 0xffe1 && d.getUint32(p + 4) === 0x45786966) {
      const t = p + 10, le = d.getUint16(t) === 0x4949, at = t + d.getUint32(t + 4, le), n = d.getUint16(at, le);
      for (let i = 0; i < n; i++) { const e = at + 2 + i * 12; if (d.getUint16(e, le) === 0x112) return d.getUint16(e + 8, le); }
      return 1;
    }
    if ((mark & 0xff00) !== 0xff00 || mark === 0xffda) return 1;
    p += 2 + len;
  }
  return 1;
}

// This Safari draws photos as the camera's sensor saw them, often sideways.
if (!('imageOrientation' in document.documentElement.style)) {
  window.__upright = async (file, c) => {
    const o = await orientation(file).catch(() => 1);
    if (!(o > 1 && o < 9)) return c;
    const w = c.width, h = c.height, out = document.createElement('canvas');
    out.width = o > 4 ? h : w;
    out.height = o > 4 ? w : h;
    const x = out.getContext('2d');
    x.setTransform(...[null, null, [-1, 0, 0, 1, w, 0], [-1, 0, 0, -1, w, h], [1, 0, 0, -1, 0, h], [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, h, 0], [0, -1, -1, 0, h, w], [0, -1, 1, 0, 0, w]][o]);
    x.drawImage(c, 0, 0);
    c.width = c.height = 0;
    return out;
  };
}
