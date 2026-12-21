// pdf.js is loaded on demand so the app still opens (and can show an error)
// if the PDF engine fails to load on a given browser.
let libPromise = null;
function loadPdfjs() {
  if (!libPromise) {
    libPromise = Promise.all([
      import('pdfjs-dist/legacy/build/pdf.mjs'),
      import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
    ]).then(([lib, worker]) => {
      lib.GlobalWorkerOptions.workerSrc = worker.default;
      return lib;
    });
    libPromise.catch(() => { libPromise = null; });
  }
  return libPromise;
}

const docs = new Map();

/** Where pdf.js's own files are served (public/pdfjs, next to the app). */
const assetUrl = (dir) => new URL(`pdfjs/${dir}`, document.baseURI).href;

/**
 * Open a PDF stored as a Blob without reading the whole file into memory:
 * pdf.js asks for byte ranges and we answer with blob slices. This keeps
 * 200MB+ scanned coloring books usable on an iPad.
 */
export function openPdf(key, blob) {
  if (docs.has(key)) return docs.get(key);
  const p = (async () => {
    const pdfjs = await loadPdfjs();
    const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 1 << 16)).arrayBuffer());
    const transport = new pdfjs.PDFDataRangeTransport(blob.size, head);
    transport.requestDataRange = (begin, end) => {
      blob.slice(begin, end).arrayBuffer().then(
        (buf) => transport.onDataRange(begin, new Uint8Array(buf)),
        (err) => console.error('PDF range read failed', err),
      );
    };
    const task = pdfjs.getDocument({
      range: transport,
      length: blob.size,
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 1 << 20,
      isEvalSupported: false,
      // Decoders for JPEG 2000 and JBIG2 scans (some books are made of
      // them: without these their pages come out blank white), color
      // profiles and the standard fonts.
      wasmUrl: assetUrl('wasm/'),
      iccUrl: assetUrl('iccs/'),
      standardFontDataUrl: assetUrl('standard_fonts/'),
    });
    return task.promise;
  })();
  docs.set(key, p);
  p.catch(() => docs.delete(key));
  return p;
}

export function closePdf(key) {
  const p = docs.get(key);
  if (p) {
    docs.delete(key);
    p.then((d) => d.destroy()).catch(() => {});
  }
}

/** Render page `n` (1-based) to a new canvas whose long edge is `longEdge` px. */
export async function renderPdfPage(doc, n, longEdge) {
  const page = await doc.getPage(n);
  try {
    const vp1 = page.getViewport({ scale: 1 });
    const scale = longEdge / Math.max(vp1.width, vp1.height);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return canvas;
  } finally {
    page.cleanup();
  }
}

/**
 * Render part of a page: the rectangle (shares of the page) at the given
 * long edge for the whole page, without drawing the rest.
 */
export async function renderPdfRegion(doc, n, rect, longEdge) {
  const page = await doc.getPage(n);
  try {
    const vp1 = page.getViewport({ scale: 1 });
    const scale = longEdge / Math.max(vp1.width, vp1.height);
    const vp = page.getViewport({ scale });
    const x = Math.floor(rect.x * vp.width), y = Math.floor(rect.y * vp.height);
    const w = Math.ceil(rect.w * vp.width), h = Math.ceil(rect.h * vp.height);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    await page.render({ canvasContext: ctx, viewport: vp, transform: [1, 0, 0, 1, -x, -y] }).promise;
    return canvas;
  } finally {
    page.cleanup();
  }
}

/**
 * Sharper crops for reading the small printed codes. Renders the page at a
 * higher scale one horizontal strip at a time (keeps each canvas well under
 * iPad's size limit) and returns grayscale crops of working-res rectangles.
 */
