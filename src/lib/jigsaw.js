// Cutting a picture into jigsaw pieces: how many, and the shape of each.
// Everything here is worked out from (w, h, cols, rows, seed), so a saved
// puzzle only has to remember those.

export const SIZES = [24, 48, 100, 200, 300, 500]; // to choose from
const COUNTS = [100, 200, 300]; // what the app itself picks from

/** Repeatable random numbers 0..1. */
export function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Columns and rows for about `count` pieces that are close to square. */
export function gridFor(w, h, count) {
  let best = null;
  for (let cols = 4; cols <= 40; cols++) {
    for (let rows = 4; rows <= 40; rows++) {
      const off = Math.abs(cols * rows - count) / count;
      if (off > 0.05) continue;
      const cost = Math.abs(Math.log((w / cols) / (h / rows))) + 4 * off;
      if (!best || cost < best.cost) best = { cols, rows, cost };
    }
  }
  return { cols: best.cols, rows: best.rows };
}

/**
 * Share of pieces that would be one flat color (nothing to go by) when the
 * picture is cut into cols x rows. px: RGBA of a small copy, w x h.
 */
export function plainShare(px, w, h, cols, rows) {
  let plain = 0;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const x0 = Math.floor((c * w) / cols), x1 = Math.floor(((c + 1) * w) / cols);
    const y0 = Math.floor((r * h) / rows), y1 = Math.floor(((r + 1) * h) / rows);
    let n = 0, sr = 0, sg = 0, sb = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const o = (y * w + x) * 4; sr += px[o]; sg += px[o + 1]; sb += px[o + 2]; n++; }
    sr /= n; sg /= n; sb /= n;
    let far = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const o = (y * w + x) * 4;
      if (Math.abs(px[o] - sr) + Math.abs(px[o + 1] - sg) + Math.abs(px[o + 2] - sb) > 48) far++;
    }
    if (far < n * 0.06) plain++;
  }
  return plain / (cols * rows);
}

/**
 * 100, 200 or 300 pieces, by the picture: the most it can take before too
 * many pieces are one flat color.
 */
export function pickCount(px, w, h) {
  let count = COUNTS[0];
  for (const n of COUNTS.slice(1)) {
    const g = gridFor(w, h, n);
    if (plainShare(px, w, h, g.cols, g.rows) > (n === 300 ? 0.22 : 0.4)) break;
    count = n;
  }
  return count;
}

/** One cut from (0,0) to (1,0) with a knob in the middle: three curves, as 10 points. */
function cut(rnd) {
  const j = () => (rnd() - 0.5) * 0.07;
  const t = 0.092 + rnd() * 0.022, side = rnd() < 0.5 ? -1 : 1;
  const a = j(), b = j(), c = j() * 0.6, d = j() * 0.6, e = j();
  return [[0, 0], [0.2, a], [0.5 + b + d, -t + c], [0.5 - t + b, t + c],
    [0.5 - 2 * t + b - d, 3 * t + c], [0.5 + 2 * t + b - d, 3 * t + c], [0.5 + t + b, t + c],
    [0.5 + b + d, -t + c], [0.8, e], [1, 0]].map(([x, y]) => [x, y * side]);
}

/**
 * All the pieces: [{ id, col, row, x, y, edge, path }], x and y the corner of
 * the piece's cell, path its outline in picture pixels. `pad` is how far a
 * knob can reach out of the cell.
 */
export function cutPieces({ w, h, cols, rows, seed }) {
  const rnd = random(seed), pw = w / cols, ph = h / rows, size = Math.min(pw, ph);
  const across = [], down = []; // the cut under row r at column c; the cut right of column c at row r
  for (let r = 0; r < rows - 1; r++) across.push(Array.from({ length: cols }, (_, c) => cut(rnd).map(([x, y]) => [(c + x) * pw, (r + 1) * ph + y * size])));
  for (let c = 0; c < cols - 1; c++) down.push(Array.from({ length: rows }, (_, r) => cut(rnd).map(([x, y]) => [(c + 1) * pw + y * size, (r + x) * ph])));
  const pieces = [];
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    const x = col * pw, y = row * ph, path = new Path2D();
    path.moveTo(x, y);
    const along = (pts, back, tx, ty) => {
      if (!pts) { path.lineTo(tx, ty); return; }
      const p = back ? [...pts].reverse() : pts;
      for (let i = 1; i < 10; i += 3) path.bezierCurveTo(...p[i], ...p[i + 1], ...p[i + 2]);
    };
    along(across[row - 1]?.[col], false, x + pw, y);
    along(down[col]?.[row], false, x + pw, y + ph);
    along(across[row]?.[col], true, x, y + ph);
    along(down[col - 1]?.[row], true, x, y);
    path.closePath();
    pieces.push({ id: pieces.length, col, row, x, y, edge: !row || !col || row === rows - 1 || col === cols - 1, path });
  }
  return { pieces, pw, ph, pad: size * 0.34 };
}

/** Draw piece p of picture img at its own place, with a soft raised edge. px: one screen pixel, in picture pixels. */
export function drawPiece(ctx, img, p, cut, px = 1) {
  const { pw, ph, pad } = cut;
  ctx.save();
  ctx.clip(p.path);
  const x0 = Math.max(0, p.x - pad), y0 = Math.max(0, p.y - pad);
  const w = Math.min(img.width, p.x + pw + pad) - x0, h = Math.min(img.height, p.y + ph + pad) - y0;
  ctx.drawImage(img, x0, y0, w, h, x0, y0, w, h);
  ctx.lineWidth = 2.4 * px;
  ctx.translate(0.9 * px, 0.9 * px);
  ctx.strokeStyle = 'rgba(255,255,255,.5)';
  ctx.stroke(p.path);
  ctx.translate(-1.8 * px, -1.8 * px);
  ctx.strokeStyle = 'rgba(0,0,0,.38)';
  ctx.stroke(p.path);
  ctx.restore();
}
