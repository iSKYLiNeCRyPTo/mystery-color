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
  sampler.release = () => { canvas.width = canvas.height = 0; stripData = null; page.cleanup(); };
  return sampler;
}
