// Sharp ink: the page's lines, outlines and numbers drawn as smooth shapes
// at the screen's own resolution, so they stay crisp at any zoom.
//
// The page itself (paint and lines) lives in fixed-size canvases that the
// browser enlarges when you zoom, which blurs and stair-steps every edge.
// Here the ink is kept as geometry instead:
//   - lines: the redrawn polylines (already smooth), stroked;
//   - kept print (solid black areas, small details, numbers left as
//     printed): outlined at sub-pixel precision (iso-contours of the ink's
//     soft edge), filled;
//   - unsure numbers: outlined from their full-resolution print;
//   - retyped numbers: text.
// It's drawn into one canvas the size of the screen, for the current view,
// a moment after the page stops moving.

/**
 * Closed outlines where `F` (w×h, values 0..255) crosses `iso`. The field
 * must be 0 along its border so every outline closes. Returns an array of
 * Float32Array [x0, y0, x1, y1, ...] in field coordinates (pixel centers at
 * integers). Holes come out as separate loops: fill them all together with
 * the 'evenodd' rule.
 */
export function isoLoops(F, w, h, iso = 127.5) {
  const nb = new Int32Array(w * h * 4).fill(-1); // two neighbours per edge point
  const link = (a, b) => {
    nb[a * 2 + (nb[a * 2] === -1 ? 0 : 1)] = b;
    nb[b * 2 + (nb[b * 2] === -1 ? 0 : 1)] = a;
  };
  const Hk = (x, y) => (y * w + x) * 2;     // edge point between (x,y) and (x+1,y)
  const Vk = (x, y) => (y * w + x) * 2 + 1; // edge point between (x,y) and (x,y+1)
  let any = false;
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const i = y * w + x;
      const tl = F[i], tr = F[i + 1], bl = F[i + w], br = F[i + w + 1];
      const c = (tl > iso ? 8 : 0) | (tr > iso ? 4 : 0) | (br > iso ? 2 : 0) | (bl > iso ? 1 : 0);
      if (c === 0 || c === 15) continue;
      any = true;
      const T = Hk(x, y), B = Hk(x, y + 1), L = Vk(x, y), R = Vk(x + 1, y);
      switch (c) {
        case 1: case 14: link(L, B); break;
        case 2: case 13: link(B, R); break;
        case 3: case 12: link(L, R); break;
        case 4: case 11: link(T, R); break;
        case 6: case 9: link(T, B); break;
        case 7: case 8: link(L, T); break;
        case 5: if ((tl + tr + bl + br) / 4 > iso) { link(L, T); link(R, B); } else { link(T, R); link(L, B); } break;
        case 10: if ((tl + tr + bl + br) / 4 > iso) { link(T, R); link(L, B); } else { link(L, T); link(R, B); } break;
        default: break;
      }
    }
  }
  if (!any) return [];
  const point = (k, out) => {
    const cell = k >> 1, x = cell % w, y = (cell / w) | 0;
    if (k & 1) { // vertical edge
      const a = F[cell], b = F[cell + w];
      out.push(x, y + (iso - a) / (b - a));
    } else {
      const a = F[cell], b = F[cell + 1];
      out.push(x + (iso - a) / (b - a), y);
    }
  };
  const seen = new Uint8Array(w * h * 2);
  const loops = [];
  for (let k = 0; k < w * h * 2; k++) {
    if (nb[k * 2] === -1 || seen[k]) continue;
    const pts = [];
    let prev = -1, cur = k;
    for (let guard = 0; guard < 1e6; guard++) {
      seen[cur] = 1;
      point(cur, pts);
      const a = nb[cur * 2], b = nb[cur * 2 + 1];
      const next = a !== prev ? a : b;
      if (next === -1 || next === k) break;
      prev = cur; cur = next;
      if (seen[cur]) break;
    }
    if (pts.length >= 6) loops.push(new Float32Array(pts));
  }
  return loops;
}

