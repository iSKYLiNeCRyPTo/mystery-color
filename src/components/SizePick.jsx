import { SIZES } from '../lib/jigsaw.js';

/** How many pieces. onAuto: also offer to let the app choose by the picture. */
export default function SizePick({ onPick, onAuto }) {
  return (
    <>
      <div className="pz-sizes">
        {SIZES.map((n, k) => (
          <button key={n} className="kid-btn pz-size" onClick={(e) => { e.stopPropagation(); onPick(n); }} aria-label={`${n} pieces`}>
            <span className="pz-dots" aria-hidden style={{ '--n': k + 2 }}>{Array.from({ length: (k + 2) ** 2 }, (_, i) => <i key={i} />)}</span>
            <span className="kid-name">{n}</span>
          </button>
        ))}
      </div>
      {onAuto && <button className="pill" onClick={(e) => { e.stopPropagation(); onAuto(); }}>Pick for me</button>}
    </>
  );
}