export async function makeHiResSampler(doc, n, workW, workH, longEdge = 7000) {
  const page = await doc.getPage(n);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = longEdge / Math.max(vp1.width, vp1.height);
  const vp = page.getViewport({ scale });
  const R = vp.width / workW;
  const fullW = Math.round(vp.width), fullH = Math.round(vp.height);
  const STRIP = 1400, OVERLAP = 160;
  const canvas = document.createElement('canvas');
  canvas.width = fullW;
  canvas.height = STRIP;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let stripY = -1, stripData = null;

  async function loadStrip(y0) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, fullW, STRIP);
    await page.render({ canvasContext: ctx, viewport: vp, transform: [1, 0, 0, 1, 0, -y0] }).promise;
    stripData = ctx.getImageData(0, 0, fullW, STRIP).data;
    stripY = y0;
  }

  const sampler = async (x, y, w, h) => {
    const hx = Math.max(0, Math.floor(x * R)), hy = Math.max(0, Math.floor(y * R));
    const hw = Math.min(fullW - hx, Math.ceil(w * R)), hh = Math.min(fullH - hy, Math.ceil(h * R));
    if (stripY < 0 || hy < stripY || hy + hh > stripY + STRIP) {
      await loadStrip(Math.max(0, Math.min(fullH - STRIP, hy - OVERLAP)));
    }
    const out = new Uint8Array(hw * hh);
    for (let yy = 0; yy < hh; yy++) {
      const row = (hy - stripY + yy) * fullW;
      for (let xx = 0; xx < hw; xx++) {
        const p = (row + hx + xx) * 4;
        out[yy * hw + xx] = (stripData[p] * 77 + stripData[p + 1] * 150 + stripData[p + 2] * 29) >> 8;
      }
    }
    return { data: out, w: hw, h: hh };
  };
  sampler.R = R; // sharp pixels per working pixel
  sampler.release = () => { canvas.width = canvas.height = 0; stripData = null; page.cleanup(); };
  return sampler;
}

/**
 * Quick facts about a page for sorting by difficulty: how many colors its
 * key has (read from a full-size render of just the bottom strip), whether
 * it's a coloring page at all (answer pages are full color), and a thumbnail.
 */
export async function scanPdfPage(doc, n, { detectLegend, colorfulShare, makeThumb, findKeyPalette, distinctColors }) {
  const page = await doc.getPage(n);
  try {
    const vp1 = page.getViewport({ scale: 1 });
    // small render: thumbnail + colorfulness
    const ts = 420 / Math.max(vp1.width, vp1.height);
    const tvp = page.getViewport({ scale: ts });
    const t = document.createElement('canvas');
    t.width = Math.round(tvp.width); t.height = Math.round(tvp.height);
    const tctx = t.getContext('2d', { willReadFrequently: true });
    tctx.fillStyle = '#fff'; tctx.fillRect(0, 0, t.width, t.height);
    await page.render({ canvasContext: tctx, viewport: tvp }).promise;
    const tdata = tctx.getImageData(0, 0, t.width, t.height);
    const colorful = colorfulShare(tdata);
    // A coloring page is mostly white paper; a cover or a picture isn't.
    let white = 0;
    for (let i = 0; i < tdata.data.length; i += 4) {
      if (Math.min(tdata.data[i], tdata.data[i + 1], tdata.data[i + 2]) > 215) white++;
    }
    const whiteShare = white / (tdata.data.length / 4);
    const thumb = await makeThumb(t, 300);
    t.width = t.height = 0;

    // a pixel (grid) page is gray all over with its lines and numbers, so it
    // gets a lower bar on paper; it still needs a key to count
    const grid = gridLike(tdata);
    const paperOk = whiteShare > 0.6 || (whiteShare > 0.2 && grid);
    let colors = 0, lineShare = 0;
    if (colorful < 0.05 && paperOk) {
      const s = 2800 / Math.max(vp1.width, vp1.height);
      const vp = page.getViewport({ scale: s });
      const fullH = Math.round(vp.height), top = Math.floor(fullH * 0.85);
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = fullH - top;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp, transform: [1, 0, 0, 1, 0, -top] }).promise;
      const strip = ctx.getImageData(0, 0, c.width, c.height);
      const found = detectLegend(strip, false, { top, height: fullH });
      colors = found.length;
      c.width = c.height = 0;
      // no key along the bottom (or only a name stamped in one ink): look at
      // the whole page, for a key down its side or set higher up
      if (findKeyPalette && (colors < 3 || (colors < 6 && distinctColors(found) < 3))) {
        const s2 = 1800 / Math.max(vp1.width, vp1.height);
        const vp2 = page.getViewport({ scale: s2 });
        const f = document.createElement('canvas');
        f.width = Math.round(vp2.width); f.height = Math.round(vp2.height);
        const fctx = f.getContext('2d', { willReadFrequently: true });
        fctx.fillStyle = '#fff'; fctx.fillRect(0, 0, f.width, f.height);
        await page.render({ canvasContext: fctx, viewport: vp2 }).promise;
        colors = findKeyPalette(fctx.getImageData(0, 0, f.width, f.height)).pal.length;
        f.width = f.height = 0;
      }
      // A coloring page has dense line art right above its key (a title or
      // text page doesn't).
      let lines = 0, total = 0;
      const yEnd = Math.floor(fullH * 0.92) - top;
      for (let y = 0; y < yEnd; y += 2) {
        for (let x = Math.floor(strip.width * 0.1); x < strip.width * 0.9; x += 2) {
          const p = (y * strip.width + x) * 4;
          if ((strip.data[p] + strip.data[p + 1] + strip.data[p + 2]) / 3 < 240) lines++;
          total++;
        }
      }
      lineShare = total ? lines / total : 0;
      c.width = c.height = 0;
    }
    // drawing: a line-art page (no color key needed): what a plain coloring book is made of
    // (judged on the whole page: a plain coloring page has no key strip)
    const drawing = colorful < 0.05 && whiteShare > 0.6 && whiteShare < 0.995;
    return { colors, coloring: colorful < 0.05 && paperOk && colors >= 3 && (lineShare > 0.06 || grid), drawing, thumb, g: 1, e: frameEdges(tdata) };
  } finally {
    page.cleanup();
  }
}

