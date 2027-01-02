import { useCallback, useEffect, useRef, useState } from 'react';
import { fileToCanvas } from '../lib/imageproc.js';
import { FINE_EDGE, MOST_MARKS, SQUARES, WORK_EDGE, markFor } from '../lib/makepage.js';
import { brighter, drawColored, drawPage, drawPattern, saveMade } from '../lib/made.js';
import { trackSave } from '../lib/saves.js';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';

const SHAPES = [['own', 'Whole'], ['square', 'Square'], ['tall', 'Tall'], ['wide', 'Wide']];
const RATIO = { square: 1, tall: 3 / 4, wide: 4 / 3 };
const MIN_COLORS = 6, MAX_COLORS = 24, MAX_GRID = MOST_MARKS; // (shading needs more colors on squares)

/** The part of the picture inside the frame: { x, y, w, h } in picture pixels. */
function cutOf(src, shape, view) {
  const a = RATIO[shape] || src.width / src.height;
  const fw = Math.min(src.width, src.height * a) / view.z, fh = fw / a;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  return { x: clamp(view.cx * src.width - fw / 2, 0, src.width - fw), y: clamp(view.cy * src.height - fh / 2, 0, src.height - fh), w: fw, h: fh };
}

/** Drag and pinch the picture inside its frame. */
function Framer({ src, shape, view, setView }) {
  const ref = useRef(null), fingers = useRef(new Map());
  const cut = cutOf(src, shape, view);
  useEffect(() => {
    const c = ref.current, k = 1000 / Math.max(cut.w, cut.h);
    c.width = Math.round(cut.w * k); c.height = Math.round(cut.h * k);
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.fillStyle = '#fff';
    x.fillRect(0, 0, c.width, c.height);
    x.drawImage(src, cut.x, cut.y, cut.w, cut.h, 0, 0, c.width, c.height);
  });
  const move = (e) => {
    const f = fingers.current, was = f.get(e.pointerId);
    if (!was) return;
    const other = [...f].find(([id]) => id !== e.pointerId)?.[1];
    const now = { x: e.clientX, y: e.clientY };
    f.set(e.pointerId, now);
    const r = ref.current.getBoundingClientRect(), n = other ? 2 : 1;
    const dx = (now.x - was.x) / n, dy = (now.y - was.y) / n;
    const grow = other ? Math.hypot(now.x - other.x, now.y - other.y) / (Math.hypot(was.x - other.x, was.y - other.y) || 1) : 1;
    setView((v) => {
      const c = cutOf(src, shape, v);
      return { z: Math.min(6, Math.max(1, v.z * grow)), cx: (c.x + c.w / 2 - (dx * c.w) / r.width) / src.width, cy: (c.y + c.h / 2 - (dy * c.h) / r.height) / src.height };
    });
  };
  const up = (e) => fingers.current.delete(e.pointerId);
  return (
    <canvas ref={ref} className="make-canvas make-frame" aria-label="Your picture. Drag to move it, pinch to zoom."
      onPointerDown={(e) => { if (fingers.current.size > 1) return; try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ } fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY }); }}
      onPointerMove={move} onPointerUp={up} onPointerCancel={up} onLostPointerCapture={up} />
  );
}

const textOn = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? '#111' : '#fff';
};

