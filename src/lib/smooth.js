/**
 * "Finished look": hide the divider lines between shapes you've colored,
 * while everything you haven't colored stays exactly as printed.
 *
 * Every line pixel is claimed by whichever side is closer, walking only
 * through line pixels:
 *   - closer to paint      -> takes the nearest paint color (the divider
 *                             disappears, colors meet edge to edge)
 *   - closer to uncolored  -> stays as printed, so uncolored shapes keep
 *                             their outline and their numbers
 * Painted pixels show the plain paint (the printed codes under fills are
 * hidden). The seams where two paint colors meet get a light blur.
 *
 * paintCanvas: the paint layer; lineCanvas: the printed page as displayed;
 * barrier: 1 = line pixel (same map fills use); radius: max px a color may
 * spread over a line; white: optional per-pixel 1 = "this shape is meant to
 * be white" (no printed number).
 */
export function finishedLook(paintCanvas, lineCanvas, barrier, radius = 12, white = null, opts = {}) {
  const W = paintCanvas.width, H = paintCanvas.height, N = W * H;
  const paint = paintCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  // Shapes without a printed number are meant to stay white: treat them as
  // painted white, so their dividers disappear too.
  // Only their open paper counts: the lines around them are settled below, so
  // a shape that still waits for its color keeps its whole outline next to them.
  const plain = white ? new Uint8Array(N) : null;
  if (white) {
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      if (white[i] && !barrier[i] && paint[p + 3] < 128) {
        paint[p] = paint[p + 1] = paint[p + 2] = 255; paint[p + 3] = 255; plain[i] = 1;
      }
    }
  }
  const line = lineCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;

  const INF = 65535;
  const distP = new Uint16Array(N).fill(INF);
  const distU = new Uint16Array(N).fill(INF);
  const owner = new Int32Array(N).fill(-1);
  const queue = new Int32Array(N);

  // Paint side: sources are painted pixels; spread through line pixels only.
  let qh = 0, qt = 0;
  for (let i = 0; i < N; i++) {
    if (paint[i * 4 + 3] >= 128) { distP[i] = 0; owner[i] = i; queue[qt++] = i; }
  }
  while (qh < qt) {
    const i = queue[qh++];
    const d = distP[i] + 1;
    if (d > radius) continue;
    const x = i % W;
    const visit = (j) => {
      if (barrier[j] && distP[j] === INF && paint[j * 4 + 3] < 128) {
        distP[j] = d; owner[j] = owner[i]; queue[qt++] = j;
      }
    };
    if (x > 0) visit(i - 1);
    if (x < W - 1) visit(i + 1);
    if (i >= W) visit(i - W);
    if (i < N - W) visit(i + W);
  }

  // Uncolored side: sources are open (non-line) pixels without paint.
  qh = 0; qt = 0;
  for (let i = 0; i < N; i++) {
    if (!barrier[i] && paint[i * 4 + 3] < 128) { distU[i] = 0; queue[qt++] = i; }
  }
  while (qh < qt) {
    const i = queue[qh++];
    const d = distU[i] + 1;
    if (d > radius) continue;
    const x = i % W;
    const visit = (j) => {
      if (barrier[j] && distU[j] === INF && paint[j * 4 + 3] < 128) { distU[j] = d; queue[qt++] = j; }
    };
    if (x > 0) visit(i - 1);
    if (x < W - 1) visit(i + 1);
    if (i >= W) visit(i - W);
    if (i < N - W) visit(i + W);
  }

  const out = new ImageData(W, H);
  const d = out.data;
  const seam = new Uint8Array(N);
  // opts.bare: also return the picture without its print (the print, drawn
  // sharp at screen resolution, goes over it), and where the print shows.
  const shows = opts.bare ? new Uint8Array(N) : null;
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    let src = -1;
    if (paint[p + 3] >= 128) src = i;
    else if (barrier[i] && distP[i] !== INF
      // Plain white yields the line to an uncolored shape; real paint takes its side.
      && (plain && plain[owner[i]] ? distU[i] === INF : distP[i] <= distU[i])) { src = owner[i]; seam[i] = 1; }

    if (src >= 0) {
      const s = src * 4, a = paint[s + 3] / 255;
      d[p] = paint[s] * a + 255 * (1 - a);
      d[p + 1] = paint[s + 1] * a + 255 * (1 - a);
      d[p + 2] = paint[s + 2] * a + 255 * (1 - a);
    } else {
      d[p] = line[p]; d[p + 1] = line[p + 1]; d[p + 2] = line[p + 2];
      if (shows) shows[i] = 1;
    }
    d[p + 3] = 255;
  }

  // Even out the replaced seams: each takes the color most of its neighbours
  // have, which removes the little notches and bumps left where lines met.
  for (let pass = 0; pass < 3; pass++) {
    const src = new Uint8ClampedArray(d);
    const keys = new Int32Array(9);
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (!seam[i]) continue;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          let q = ((y + dy) * W + x - 1) * 4;
          for (let dx = -1; dx <= 1; dx++, q += 4) keys[n++] = (src[q] << 16) | (src[q + 1] << 8) | src[q + 2];
        }
        let best = keys[4], bc = 0;
        for (let a = 0; a < 9; a++) {
          let c = 0;
          for (let b = 0; b < 9; b++) if (keys[b] === keys[a]) c++;
          if (c > bc) { bc = c; best = keys[a]; }
        }
        if (bc >= 5) {
          const p = i * 4;
          d[p] = best >> 16; d[p + 1] = (best >> 8) & 255; d[p + 2] = best & 255;
        }
      }
    }
  }

  // Soften the replaced seams so neighbouring colors meet smoothly.
  const copy = new Uint8ClampedArray(d);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (!seam[i]) continue;
      let r = 0, g = 0, b = 0;
      for (let dy = -1; dy <= 1; dy++) {
        let q = ((y + dy) * W + x - 1) * 4;
        for (let dx = -1; dx <= 1; dx++, q += 4) { r += copy[q]; g += copy[q + 1]; b += copy[q + 2]; }
      }
      const p = i * 4;
      d[p] = r / 9; d[p + 1] = g / 9; d[p + 2] = b / 9;
    }
  }

  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  c.getContext('2d').putImageData(out, 0, 0);
  if (shows) {
    for (let i = 0; i < N; i++) if (shows[i]) { const p = i * 4; d[p] = d[p + 1] = d[p + 2] = 255; }
    const b = document.createElement('canvas');
    b.width = W;
    b.height = H;
    b.getContext('2d').putImageData(out, 0, 0);
    c.bare = b;
    c.shows = shows;
  }
  return c;
}