/**
 * A page covered by a fine grid of lines (a pixel color-by-number): many
 * long, evenly spaced dark rows and columns.
 */
function gridLike(img) {
  const { width: W, height: H, data } = img;
  const dk = (x, y) => { const i = (y * W + x) * 4; return data[i] + data[i + 1] + data[i + 2] < 450; };
  const lines = (n, m, at) => {
    let c = 0;
    for (let a = Math.floor(n * 0.1); a < n * 0.9; a++) {
      let d = 0, t = 0;
      for (let b = Math.floor(m * 0.15); b < m * 0.8; b += 2) { t++; if (at(a, b)) d++; }
      if (d > t * 0.6) c++;
    }
    return c;
  };
  const rows = lines(H, W, (y, x) => dk(x, y)), cols = lines(W, H, (x, y) => dk(x, y));
  return rows > H * 0.08 && cols > W * 0.08;
}

/**
 * Which sides of the page have a frame line running along them: bits
 * 1 left, 2 right, 4 top, 8 bottom. A picture printed across two pages has
 * its frame on the outer sides only (the left page has no line on its
 * right side, and the right page none on its left).
 */
export function frameEdges(img) {
  const { width: W, height: H, data } = img;
  const dark = (x, y) => { const i = (y * W + x) * 4; return data[i] + data[i + 1] + data[i + 2] < 420; };
  const col = (x0, x1) => {
    for (let x = x0; x < x1; x++) {
      let d = 0, t = 0;
      for (let y = Math.floor(H * 0.12); y < H * 0.78; y++) { t++; if (dark(x, y) || (x + 1 < W && dark(x + 1, y))) d++; }
      if (d > t * 0.8) return true;
    }
    return false;
  };
  const row = (y0, y1) => {
    for (let y = y0; y < y1; y++) {
      let d = 0, t = 0;
      for (let x = Math.floor(W * 0.12); x < W * 0.88; x++) { t++; if (dark(x, y) || (y + 1 < H && dark(x, y + 1))) d++; }
      if (d > t * 0.8) return true;
    }
    return false;
  };
  const mx = Math.ceil(W * 0.12), my = Math.ceil(H * 0.12);
  return (col(0, mx) ? 1 : 0) | (col(W - mx, W) ? 2 : 0) | (row(0, my) ? 4 : 0) | (row(Math.floor(H * 0.7), H - 1) ? 8 : 0);
}

