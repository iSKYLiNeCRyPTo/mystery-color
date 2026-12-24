// Runs the picture-to-page work off the main thread (see makepage.js).
import { pageMaker } from './makepage.js';

let make = null;
self.onmessage = (e) => {
  const { id, picture, options } = e.data;
  try {
    if (picture) make = pageMaker(picture);
    self.postMessage({ id, page: make(options) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
