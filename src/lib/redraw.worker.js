// Runs the page redraw (crop + line tracing) off the main thread.
import { prepare } from './redraw.js';

self.onmessage = (e) => {
  const { id, job } = e.data;
  try {
    const result = prepare(job);
    const t = result.trace;
    self.postMessage({ id, result }, [t.coords.buffer, t.starts.buffer, t.keep.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
