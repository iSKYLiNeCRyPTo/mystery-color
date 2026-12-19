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

/** Ready-made color sets for coloring books. */
export const PALETTE_SETS = [
  { name: 'Rainbow', colors: STARTER_COLORS },
  { name: 'Pastel', colors: ['#ffb3c7', '#ffd6a5', '#fdffb6', '#caffbf', '#9bf6ff', '#a0c4ff', '#bdb2ff', '#ffc6ff', '#f1e3d3', '#d4c1ec', '#b8e0d2', '#fbe7c6'] },
  { name: 'Cozy autumn', colors: ['#9c3d1f', '#c8582a', '#e08a3c', '#f2b950', '#e9d29a', '#7a8b3a', '#4f6b3a', '#6b3e26', '#a36a43', '#d8b48a', '#8c2f39', '#3d2b1f'] },
  { name: 'Candy', colors: ['#ff4f9a', '#ff8fc7', '#ffc2e2', '#b07cff', '#7ad7ff', '#5ef2c4', '#fff27a', '#ffb35c', '#ff6b6b', '#ffffff', '#c9a0ff', '#8ef08e'] },
  { name: 'Winter', colors: ['#0b2545', '#13315c', '#1e5f9e', '#5aa9e6', '#a8dadc', '#e0f4ff', '#ffffff', '#c0c8d2', '#8d99ae', '#b5172f', '#2d6a4f', '#f1c453'] },
  { name: 'Ocean', colors: ['#03045e', '#0077b6', '#00b4d8', '#90e0ef', '#caf0f8', '#2a9d8f', '#76c893', '#f4a261', '#e9c46a', '#ffb4a2', '#ff7f50', '#f8f1e5'] },
  { name: 'Skin & hair', colors: ['#fde3cf', '#f6c9a8', '#e8b08a', '#c98d64', '#a0694a', '#6e4630', '#3e2a20', '#f5d06a', '#c4772d', '#7a3b1d', '#2b1d16', '#b6b6b6'] },
  { name: 'Forest', colors: ['#1b4332', '#2d6a4f', '#40916c', '#74c69d', '#b7e4c7', '#d8f3dc', '#6f4e37', '#a47148', '#e0c097', '#f2e8cf', '#bc4749', '#f4a259'] },
];

export default function ColorPicker({ color, onPick, onAny, onClose, onSet }) {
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
        {onSet && (
          <>
            <b className="set-title">Color sets</b>
            <div className="color-sets">
              {PALETTE_SETS.map((set) => (
                <button key={set.name} className="color-set" onClick={() => onSet(set.colors)}>
                  <span className="set-strip">{set.colors.slice(0, 8).map((c) => <i key={c} style={{ background: c }} />)}</span>
                  <span>{set.name}</span>
                </button>
              ))}
            </div>
          </>
        )}
        <button className="pill any-color" onClick={onAny}>
          <span className="rainbow" /> Any color…
        </button>
      </div>
    </div>
  );
}
