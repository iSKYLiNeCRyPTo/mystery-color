import { COUNTS } from '../lib/jigsaw.js';

/** 100, 200 or 300 pieces. onAuto: also offer to let the app choose by the picture. */
export default function SizePick({ onPick, onAuto }) {
  return (
    <>
      <div className="kid-ask-row">
        {COUNTS.map((n) => (
          <button key={n} className="kid-btn pz-size" onClick={(e) => { e.stopPropagation(); onPick(n); }} aria-label={`${n} pieces`}>
            <span className="pz-dots" aria-hidden style={{ '--n': 2 + n / 100 }}>{Array.from({ length: (2 + n / 100) ** 2 }, (_, i) => <i key={i} />)}</span>
            <span className="kid-name">{n}</span>
          </button>
        ))}
      </div>
      {onAuto && <button className="pill" onClick={(e) => { e.stopPropagation(); onAuto(); }}>Pick for me</button>}
    </>
  );
}
