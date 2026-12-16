/**
 * "Smooth finish": paint over the divider lines and printed codes so the
 * finished picture shows only color. Every unpainted pixel within `radius`
 * px of paint takes the color of the nearest painted pixel (a multi-source
 * breadth-first search, i.e. a Voronoi fill). Pixels further away (page
 * margins, shapes left empty) stay white. The seams between neighbouring
 * colors are then softened with a small blur so edges aren't jagged.
 */
export function smoothPaint(paintCanvas, radius = 10) {
  const W = paintCanvas.width, H = paintCanvas.height, N = W * H;
  const src = paintCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;

  const owner = new Int32Array(N).fill(-1);
  const dist = new Uint8Array(N);
  const queue = new Int32Array(N);
  let qh = 0, qt = 0;
  for (let i = 0; i < N; i++) {
    if (src[i * 4 + 3] >= 128) { owner[i] = i; queue[qt++] = i; }
  }
  while (qh < qt) {
    const i = queue[qh++];
    const d = dist[i];
    if (d >= radius) continue;
    const x = i % W, o = owner[i];
    if (x > 0 && owner[i - 1] < 0) { owner[i - 1] = o; dist[i - 1] = d + 1; queue[qt++] = i - 1; }
    if (x < W - 1 && owner[i + 1] < 0) { owner[i + 1] = o; dist[i + 1] = d + 1; queue[qt++] = i + 1; }
    if (i >= W && owner[i - W] < 0) { owner[i - W] = o; dist[i - W] = d + 1; queue[qt++] = i - W; }
    if (i < N - W && owner[i + W] < 0) { owner[i + W] = o; dist[i + W] = d + 1; queue[qt++] = i + W; }
  }

  const out = new ImageData(W, H);
  const d = out.data;
  for (let i = 0; i < N; i++) {
    const o = owner[i], p = i * 4;
    if (o < 0) { d[p] = d[p + 1] = d[p + 2] = 255; }
    else {
      const s = o * 4, a = src[s + 3] / 255;
      // Partly transparent paint (soft marker edges) is shown over white.
      d[p] = src[s] * a + 255 * (1 - a);
      d[p + 1] = src[s + 1] * a + 255 * (1 - a);
      d[p + 2] = src[s + 2] * a + 255 * (1 - a);
    }
    d[p + 3] = 255;
  }

  // Soften only the filled-in seams (dist > 0), leaving painted areas crisp.
  const copy = new Uint8ClampedArray(d);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (dist[i] === 0 || owner[i] < 0) continue;
      let r = 0, g = 0, b = 0;
      for (let dy = -1; dy <= 1; dy++) {
        let p = ((y + dy) * W + x - 1) * 4;
        for (let dx = -1; dx <= 1; dx++, p += 4) { r += copy[p]; g += copy[p + 1]; b += copy[p + 2]; }
      }
      const p = i * 4;
      d[p] = r / 9; d[p + 1] = g / 9; d[p + 2] = b / 9;
    }
  }

  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  c.getContext('2d').putImageData(out, 0, 0);
  return c;
}