/** One light smoothing pass on a closed outline (takes off the grid's corners). */
function soften(p) {
  const n = p.length / 2;
  if (n < 4) return p;
  const o = new Float32Array(p.length);
  for (let i = 0; i < n; i++) {
    const a = ((i + n - 1) % n) * 2, b = i * 2, c = ((i + 1) % n) * 2;
    o[b] = (p[a] + 2 * p[b] + p[c]) / 4;
    o[b + 1] = (p[a + 1] + 2 * p[b + 1] + p[c + 1]) / 4;
  }
  return o;
}

function bbox(p) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < x0) x0 = p[i];
    if (p[i] > x1) x1 = p[i];
    if (p[i + 1] < y0) y0 = p[i + 1];
    if (p[i + 1] > y1) y1 = p[i + 1];
  }
  return { x0, y0, x1, y1 };
}

/**
 * Outlines of the kept print, as drawn on the clean page.
 *   alpha     Uint8Array W×H: ink coverage 0..255 of every kept pixel (0 elsewhere)
 *   regionAt  (i) => shape id of the number that pixel i belongs to, or -1
 * Each blob of ink is outlined on its own small patch (a whole page at once
 * would take too much memory). Returns [{ pts, box, pixel, region }]:
 * pixel = a kept pixel the outline runs along (to hide it with its number).
 */
export function markOutlines(alpha, W, H, regionAt) {
  const seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H > 4e6 ? 4e6 : W * H);
  const out = [];
  for (let s0 = 0; s0 < W * H; s0++) {
    if (seen[s0] || alpha[s0] <= 40) continue;
    // the blob (8-connected ink) and its box
    let sp = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
    const px = [];
    stack[sp++] = s0; seen[s0] = 1;
    while (sp) {
      const i = stack[--sp];
      px.push(i);
      const x = i % W, y = (i / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const j = yy * W + xx;
        if (!seen[j] && alpha[j] > 40 && sp < stack.length) { seen[j] = 1; stack[sp++] = j; }
      }
    }
    // its own field with a 1px empty border
    const w = x1 - x0 + 3, h = y1 - y0 + 3;
    const F = new Uint8Array(w * h);
    for (const i of px) F[((i / W | 0) - y0 + 1) * w + (i % W) - x0 + 1] = alpha[i];
    for (const raw of isoLoops(F, w, h)) {
      const pts = soften(raw);
      for (let i = 0; i < pts.length; i += 2) { pts[i] += x0 - 1; pts[i + 1] += y0 - 1; }
      let pixel = px[0];
      for (const i of px) if (alpha[i] > 127) { pixel = i; break; }
      out.push({ pts, box: bbox(pts), pixel, region: regionAt(pixel) });
    }
  }
  return out;
}

/** Outlines of a number's sharp print (a canvas whose alpha is the ink), in page coordinates. */
export function canvasOutlines(canvas, x, y, w, h) {
  const cw = canvas.width, ch = canvas.height;
  const a = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, cw, ch).data;
  const fw = cw + 2, fh = ch + 2;
  const F = new Uint8Array(fw * fh);
  for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) F[(j + 1) * fw + i + 1] = a[(j * cw + i) * 4 + 3];
  const sx = w / cw, sy = h / ch;
  return isoLoops(F, fw, fh).map((raw) => {
    const p = soften(raw);
    // pixel centers of the canvas sit at (i + 0.5) / cw of the box
    for (let i = 0; i < p.length; i += 2) { p[i] = x + (p[i] - 1 + 0.5) * sx; p[i + 1] = y + (p[i + 1] - 1 + 0.5) * sy; }
    return p;
  });
}

/**
 * The redrawn lines grouped by area, so only the groups in view are stroked.
 * Returns [{ box, polys: [[start, end], ...] }].
 */
