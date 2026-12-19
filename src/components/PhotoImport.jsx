import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  fileToCanvas, guessQuad, quadAspect, warpQuad, flattenPaper, strengthenPhotoLines, detectLegend, paletteFromColors, hexToRgb,
  isDigitalPage, deepenLightPrint,
} from '../lib/imageproc.js';
import { listBooks, createPhotoBook, addPhotoPage } from '../lib/pages.js';
import { detectKeyPalette, keyBoxes, keyTop } from '../lib/key.js';
import { loadSettings } from '../lib/db.js';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';

const BOOK_ASPECT = 588.96 / 835.92; // the scanned book's page shape (close to A4)
const CORNER_NAMES = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
// A page image shorter than this (in pixels) has numbers too small to read.
const SMALL_PAGE = 1600;

/** The same four corners, starting k corners later (a quarter turn per step). */
const turn = (q, k) => [0, 1, 2, 3].map((i) => q[(i + k) % 4]);

function textOn(hex) {
  const [r, g, b] = hexToRgb(hex);
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? '#111' : '#fff';
}

export default function PhotoImport({ bookId, free: freeRoute = false }) {
  const [step, setStep] = useState('pick'); // pick | corners | working | review
  const [src, setSrc] = useState(null);
  const [quad, setQuad] = useState(null);
  const [shape, setShape] = useState('book');
  const [result, setResult] = useState(null); // { canvas, url, palette }
  const [books, setBooks] = useState([]);
  const [target, setTarget] = useState(bookId || '');
  const [error, setError] = useState(null);
  const [turns, setTurns] = useState(0);
  const [busy, setBusy] = useState(null);
  const [digital, setDigital] = useState(false); // a saved image of a page, not a camera photo
  // a plain coloring page (any colors), from the Coloring books section or a coloring book
  const free = freeRoute || books.find((b) => b.id === (target || bookId))?.style === 'free';
  const camRef = useRef(null);
  const libRef = useRef(null);

  useEffect(() => {
    listBooks().then((all) => {
      const photoBooks = all.filter((b) => b.kind === 'photos');
      setBooks(photoBooks);
      // a new page goes to a book of the same kind (coloring book or color by number)
      const same = photoBooks.filter((b) => (b.style === 'free') === freeRoute);
      if (!bookId) setTarget(same.length ? same[0].id : '__new');
    });
  }, [bookId, freeRoute]);

  useEffect(() => () => { if (result?.url) URL.revokeObjectURL(result.url); }, [result]);

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setBusy('Opening photo…');
    try {
      const c = await fileToCanvas(file, 3600);
      // A saved image of a page (a download or screenshot) is the page itself:
      // its corners are the image's corners and its shape is its own.
      const dig = isDigitalPage(c);
      setDigital(dig);
      setShape(dig ? 'photo' : 'book');
      setSrc(c);
      setQuad(dig ? [[0, 0], [c.width, 0], [c.width, c.height], [0, c.height]] : guessQuad(c));
      setStep('corners');
    } catch (err) {
      console.error(err);
      setError('Could not open that image. Try a JPEG or PNG photo.');
    } finally {
      setBusy(null);
    }
  };

  // Which corner is the page's top-left: 0..3 quarter turns of the corners.
  const sizeFor = (q, long) => {
    const aspect = shape === 'book' ? BOOK_ASPECT : quadAspect(q);
    return aspect <= 1 ? [Math.round(long * aspect), long] : [long, Math.round(long / aspect)];
  };

  /**
   * Work out which way up the page is: keep the page upright (taller than
   * wide), then try it both ways and keep the one with the color key along
   * the bottom.
   */
  const findOrientation = (q) => {
    const w = Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]) + Math.hypot(q[2][0] - q[3][0], q[2][1] - q[3][1]);
    const h = Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]) + Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1]);
    const base = shape === 'book' && w > h ? 1 : 0;
    let best = base, bestN = -1;
    for (const k of [base, (base + 2) % 4]) {
      const oq = turn(q, k);
      const [sw, sh] = sizeFor(oq, 1000);
      const small = warpQuad(src, oq, sw, sh);
      flattenPaper(small);
      const sImg = small.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh);
      const n = Math.max(keyBoxes(sImg).length, detectLegend(sImg, true).length);
      small.width = small.height = 0;
      if (n > bestN) { bestN = n; best = k; }
    }
    return best;
  };

  const process = async (forcedTurn = null) => {
    setStep('working');
    setBusy('Straightening and cleaning the page…');
    await new Promise((r) => setTimeout(r, 30)); // let the spinner paint
    try {
      const settings = await loadSettings();
      const k = forcedTurn ?? findOrientation(quad);
      setTurns(k);
      const oq = turn(quad, k);
      const [outW, outH] = sizeFor(oq, settings.quality);
      // A small, clean image is enlarged with sharp sampling so its print
      // stays crisp; a camera photo is evened out and its lines deepened.
      const page = warpQuad(src, oq, outW, outH, { sharp: digital });
      flattenPaper(page);
      const img = page.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, outW, outH);
      let palette = detectKeyPalette(img);
      if (palette.length < 3) palette = paletteFromColors(detectLegend(img, true));
      if (digital) deepenLightPrint(page, keyTop(img, true) ?? outH);
      else strengthenPhotoLines(page);
      // How many source pixels make one page pixel, down the page: tells the
      // editor how small the printed numbers really were.
      const srcH = (Math.hypot(oq[3][0] - oq[0][0], oq[3][1] - oq[0][1]) + Math.hypot(oq[2][0] - oq[1][0], oq[2][1] - oq[1][1])) / 2;
      const info = { digital, srcScale: srcH / outH, srcH: Math.round(srcH) };
      const blob = await new Promise((res) => page.toBlob(res, 'image/jpeg', 0.85));
      setResult({ canvas: page, url: URL.createObjectURL(blob), palette, info });
      setStep('review');
    } catch (err) {
      console.error(err);
      setError('Processing failed: ' + (err.message || err));
      setStep('corners');
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy('Saving page…');
    try {
      let id = target;
      if (!id || id === '__new') {
        const name = prompt('Name for this collection of photo pages', 'Photo pages') || 'Photo pages';
        id = (await createPhotoBook(name.trim() || (free ? 'My coloring pages' : 'Photo pages'), free ? 'free' : null)).id;
      }
      const n = await addPhotoPage(id, result.canvas, free ? [] : result.palette, result.info);
      result.canvas.width = result.canvas.height = 0;
      go(`/book/${id}/page/${n}`);
    } catch (err) {
      console.error(err);
      setError('Could not save: ' + (err.message || err));
      setBusy(null);
    }
  };

  return (
    <div className="screen photo-import">
      <header className="topbar">
        <button className="icon-btn" onClick={() => (bookId ? go(`/book/${bookId}`) : go('/'))}><Icon.back /></button>
        <h1>Page from a photo</h1>
      </header>

      {error && <div className="notice error">{error}</div>}

      {step === 'pick' && (
        <div className="pick">
          <p className="muted">Lay the page flat in good light and get the whole page in the shot, including the color key at the bottom.</p>
          <div className="lib-actions">
            <button className="big-btn" onClick={() => camRef.current?.click()}><Icon.camera /><span><b>Take a photo</b><small>Uses the camera</small></span></button>
            <button className="big-btn" onClick={() => libRef.current?.click()}><Icon.image /><span><b>Choose a photo</b><small>From your photos or files</small></span></button>
          </div>
          <input ref={camRef} type="file" accept="image/*" capture="environment" hidden onChange={onFile} />
          <input ref={libRef} type="file" accept="image/*" hidden onChange={onFile} />
          {busy && <div className="notice"><span className="spinner" /> {busy}</div>}
        </div>
      )}

      {step === 'corners' && src && quad && (
        <>
          <p className="muted center-text">Drag the four dots onto the page corners.</p>
          <CornerEditor src={src} quad={quad} onChange={setQuad} />
          <div className="photo-bar">
            <button className="pill" onClick={() => { setStep('pick'); setSrc(null); }}>Retake</button>
            <button className="pill" onClick={() => setQuad(guessQuad(src))}>Auto-detect</button>
            <select value={shape} onChange={(e) => setShape(e.target.value)}>
              <option value="book">Page shape: coloring book</option>
              <option value="photo">Page shape: from corners</option>
            </select>
            <button className="pill primary" onClick={() => process()}>Next</button>
          </div>
        </>
      )}

      {step === 'working' && <div className="notice"><span className="spinner" /> {busy}</div>}

      {step === 'review' && result && (
        <div className="review">
          <img className="review-img" src={result.url} alt="Straightened page" />
          <div className="review-side">
            {!free && <h3>Color key</h3>}
            {free ? <p className="muted">A coloring page: pick any colors you like while coloring.</p> : result.palette.length
              ? <div className="swatches wrap">{result.palette.map((s) => <span key={s.code} className="swatch static" style={{ background: s.color, color: textOn(s.color) }}>{s.code}</span>)}</div>
              : <p className="muted">No color key found. You can still color it and add your own colors in the editor.</p>}
            {!free && result.info?.srcH < SMALL_PAGE && (
              <p className="notice small">This image is small ({result.info.srcH} pixels tall), so its printed numbers are only a few pixels high. They stay as printed, and coloring by number may need a closer look. A larger copy of the page, or a photo of the printed page, gives clear numbers.</p>
            )}
            {!free && <p className="muted small">The letters are read from the key. If one is wrong, fix it in the editor under Edit (double-tap a swatch to change its code).</p>}
            <label className="field">Save to
              <select value={target} onChange={(e) => setTarget(e.target.value)}>
                {books.filter((b) => (b.style === 'free') === free).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                <option value="__new">{free ? 'New coloring book…' : 'New photo collection…'}</option>
              </select>
            </label>
            <div className="photo-bar">
              <button className="pill" onClick={() => setStep('corners')}>Adjust corners</button>
              <button className="pill" onClick={() => { result?.canvas && (result.canvas.width = 0); process((turns + 1) % 4); }} title="Turn the page a quarter turn">↻ Rotate</button>
              <button className="pill primary" onClick={save} disabled={!!busy}>{busy || 'Save & start coloring'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function CornerEditor({ src, quad, onChange }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const loupeRef = useRef(null);
  const [box, setBox] = useState({ w: 0, h: 0, s: 1 });
  const [drag, setDrag] = useState(null); // { i, x, y }

  useLayoutEffect(() => {
    const measure = () => {
      const el = wrapRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const s = Math.min(r.width / src.width, r.height / src.height);
      const w = Math.round(src.width * s), h = Math.round(src.height * s);
      setBox({ w, h, s });
      const c = canvasRef.current;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      c.style.width = w + 'px';
      c.style.height = h + 'px';
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, 0, 0, c.width, c.height);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [src]);

  useEffect(() => {
    if (!drag) return;
    const c = loupeRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    const [x, y] = quad[drag.i];
    const R = c.width / 2 / (box.s * 3); // 3x the on-screen zoom
    ctx.fillStyle = '#333';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(src, x - R, y - R, R * 2, R * 2, 0, 0, c.width, c.height);
    ctx.strokeStyle = '#ff2d55';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(c.width / 2, 0); ctx.lineTo(c.width / 2, c.height);
    ctx.moveTo(0, c.height / 2); ctx.lineTo(c.width, c.height / 2);
    ctx.stroke();
  }, [drag, quad, src, box.s]);

  const toSrc = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    return [
      Math.min(src.width, Math.max(0, (e.clientX - r.left) / box.s)),
      Math.min(src.height, Math.max(0, (e.clientY - r.top) / box.s)),
    ];
  };

  const onDown = (i) => (e) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const r = canvasRef.current.getBoundingClientRect();
    const [qx, qy] = quad[i];
    // Keep the offset between finger and corner so the dot doesn't jump.
    setDrag({ i, dx: e.clientX - (r.left + qx * box.s), dy: e.clientY - (r.top + qy * box.s) });
  };
  const onMove = (e) => {
    if (!drag) return;
    const [x, y] = toSrc({ clientX: e.clientX - drag.dx, clientY: e.clientY - drag.dy });
    onChange(quad.map((q, j) => (j === drag.i ? [x, y] : q)));
  };
  const onUp = () => setDrag(null);

  const pts = quad.map(([x, y]) => `${x * box.s},${y * box.s}`).join(' ');
  const loupePos = drag ? quad[drag.i] : null;

  return (
    <div className="corner-wrap" ref={wrapRef}>
      <div className="corner-box" style={{ width: box.w, height: box.h }}>
        <canvas ref={canvasRef} />
        <svg className="corner-svg" width={box.w} height={box.h}>
          <polygon points={pts} />
        </svg>
        {quad.map(([x, y], i) => (
          <div
            key={i}
            className={`corner-handle ${drag?.i === i ? 'active' : ''}`}
            style={{ left: x * box.s, top: y * box.s }}
            onPointerDown={onDown(i)}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            aria-label={`Move ${CORNER_NAMES[i]} corner`}
          />
        ))}
        {loupePos && (
          <canvas
            ref={loupeRef}
            className="loupe"
            width={140}
            height={140}
            style={{
              left: Math.min(box.w - 150, Math.max(0, loupePos[0] * box.s - 70)),
              top: loupePos[1] * box.s > 180 ? loupePos[1] * box.s - 170 : loupePos[1] * box.s + 30,
            }}
          />
        )}
      </div>
    </div>
  );
}