/**
 * Two pages drawn as one (a picture printed across them): side by side
 * ('h') or one above the other ('v'), the whole at longEdge on its long
 * side. Returns { canvas, cut } where cut is where the second page starts
 * (x for 'h', y for 'v').
 */
export async function renderPdfSpread(doc, n, dir, longEdge) {
  const a = await doc.getPage(n), b = await doc.getPage(n + 1);
  try {
    const va = a.getViewport({ scale: 1 }), vb = b.getViewport({ scale: 1 });
    // both pages at the same scale, matched on the shared side
    const sb = dir === 'h' ? va.height / vb.height : va.width / vb.width;
    const wholeW = dir === 'h' ? va.width + vb.width * sb : va.width;
    const wholeH = dir === 'h' ? va.height : va.height + vb.height * sb;
    const scale = longEdge / Math.max(wholeW, wholeH);
    const pa = a.getViewport({ scale }), pb = b.getViewport({ scale: scale * sb });
    const canvas = document.createElement('canvas');
    const cut = dir === 'h' ? Math.round(pa.width) : Math.round(pa.height);
    canvas.width = dir === 'h' ? cut + Math.round(pb.width) : Math.round(pa.width);
    canvas.height = dir === 'h' ? Math.round(pa.height) : cut + Math.round(pb.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    // each page on its own canvas first (a page render paints over everything)
    const one = async (page, vp) => {
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: x, viewport: vp }).promise;
      return c;
    };
    const ca = await one(a, pa);
    ctx.drawImage(ca, 0, 0);
    ca.width = ca.height = 0;
    const cb = await one(b, pb);
    // (a pixel of overlap, so there's no white hairline between the pages)
    const o = 1;
    if (dir === 'h') ctx.drawImage(cb, cut - o, 0); else ctx.drawImage(cb, 0, cut - o);
    cb.width = cb.height = 0;
    stitchSeam(ctx, canvas.width, canvas.height, cut, dir);
    return { canvas, cut };
  } finally {
    a.cleanup(); b.cleanup();
  }
}

/**
 * Where two pages meet, a line that runs across from one into the other
 * can have a little white gap (the edge of each page). Bridge it: where
 * there's ink just before the seam and just after it, fill in between.
 */
function stitchSeam(ctx, W, H, cut, dir) {
  const reach = Math.max(3, Math.round(Math.max(W, H) * 0.003));
  const x0 = dir === 'h' ? Math.max(0, cut - reach) : 0, y0 = dir === 'h' ? 0 : Math.max(0, cut - reach);
  const w = dir === 'h' ? Math.min(W - x0, 2 * reach) : W, h = dir === 'h' ? H : Math.min(H - y0, 2 * reach);
  const img = ctx.getImageData(x0, y0, w, h), d = img.data;
  const lum = (i) => (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  const across = dir === 'h' ? w : h, along = dir === 'h' ? h : w;
  const at = (a, k) => (dir === 'h' ? (a * w + k) : (k * w + a)) * 4;
  for (let a = 0; a < along; a++) {
    // darkest pixel on each side of the seam
    let li = -1, lv = 256, ri = -1, rv = 256;
    for (let k = 0; k < across / 2; k++) { const v = lum(at(a, k)); if (v < lv) { lv = v; li = k; } }
    for (let k = Math.floor(across / 2); k < across; k++) { const v = lum(at(a, k)); if (v < rv) { rv = v; ri = k; } }
    if (lv > 140 || rv > 140) continue;
    const v = Math.max(lv, rv);
    for (let k = li + 1; k < ri; k++) {
      const i = at(a, k);
      if (lum(i) > v) { d[i] = d[i + 1] = d[i + 2] = v; }
    }
  }
  ctx.putImageData(img, x0, y0);
}