export function lineTiles(trace, hidden, tile = 200) {
  const { coords: p, starts } = trace;
  const groups = new Map();
  for (let k = 0; k < starts.length - 1; k++) {
    const a = starts[k], b = starts[k + 1];
    if (b - a < 2 || (hidden && hidden.has(k))) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let j = a; j < b; j++) {
      const x = p[j * 2], y = p[j * 2 + 1];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const key = Math.floor((x0 + x1) / 2 / tile) * 4096 + Math.floor((y0 + y1) / 2 / tile);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { box: { x0, y0, x1, y1 }, polys: [] }));
    g.polys.push(a, b);
    g.box.x0 = Math.min(g.box.x0, x0); g.box.y0 = Math.min(g.box.y0, y0);
    g.box.x1 = Math.max(g.box.x1, x1); g.box.y1 = Math.max(g.box.y1, y1);
  }
  return [...groups.values()];
}

const meets = (b, v, pad) => b.x1 >= v.x0 - pad && b.x0 <= v.x1 + pad && b.y1 >= v.y0 - pad && b.y0 <= v.y1 + pad;

/**
 * Draw the ink for the view: ctx is already set so page coordinates map to
 * the screen. vis = visible page rectangle { x0, y0, x1, y1 }.
 *   marks: outlines to fill (already filtered for hiding), tone: CSS color
 */
export function drawInk(ctx, vis, { trace, tiles, marks, sharp, retyped, font, markTone, lineTone, segVis = null, scale = 1 }) {
  const pad = (trace?.width || 2) * 2;
  // kept print
  ctx.fillStyle = markTone;
  ctx.beginPath();
  for (const m of marks) {
    if (!meets(m.box, vis, pad)) continue;
    const p = m.pts;
    ctx.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
    ctx.closePath();
  }
  ctx.fill('evenodd');
  // lines
  if (trace && tiles) {
    const p = trace.coords;
    ctx.lineWidth = trace.width;
    // (round ends don't show on hair-thin lines, and they're slow to draw)
    ctx.lineCap = trace.width * scale < 2 ? 'butt' : 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = lineTone;
    for (const g of tiles) {
      if (!meets(g.box, vis, pad)) continue;
      // (area by area: one huge path takes far longer)
      ctx.beginPath();
      const q = g.polys;
      // a smooth curve through the midpoints, bending at each traced point
      const run = (a, b) => {
        ctx.moveTo(p[a * 2], p[a * 2 + 1]);
        if (b - a === 2) { ctx.lineTo(p[a * 2 + 2], p[a * 2 + 3]); return; }
        for (let j = a + 1; j < b - 1; j++) {
          ctx.quadraticCurveTo(p[j * 2], p[j * 2 + 1], (p[j * 2] + p[j * 2 + 2]) / 2, (p[j * 2 + 1] + p[j * 2 + 3]) / 2);
        }
        ctx.lineTo(p[(b - 1) * 2], p[(b - 1) * 2 + 1]);
      };
      for (let k = 0; k < q.length; k += 2) {
        const a = q[k], b = q[k + 1];
        if (!segVis) { run(a, b); continue; }
        // only the stretches still shown (segment j joins points j and j + 1)
        let j = a;
        while (j < b - 1) {
          while (j < b - 1 && !segVis[j]) j++;
          if (j >= b - 1) break;
          let e = j;
          while (e < b - 1 && segVis[e]) e++;
          run(j, e + 1);
          j = e;
        }
      }
      ctx.stroke();
    }
  }
  // unsure numbers, from their sharp print
  if (sharp?.length) {
    ctx.fillStyle = markTone;
    ctx.beginPath();
    for (const s of sharp) {
      if (!meets(s.box, vis, pad)) continue;
      for (const p of s.loops) {
        ctx.moveTo(p[0], p[1]);
        for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
        ctx.closePath();
      }
    }
    ctx.fill('evenodd');
  }
  // retyped numbers
  if (retyped?.length) {
    ctx.fillStyle = markTone;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    let size = 0;
    for (const t of retyped) {
      if (t.size * scale < 5) continue; // a speck on the screen: nothing to read
      if (t.x > vis.x1 + pad || t.y < vis.y0 - pad || t.x + t.size * 2 < vis.x0 - pad || t.y - t.size > vis.y1 + pad) continue;
      if (t.size !== size) { size = t.size; ctx.font = `bold ${size}px ${font}`; }
      ctx.fillText(t.code, t.x, t.y);
    }
  }
}
