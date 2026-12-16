// Region filling on a "barrier" bitmap (1 = line pixel, 0 = open paper).

/**
 * Scanline flood fill. Fills pixels where block[i] === 0 and out[i] === 0,
 * writing `mark` into out. Returns { count, minX, minY, maxX, maxY }.
 */
export function floodFill(block, out, w, h, sx, sy, mark = 1) {
  let minX = sx, maxX = sx, minY = sy, maxY = sy, count = 0;
  const stack = [sx, sy];
  while (stack.length) {
    const y = stack.pop();
    const x = stack.pop();
    const row = y * w;
    if (block[row + x] !== 0 || out[row + x] !== 0) continue;
    let lx = x;
    while (lx > 0 && block[row + lx - 1] === 0 && out[row + lx - 1] === 0) lx--;
    let rx = x;
    while (rx < w - 1 && block[row + rx + 1] === 0 && out[row + rx + 1] === 0) rx++;
    for (let k = lx; k <= rx; k++) out[row + k] = mark;
    count += rx - lx + 1;
    if (lx < minX) minX = lx;
    if (rx > maxX) maxX = rx;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    for (let ny = y - 1; ny <= y + 1; ny += 2) {
      if (ny < 0 || ny >= h) continue;
      const nrow = ny * w;
      let inSpan = false;
      for (let k = lx; k <= rx; k++) {
        const free = block[nrow + k] === 0 && out[nrow + k] === 0;
        if (free && !inSpan) { stack.push(k, ny); inSpan = true; }
        else if (!free) inSpan = false;
      }
    }
  }
  return { count, minX, minY, maxX, maxY };
}

/** Find an open (non-line) pixel near (x, y), or null. */
function nearestOpen(block, w, h, x, y, radius) {
  if (block[y * w + x] === 0) return [x, y];
  for (let r = 1; r <= radius; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (block[ny * w + nx] === 0) return [nx, ny];
      }
    }
  }
  return null;
}

let scratch = null;

/**
 * Compute the fillable region under (x, y).
 * opts: { maxHole, bleed }
 *   maxHole – enclosed islands up to this many pixels are swallowed (the
 *             printed codes like "7" or "B" sit inside regions as islands)
 *   bleed   – how far the fill grows underneath the line pixels, so there
 *             is no white halo between paint and line
 * Returns { x, y, w, h, mask: Uint8Array(w*h) } or null.
 */
