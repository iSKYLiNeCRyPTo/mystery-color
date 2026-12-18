import { useEffect, useRef } from 'react';
import { nextSpot, regionCenter } from '../lib/nextspot.js';

// "7 left · Next" button for the picked color. A tap moves the page to the
// nearest spot still to color with it and rings it; tapping again goes on to
// the next one, round and round.
export default function SpotsLeft({ painter, statusRef, code, color, left }) {
  const seen = useRef(new Set());
  const last = useRef(null);

  // A new color starts a new round.
  useEffect(() => { seen.current = new Set(); last.current = null; }, [code]);

  if (code == null || !left) return null;

  const jump = () => {
    const an = painter?.analysis;
    if (!an) return;
    const from = last.current || painter.viewCenter();
    const r = nextSpot(an, statusRef.current, code, from, seen.current);
    if (r < 0) return;
    last.current = regionCenter(an, r);
    painter.focusRegion(r);
    painter.showHint([r], color);
  };

  return (
    <button className="spots-left" onClick={jump} title={`Show the next spot still to color with ${code}`}>
      <span className="spots-dot" style={{ background: color }} />
      <b>{left}</b> left
      <span className="spots-next">Next ›</span>
    </button>
  );
}
