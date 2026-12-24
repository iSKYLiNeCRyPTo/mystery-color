import { useRef, useState } from 'react';

/** An upright slider made for fingers and the pencil: drag anywhere on it. value: 0..1. */
export default function Dial({ label, value, onChange, onDone, preview }) {
  const track = useRef(null);
  const [live, setLive] = useState(null); // while dragging
  const v = live ?? value;
  const clamp = (x) => Math.min(1, Math.max(0, x));
  const at = (e) => { const r = track.current.getBoundingClientRect(); return clamp(1 - (e.clientY - r.top) / r.height); };
  const move = (e) => { const x = at(e); setLive(x); onChange(x); };
  const end = (e) => { if (live === null) return; const x = e.type === 'pointerup' ? at(e) : live; setLive(null); onDone(x); };
  const key = (e) => {
    const step = { ArrowUp: 0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowLeft: -0.05 }[e.key];
    if (!step) return;
    e.preventDefault();
    const x = clamp(v + step);
    onChange(x);
    onDone(x);
  };
  return (
    <div className="dial">
      <div ref={track} className="dial-track" role="slider" tabIndex={0} aria-label={label} aria-orientation="vertical" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v * 100)}
        onPointerDown={(e) => { e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ } move(e); }}
        onPointerMove={(e) => { if (live !== null) move(e); }} onPointerUp={end} onPointerCancel={end} onKeyDown={key}>
        <i style={{ height: `${v * 100}%` }} />
        <b style={{ bottom: `${v * 100}%` }} />
      </div>
      <span>{label}</span>
      {live !== null && <div className="dial-preview">{preview(v)}</div>}
    </div>
  );
}
