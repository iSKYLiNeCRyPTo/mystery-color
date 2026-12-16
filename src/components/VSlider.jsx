import { useRef } from 'react';

/** Procreate-style vertical slider. value/min/max; optional log scale. */
export default function VSlider({ value, min, max, log = false, onChange, label, format }) {
  const ref = useRef(null);
  const toT = (v) => (log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min));
  const fromT = (t) => (log ? min * Math.pow(max / min, t) : min + t * (max - min));

  const set = (clientY) => {
    const r = ref.current.getBoundingClientRect();
    const t = Math.min(1, Math.max(0, 1 - (clientY - r.top) / r.height));
    onChange(fromT(t));
  };

  const t = Math.min(1, Math.max(0, toT(value)));
  return (
    <div className="vslider-wrap" title={label}>
      <div
        ref={ref}
        className="vslider"
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); set(e.clientY); }}
        onPointerMove={(e) => { if (e.buttons || e.pointerType !== 'mouse') { if (e.currentTarget.hasPointerCapture(e.pointerId)) set(e.clientY); } }}
      >
        <div className="vslider-fill" style={{ height: `${t * 100}%` }} />
        <div className="vslider-knob" style={{ bottom: `calc(${t * 100}% - 9px)` }} />
      </div>
      <span className="vslider-label">{format ? format(value) : Math.round(value)}</span>
    </div>
  );
}