export default function MakePage({ bookId }) {
  const [src, setSrc] = useState(null);       // the picture
  const [step, setStep] = useState('pick');   // pick | frame | colors
  const [shape, setShape] = useState('own');
  const [view, setView] = useState({ z: 1, cx: 0.5, cy: 0.5 });
  const [n, setN] = useState(16);
  const [detail, setDetail] = useState('medium');
  const [cells, setCells] = useState(0);      // squares along the long side of a pixel page (0: shapes)
  const [kind, setKind] = useState('square'); // what those squares are: 'square', 'dot' or 'hex'
  const picked = useRef(false);               // the number of colors was chosen by hand
  const lastCells = useRef(__OLD__ ? 30 : 70); // Micro (an old iPad starts at Medium: fewer squares to keep up with)
  const [vivid, setVivid] = useState(false);
  const [page, setPage] = useState(null);     // what the maker gave
  const [mine, setMine] = useState({});       // picture color -> the color picked instead of it
  const [edited, setEdited] = useState(false); // colors added or left out by hand
  const [look, setLook] = useState('page');   // page | colored | picture
  const [chosen, setChosen] = useState(-1);   // the swatch being changed
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const libRef = useRef(null), camRef = useRef(null), shown = useRef(null), piece = useRef(null);
  const worker = useRef(null), asked = useRef(0), timer = useRef(0);

  const most = cells || detail === 'max' ? MAX_GRID : MAX_COLORS;
  const style = cells ? kind : 'shapes';
  const colors = page ? page.palette.map((c) => mine[c] || (vivid ? brighter(c) : c)) : [];

  useEffect(() => () => { clearTimeout(timer.current); worker.current?.terminate(); }, []);

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError('');
    setBusy('Opening the picture…');
    try {
      const c = await fileToCanvas(file, 2400);
      if (Math.min(c.width, c.height) < 60) throw new Error('too small');
      setSrc(c);
      setView({ z: 1, cx: 0.5, cy: 0.5 });
      setStep('frame');
    } catch (err) {
      console.error(err);
      setError("That picture couldn't be opened. Try a JPEG or PNG.");
    } finally { setBusy(''); }
  };

  /** Ask the maker for a page. picture: only when it's a new one. */
  const make = useCallback((options, picture = null) => {
    if (!worker.current) worker.current = new Worker(new URL('../lib/makepage.worker.js', import.meta.url), { type: 'module' });
    const id = ++asked.current, w = worker.current;
    setBusy('Working out the page…');
    setError('');
    w.onerror = () => { setBusy(''); setError("The page couldn't be made. Try another picture."); };
    w.onmessage = ({ data }) => {
      if (data.id !== asked.current) return; // asked for something else meanwhile
      setBusy('');
      if (data.error) { console.error(data.error); setError("The page couldn't be made. Try another picture."); return; }
      if (!data.page.palette.length) { setError('This picture is all white, so there is nothing to color. Try another one.'); return; }
      setPage(data.page);
      setChosen(-1);
      setNote(data.page.lost.length ? 'That color only covers spots too small to color. More detail, or zooming in on the picture, can help.' : '');
    };
    w.postMessage({ id, picture, options });
  }, []);

  /** The picture as framed, its long edge at most `edge`. grow: bring a small one up to it. */
  const framedAt = (edge, grow) => {
    const cut = cutOf(src, shape, view), k = grow ? edge / Math.max(cut.w, cut.h) : Math.min(1, edge / Math.max(cut.w, cut.h));
    const c = document.createElement('canvas');
    c.width = Math.round(cut.w * k); c.height = Math.round(cut.h * k);
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingQuality = 'high';
    x.fillStyle = '#fff';
    x.fillRect(0, 0, c.width, c.height);
    x.drawImage(src, cut.x, cut.y, cut.w, cut.h, 0, 0, c.width, c.height);
    return c;
  };

  const toColors = () => {
    const c = framedAt(WORK_EDGE, true), x = c.getContext('2d', { willReadFrequently: true });
    piece.current = c;
    setPage(null);
    setMine({});
    setEdited(false);
    setLook('page');
    setStep('colors');
    const f = framedAt(FINE_EDGE, true), fine = { data: f.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, f.width, f.height).data, w: f.width, h: f.height };
    f.width = f.height = 0;
    make({ n, detail, cells, kind }, { data: x.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height, fine });
  };

  const again = (options, wait = 0) => { clearTimeout(timer.current); timer.current = setTimeout(() => make(options), wait); };
  const changeN = (v) => { picked.current = true; setN(v); setEdited(false); again({ n: v, detail, cells, kind }, 300); };
  const kept = () => ({ ...(edited && page ? { colors: page.palette } : { n }), detail, cells, kind });
  const changeDetail = (d) => {
    let m = Math.min(n, d === 'max' ? MAX_GRID : MAX_COLORS);
    if (!picked.current) m = d === 'max' ? 28 : 16;
    const list = edited && page && page.palette.length <= (d === 'max' ? MAX_GRID : MAX_COLORS);
    if (edited && !list) setEdited(false);
    setN(m); setDetail(d); again({ ...kept(), ...(list ? {} : { colors: null, n: m }), detail: d });
  };
  const changeCells = (v, d = kind) => {
    if (v) lastCells.current = v;
    // squares start with more colors, shapes with fewer, until a number is picked by hand
    let m = Math.min(n, v || detail === 'max' ? MAX_GRID : MAX_COLORS);
    if (!picked.current && !!v !== !!cells) m = v || detail === 'max' ? 28 : 16;
    setN(m);
    setCells(v); setKind(d);
    const list = edited && page && page.palette.length <= (v || detail === 'max' ? MAX_GRID : MAX_COLORS);
    if (edited && !list) setEdited(false);
    again({ ...(list ? { colors: page.palette } : { n: m }), detail, cells: v, kind: d });
  };
  const withColors = (list) => { setEdited(true); make({ colors: list, detail, cells, kind }); };

  const leaveOut = () => withColors(page.palette.filter((_, i) => i !== chosen));
  const addFrom = (e) => {
    if (look !== 'picture' || !page || busy) return;
    if (page.palette.length >= most) { setNote(`${most} colors is the most. Leave one out first.`); return; }
    const r = shown.current.getBoundingClientRect(), c = piece.current;
    const x = Math.round(((e.clientX - r.left) / r.width) * c.width), y = Math.round(((e.clientY - r.top) / r.height) * c.height);
    const d = c.getContext('2d', { willReadFrequently: true }).getImageData(Math.max(0, x - 3), Math.max(0, y - 3), 7, 7).data;
    const s = [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) for (let q = 0; q < 3; q++) s[q] += d[i + q];
    const hex = '#' + s.map((v) => Math.round(v / (d.length / 4)).toString(16).padStart(2, '0')).join('');
    if (page.palette.includes(hex)) return;
    withColors([...page.palette, hex]);
  };

  // the picture shown: the page, the finished picture, or the photo itself
  const colorKey = colors.join();
  useEffect(() => {
    const c = shown.current;
    if (!c || step !== 'colors') return;
    const from = look === 'picture' || !page ? piece.current : look === 'colored' ? drawColored(page, colors) : page.stitch ? drawPattern(page, 1400) : drawPage(page, 1400);
    if (!from) return;
    c.width = from.width; c.height = from.height;
    c.getContext('2d').drawImage(from, 0, 0);
    if (from !== piece.current) from.width = from.height = 0;
  }, [page, look, step, colorKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setBusy('Making the page…');
    setError('');
    try {
      const photo = framedAt(1600), p = saveMade(page, colors, bookId, photo);
      trackSave(p.catch(() => {}));
      const at = await p;
      photo.width = photo.height = 0;
      go(`/book/${at.bookId}/page/${at.n}`);
    } catch (e) {
      console.error(e);
      setError(e?.name === 'QuotaExceededError' ? 'The iPad is out of space for this app. Free some up and try again.' : `The page couldn't be saved: ${e.message || e}`);
      setBusy('');
    }
  };

  const back = () => { if (step === 'colors') setStep('frame'); else if (step === 'frame') setStep('pick'); else go(bookId ? `/book/${bookId}` : '/'); };

  return (
    <div className="screen make">
      <header className="topbar">
        <button className="icon-btn" onClick={back} aria-label="Back"><Icon.back /></button>
        <h1>{step === 'colors' ? 'Pick the colors' : step === 'frame' ? 'Frame your picture' : 'Make a page from a picture'}</h1>
        {step === 'frame' && <button className="pill primary" onClick={toColors}>Next</button>}
        {step === 'colors' && <button className="pill primary" onClick={save} disabled={!page || !!busy}>Make the page</button>}
      </header>
      {error && <div className="notice error" role="alert">{error}</div>}

      {step === 'pick' && (
        <div className="make-pick">
          <p>Choose any photo or drawing. It turns into a color by number page, with shapes, pixel art squares, dots, a honeycomb or cross stitch.</p>
          <div className="lib-actions">
            <button className="big-btn" onClick={() => libRef.current.click()} disabled={!!busy}><Icon.image /><span><b>Choose a picture</b><small>From your photos or files</small></span></button>
            <button className="big-btn" onClick={() => camRef.current.click()} disabled={!!busy}><Icon.camera /><span><b>Take a photo</b><small>A pet, a toy, a drawing…</small></span></button>
          </div>
          <p className="muted">Works best with one big, clear subject and a plain background. The picture stays on this device.</p>
          <input ref={libRef} type="file" accept="image/*" onChange={onFile} hidden />
          <input ref={camRef} type="file" accept="image/*" capture="environment" onChange={onFile} hidden />
          {busy && <p className="muted" role="status">{busy}</p>}
        </div>
      )}

      {step === 'frame' && src && (
        <div className="make-body">
          <div className="make-stage"><Framer src={src} shape={shape} view={view} setView={setView} /></div>
          <div className="make-side">
            <p>Drag and pinch to zoom in on the best part. Faces and small things come out better up close.</p>
            <div className="settings-pick"><b>Shape</b>
              <div className="seg">{SHAPES.map(([k, l]) => <button key={k} className={shape === k ? 'on' : ''} aria-pressed={shape === k} onClick={() => setShape(k)}>{l}</button>)}</div>
            </div>
            <label className="make-range"><b>Zoom</b>
              <input type="range" min="1" max="6" step="0.05" value={view.z} onChange={(e) => setView((v) => ({ ...v, z: +e.target.value }))} />
            </label>
          </div>
        </div>
      )}

      {step === 'colors' && (
        <div className="make-body">
          <div className="make-stage">
            <canvas ref={shown} className={`make-canvas${busy ? ' dim' : ''}${look === 'picture' ? ' tap' : ''}`} onClick={addFrom} />
            {busy && <div className="make-busy" role="status"><span className="spinner" /> {busy}</div>}
          </div>
          <div className="make-side">
            <div className="seg">{[['page', 'Page'], ['colored', 'Colored in'], ['picture', 'Picture']].map(([k, l]) => <button key={k} className={look === k ? 'on' : ''} aria-pressed={look === k} onClick={() => setLook(k)}>{l}</button>)}</div>
            <label className="make-range"><b>Colors: {edited && page ? page.palette.length : n}</b>
              <input type="range" min={MIN_COLORS} max={most} step="1" value={edited && page ? page.palette.length : n} onChange={(e) => changeN(+e.target.value)} />
              {page && !busy && !edited && page.palette.length < n && <small>This picture has {page.palette.length} colors that look clearly different.</small>}
            </label>
            <div className="settings-pick"><b>Style</b>
              <div className="seg make-styles">{[['shapes', 'Shapes'], ['square', 'Pixels'], ['dot', 'Dots'], ['hex', 'Honeycomb'], ['stitch', 'Cross stitch']].map(([k, l]) => <button key={k} className={style === k ? 'on' : ''} aria-pressed={style === k} onClick={() => { if (style !== k) changeCells(k === 'shapes' ? 0 : lastCells.current, k === 'shapes' ? kind : k); }}>{l}</button>)}</div>
            </div>
            {cells > 0 && <div className="settings-pick"><b>Size</b>
              <div className="seg make-sizes">{['Big', 'Medium', 'Small', 'Tiny', 'Micro', ...(__OLD__ ? [] : ['Nano', 'Ultra', 'Max'])].map((l, i) => <button key={l} className={cells === SQUARES[i] ? 'on' : ''} aria-pressed={cells === SQUARES[i]} onClick={() => changeCells(SQUARES[i])}>{l}</button>)}</div>
              {page && <small>{page.shapes.toLocaleString()} {{ square: 'squares', dot: 'dots', hex: 'cells', stitch: 'stitches' }[kind]} to {kind === 'stitch' ? 'sew' : 'tap'}</small>}
            </div>}
            {!cells && <div className="settings-pick"><b>Detail</b>
              <div className="seg">{[['low', 'Big shapes'], ['medium', 'Medium'], ['high', 'Lots'], ...(__OLD__ ? [] : [['max', 'Max']])].map(([k, l]) => <button key={k} className={detail === k ? 'on' : ''} aria-pressed={detail === k} onClick={() => changeDetail(k)}>{l}</button>)}</div>
              {page && <small>{page.shapes} shapes to color</small>}
            </div>}
            <label className="check"><input type="checkbox" checked={vivid} onChange={(e) => setVivid(e.target.checked)} /> Brighter colors</label>
            {page && (
              <div className="settings-pick"><b>Your colors</b>
                <div className="make-swatches">
                  {colors.map((c, i) => <button key={page.palette[i]} className={chosen === i ? 'on' : ''} style={{ background: c, color: textOn(c) }} onClick={() => setChosen(chosen === i ? -1 : i)} aria-label={`Color ${markFor(i)}`} aria-pressed={chosen === i}>{markFor(i)}</button>)}
                </div>
                {chosen >= 0 && chosen < colors.length ? (
                  <div className="make-edit">
                    <label className="pill file-pill">Change color {markFor(chosen)}<input type="color" value={colors[chosen]} onChange={(e) => { const v = e.target.value, k = page.palette[chosen]; setMine((m) => ({ ...m, [k]: v })); }} /></label>
                    <button className="pill" onClick={leaveOut} disabled={colors.length <= 2 || !!busy}>Leave it out</button>
                  </div>
                ) : <small>{look === 'picture' ? 'Tap the picture to add a color from that spot.' : 'Tap a color to change it or leave it out. To add one, open Picture and tap the color you want.'}</small>}
                {note && <small role="status">{note}</small>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
