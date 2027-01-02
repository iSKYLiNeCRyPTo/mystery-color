// Color by number pictures without their outlines: thin dark lines take the
// color beside them. Dark areas wider than a line (eyes, black shapes) stay.

/** Highest (or lowest) value within r pixels, along rows then columns. */
function spread(src, w, h, r, high) {
  const pick = high ? Math.max : Math.min;
  const mid = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    let v = src[i];
    for (let k = Math.max(-r, -x); k <= r && x + k < w; k++) v = pick(v, src[i + k]);
    mid[i] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    let v = mid[i];
    for (let k = Math.max(-r, -y); k <= r && y + k < h; k++) v = pick(v, mid[i + k * w]);
    out[i] = v;
  }
  return out;
}

/** d: RGBA, changed in place. */
export function removeLines(d, w, h) {
  const n = w * h, r = Math.max(2, Math.round(w / 300));
  const light = new Uint8Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 4) light[i] = d[o] * 0.299 + d[o + 1] * 0.587 + d[o + 2] * 0.114;
  // what the picture's lightness would be if everything as thin as a line was gone
  const without = spread(spread(light, w, h, r, true), w, h, r, false);
  const core = new Uint8Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const hi = Math.max(d[o], d[o + 1], d[o + 2]), lo = Math.min(d[o], d[o + 1], d[o + 2]);
    // (the saved picture gives a thin line the tint of what's beside it: one
    // that's much darker than its surroundings is a line whatever its tint)
    const gap = without[i] - light[i];
    if ((gap > 22 && hi < 135 && hi - lo < 60) || (gap > 50 && hi < 150)) core[i] = 1;
  }
  const near = spread(core, w, h, 1, true), wide = spread(core, w, h, 3, true);
  const line = new Uint8Array(n);
  for (let i = 0; i < n; i++) line[i] = near[i] || (wide[i] && without[i] - light[i] > 6) ? 1 : 0;
  // each line pixel takes the nearest color that isn't line
  const from = new Int32Array(n).fill(-1), queue = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) if (!line[i]) {
    const x = i % w;
    if ((x && line[i - 1]) || (x < w - 1 && line[i + 1]) || (i >= w && line[i - w]) || (i < n - w && line[i + w])) { from[i] = i; queue[tail++] = i; }
  }
  while (head < tail) {
    const i = queue[head++], x = i % w;
    const go = (j) => { if (line[j] && from[j] < 0) { from[j] = from[i]; queue[tail++] = j; } };
    if (x) go(i - 1);
    if (x < w - 1) go(i + 1);
    if (i >= w) go(i - w);
    if (i < n - w) go(i + w);
  }
  for (let i = 0; i < n; i++) if (line[i] && from[i] >= 0) { const o = i * 4, s = from[i] * 4; d[o] = d[s]; d[o + 1] = d[s + 1]; d[o + 2] = d[s + 2]; }
  // soften the new seams
  const src = new Uint8ClampedArray(d);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    if (!line[i]) continue;
    for (let q = 0; q < 3; q++) {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += src[((i + dy * w + dx) * 4) + q];
      d[i * 4 + q] = s / 9;
    }
  }
}