export function regionAt(block, W, H, x, y, opts = {}) {
  const maxHole = opts.maxHole ?? 0;
  const bleed = opts.bleed ?? 2;
  const sliverMax = opts.sliverMax ?? 0;     // tiny paper slivers next to the shape get filled too
  const sliverReach = opts.sliverReach ?? 0; // how far across a line a sliver may be
  const protect = opts.protect;              // (x, y) => true if that spot is a real numbered shape
  x = Math.max(0, Math.min(W - 1, Math.round(x)));
  y = Math.max(0, Math.min(H - 1, Math.round(y)));
  const start = nearestOpen(block, W, H, x, y, 6);
  if (!start) return null;

  if (!scratch || scratch.length !== W * H) scratch = new Uint8Array(W * H);
  const R = scratch;
  const info = floodFill(block, R, W, H, start[0], start[1], 1);

  // Local box around the region, padded for the bleed.
  const pad = bleed + 1 + (sliverMax > 0 ? sliverReach + 12 : 0);
  const bx0 = Math.max(0, info.minX - pad);
  const by0 = Math.max(0, info.minY - pad);
  const bx1 = Math.min(W - 1, info.maxX + pad);
  const by1 = Math.min(H - 1, info.maxY + pad);
  const bw = bx1 - bx0 + 1;
  const bh = by1 - by0 + 1;

  const mask = new Uint8Array(bw * bh);
  for (let yy = 0; yy < bh; yy++) {
    const src = (by0 + yy) * W + bx0;
    const dst = yy * bw;
    for (let xx = 0; xx < bw; xx++) {
      if (R[src + xx]) { mask[dst + xx] = 1; R[src + xx] = 0; } // copy + clear scratch
    }
  }

  // Swallow small enclosed islands (the printed codes).
  if (maxHole > 0) {
    const outside = new Uint8Array(bw * bh);
    const seed = (xx, yy) => {
      const i = yy * bw + xx;
      if (mask[i] === 0 && outside[i] === 0) floodFill(mask, outside, bw, bh, xx, yy, 1);
    };
    for (let xx = 0; xx < bw; xx++) { seed(xx, 0); seed(xx, bh - 1); }
    for (let yy = 0; yy < bh; yy++) { seed(0, yy); seed(bw - 1, yy); }
    // Everything not region and not outside is a hole. Label and measure.
    const blockLocal = new Uint8Array(bw * bh);
    for (let i = 0; i < blockLocal.length; i++) blockLocal[i] = mask[i] | outside[i];
    const label = new Int32Array(bw * bh);
    let next = 2;
    const small = [];
    for (let i = 0; i < label.length; i++) {
      if (blockLocal[i] === 0 && label[i] === 0) {
        const r = floodFill(blockLocal, label, bw, bh, i % bw, (i / bw) | 0, next);
        if (r.count <= maxHole) small.push(next);
        next++;
      }
    }
    if (small.length) {
      const keep = new Set(small);
      for (let i = 0; i < label.length; i++) if (label[i] > 1 && keep.has(label[i])) mask[i] = 1;
    }
  }

  // Swallow tiny slivers of paper that sit right across a line from the
  // shape (they appear where several lines meet and would stay white).
  if (sliverMax > 0) {
    const n = bw * bh;
    let near = mask.slice();
    for (let pass = 0; pass < sliverReach; pass++) {
      const prev = near.slice();
      for (let i = 0; i < n; i++) {
        if (prev[i]) continue;
        const xx = i % bw;
        if ((xx > 0 && prev[i - 1]) || (xx < bw - 1 && prev[i + 1]) || (i >= bw && prev[i - bw]) || (i < n - bw && prev[i + bw])) near[i] = 1;
      }
    }
    const blk = new Uint8Array(n);
    for (let yy = 0; yy < bh; yy++) for (let xx = 0; xx < bw; xx++) {
      const i = yy * bw + xx;
      blk[i] = mask[i] || block[(by0 + yy) * W + bx0 + xx] ? 1 : 0;
    }
    const lab = new Int32Array(n);
    const take = [0];
    let next = 1;
    for (let i = 0; i < n; i++) {
      if (blk[i] || lab[i]) continue;
      const sx = i % bw, sy = (i / bw) | 0;
      const r = floodFill(blk, lab, bw, bh, sx, sy, next);
      const edge = r.minX === 0 || r.minY === 0 || r.maxX === bw - 1 || r.maxY === bh - 1;
      take.push(!edge && r.count <= sliverMax && !(protect && protect(bx0 + sx, by0 + sy)) ? 1 : 0);
      next++;
    }
    const adj = new Uint8Array(next);
    for (let i = 0; i < n; i++) if (lab[i] && near[i]) adj[lab[i]] = 1;
    for (let i = 0; i < n; i++) { const l = lab[i]; if (l && take[l] && adj[l]) mask[i] = 1; }
    near = null;
  }

  // Bleed: grow into line pixels only (never into neighbouring regions).
  for (let pass = 0; pass < bleed; pass++) {
    const prev = mask.slice();
    for (let yy = 0; yy < bh; yy++) {
      for (let xx = 0; xx < bw; xx++) {
        const i = yy * bw + xx;
        if (prev[i]) continue;
        if (!block[(by0 + yy) * W + bx0 + xx]) continue;
        if ((xx > 0 && prev[i - 1]) || (xx < bw - 1 && prev[i + 1]) ||
            (yy > 0 && prev[i - bw]) || (yy < bh - 1 && prev[i + bw])) mask[i] = 1;
      }
    }
  }

  return { x: bx0, y: by0, w: bw, h: bh, mask, area: info.count };
}
