// Find the next shape still to color with the picked code.
//
// status: codeStatus() result. Shapes whose number was read with confidence
// come first; shapes read with less confidence come after them, so a jump
// never lands on a doubtful spot while sure ones are left.
// from: [x, y] image point to start near (the last spot, or the view center).
// seen: Set of region ids already visited in this round; it is cleared when
// every spot has been visited, so the jumps go round again.
export function nextSpot(an, status, code, from, seen) {
  const list = status?.remaining?.get(code);
  if (!an || !list || !list.length) return -1;
  const sure = status.sure;
  const open = list.filter((r) => an.regions[r] && !seen.has(r));
  if (!open.length) {
    seen.clear();
    return nextSpot(an, status, code, from, seen);
  }
  const sureOpen = sure ? open.filter((r) => sure[r]) : open;
  const pool = sureOpen.length ? sureOpen : open;
  const [fx, fy] = from || [0, 0];
  let best = -1, bd = Infinity;
  for (const r of pool) {
    const R = an.regions[r];
    const d = Math.hypot((R.x0 + R.x1) / 2 - fx, (R.y0 + R.y1) / 2 - fy);
    if (d < bd) { bd = d; best = r; }
  }
  if (best >= 0) seen.add(best);
  return best;
}

/** Center of a region, as an image point. */
export function regionCenter(an, r) {
  const R = an?.regions[r];
  return R ? [(R.x0 + R.x1) / 2, (R.y0 + R.y1) / 2] : null;
}
