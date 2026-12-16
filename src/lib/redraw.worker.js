// Runs the page redraw (crop + line tracing) off the main thread. A job can
// also come as the raw page (for getting the next page ready ahead of time):
// the cleaning and key finding then run here too, exactly as the page does.
import { prepare } from './redraw.js';
import { cleanScan, toGray } from './imageproc.js';
import { keyTop } from './key.js';

function jobFromRaw({ data, W, H, threshold, gap, lift = null }) {
  const pageData = new ImageData(new Uint8ClampedArray(data), W, H);
  const gray = toGray(cleanScan(pageData));
  return { gray, print: toGray(pageData), W, H, threshold, gap, legendTop: keyTop(pageData, false), scale: Math.max(W, H) / 2800, lift };
}

self.onmessage = (e) => {
  const { id, job, raw } = e.data;
  try {
    const result = prepare(raw ? jobFromRaw(raw) : job);
    const t = result.trace;
    self.postMessage({ id, result }, [t.coords.buffer, t.starts.buffer, t.keep.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
