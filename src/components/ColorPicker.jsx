// Color picker for plain coloring books: a box of markers to choose from,
// plus any color at all.

// A big marker set, a row per family, light to dark.
export const MARKER_ROWS = [
  ['#ffd6dc', '#ff9fb2', '#ff5c8a', '#e91e63', '#c2185b', '#8e0f3f'], // pinks
  ['#ffcdd2', '#ff8a80', '#f44336', '#d32f2f', '#b71c1c', '#7f1010'], // reds
  ['#ffe0b2', '#ffb74d', '#ff9800', '#f57c00', '#e65100', '#a33c00'], // oranges
  ['#fff9c4', '#fff176', '#ffeb3b', '#fdd835', '#fbc02d', '#c79a00'], // yellows
  ['#dcedc8', '#aed581', '#8bc34a', '#4caf50', '#2e7d32', '#1b4d20'], // greens
  ['#b2f5ea', '#4dd0c4', '#00bfa5', '#009688', '#00796b', '#004d40'], // teals
  ['#d6ecff', '#90caf9', '#42a5f5', '#1e88e5', '#1565c0', '#0d2f6b'], // blues
  ['#e8dcff', '#c5a3ff', '#9c6ade', '#7e57c2', '#5e35b1', '#3a1d78'], // purples
  ['#fde3cf', '#f4c7a3', '#e0a77a', '#c68653', '#8d5a36', '#5b3a24'], // skin and tan
  ['#efe4d6', '#c8a27a', '#a1724e', '#7b4f2f', '#5d3a1e', '#3e2614'], // browns
  ['#ffffff', '#e0e0e0', '#bdbdbd', '#8a8a8a', '#4f4f4f', '#1a1a1a'], // white, grays, black
];

/** The colors shown in the bar to start with (the box's classic markers). */
export const STARTER_COLORS = ['#f44336', '#ff9800', '#ffeb3b', '#4caf50', '#1e88e5', '#7e57c2',
  '#ff5c8a', '#00bfa5', '#8d5a36', '#f4c7a3', '#8a8a8a', '#1a1a1a'];

export default function ColorPicker({ color, onPick, onAny, onClose }) {
  const cur = (color || '').toLowerCase();
  return (
    <div className="color-picker-back" onClick={onClose}>
      <div className="color-picker" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Pick a color">
        <div className="color-picker-head">
          <b>Pick a color</b>
          <button className="pill" onClick={onClose}>Done</button>
        </div>
        <div className="marker-grid">
          {MARKER_ROWS.map((row, r) => row.map((c) => (
            <button key={`${r}-${c}`} className={`marker ${c === cur ? 'on' : ''}`} style={{ background: c }}
              onClick={() => onPick(c)} aria-label={c} />
          )))}
        </div>
        <button className="pill any-color" onClick={onAny}>
          <span className="rainbow" /> Any color…
        </button>
      </div>
    </div>
  );
}
