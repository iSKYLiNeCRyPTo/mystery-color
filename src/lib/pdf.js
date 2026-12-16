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
