import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';

// Shows the whole page as uploaded, key and all, and lets the person drag a
// box around the color key. onPick gets the box in page pixels.
export default function KeyPicker({ pageData, onPick, onCancel, busy }) {
  const canvasRef = useRef(null);
  const wrapRef = useRef(null);
  const [box, setBox] = useState(null); // in page pixels
  const [zoomBottom, setZoomBottom] = useState(true);
  const dragRef = useRef(null);

  // The part of the page on screen: the bottom third first, where keys
  // usually are, so the swatches are big enough to box; or the whole page.
  const W = pageData.width, H = pageData.height;
  const view = zoomBottom ? { y: Math.round(H * 0.66), h: H - Math.round(H * 0.66) } : { y: 0, h: H };

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const scale = Math.min(1, 1400 / W);
    c.width = Math.round(W * scale);
    c.height = Math.round(view.h * scale);
    const src = document.createElement('canvas');
    src.width = W; src.height = view.h;
    src.getContext('2d').putImageData(pageData, 0, -view.y);
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, c.width, c.height);
    src.width = src.height = 0;
  }, [pageData, W, view.y, view.h]);

  const toPage = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * W;
    const y = view.y + Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * view.h;
    return { x, y };
  };
  const down = (e) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const p = toPage(e);
    dragRef.current = p;
    setBox({ x: p.x, y: p.y, w: 0, h: 0 });
  };
  const move = (e) => {
    const a = dragRef.current;
    if (!a) return;
    const p = toPage(e);
    setBox({ x: Math.min(a.x, p.x), y: Math.min(a.y, p.y), w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y) });
  };
  const up = () => { dragRef.current = null; };

  const ok = box && box.w > W * 0.03 && box.h > H * 0.004;
  const pct = (v, of) => `${(v / of) * 100}%`;

  return (
    <div className="keypick">
      <div className="keypick-head">
        <b>Box the color key</b>
        <button className="icon-btn sm" onClick={onCancel} title="Close"><Icon.close /></button>
      </div>
      <p className="muted">Drag a box around the row of color swatches on the page as it was uploaded. A loose box is fine.</p>
      <div className="keypick-page" ref={wrapRef}>
        <div className="keypick-frame" style={{ width: `min(100%, calc((100dvh - 200px - var(--safe-t) - var(--safe-b)) * ${W / view.h}))` }}>
          <canvas
            ref={canvasRef}
            role="img"
            aria-label="The page as uploaded. Drag a box around the color key"
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={up}
          />
          {box && box.y + box.h > view.y && box.y < view.y + view.h && (
            <div
              className="keypick-box"
              style={{
                left: pct(box.x, W), width: pct(box.w, W),
                top: pct(Math.max(0, box.y - view.y), view.h),
                height: pct(Math.min(box.y + box.h, view.y + view.h) - Math.max(box.y, view.y), view.h),
              }}
            />
          )}
        </div>
      </div>
      <div className="settings-row keypick-actions">
        <button className="pill" onClick={() => { setZoomBottom((v) => !v); setBox(null); }}>
          {zoomBottom ? 'Show whole page' : 'Show bottom only'}
        </button>
        <button className="pill primary" disabled={!ok || busy} onClick={() => onPick(box)}>
          {busy ? 'Reading…' : 'Read this box'}
        </button>
      </div>
    </div>
  );
}
