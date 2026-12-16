import { useCallback, useEffect, useRef, useState } from 'react';
import { Painter } from '../lib/painter.js';
import { dbGet, dbPut, loadSettings, saveSettings } from '../lib/db.js';
import { loadPageCanvas, pageKey } from '../lib/pages.js';
import {
  detectLegend, paletteFromColors, FALLBACK_PALETTE, blobToCanvas, canvasToBlob, hexToRgb, CODES,
} from '../lib/imageproc.js';
import VSlider from './VSlider.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';

const TOOLS = [
  { id: 'fill', label: 'Fill (G)', icon: Icon.fill },
  { id: 'brush', label: 'Marker (B)', icon: Icon.brush },
  { id: 'eraser', label: 'Eraser (E)', icon: Icon.eraser },
  { id: 'picker', label: 'Eyedropper (I) – tap paint or a key swatch', icon: Icon.picker },
  { id: 'hand', label: 'Move (H, or hold Space)', icon: Icon.hand },
];

function textOn(hex) {
  const [r, g, b] = hexToRgb(hex);
  return r * 0.299 + g * 0.587 + b * 0.114 > 150 ? '#111' : '#fff';
}

export default function Editor({ bookId, page }) {
  const viewportRef = useRef(null);
  const stageRef = useRef(null);
  const colorRef = useRef(null);
  const lineRef = useRef(null);
  const painterRef = useRef(null);
  const keyRef = useRef(null);
  const dirtyRef = useRef(false);
  const saveTimer = useRef(0);
  const paletteRef = useRef([]);
  const settingsRef = useRef(null);
  const prevToolRef = useRef('fill');
  const colorInputRef = useRef(null);
  const editIndexRef = useRef(-1);
  const toastTimer = useRef(0);

  const [book, setBook] = useState(null);
  const [loading, setLoading] = useState('Loading page…');
  const [error, setError] = useState(null);
  const [tool, setTool] = useState('fill');
  const [color, setColor] = useState('#c0392b');
  const [size, setSize] = useState(16);
  const [opacity, setOpacity] = useState(1);
  const [inside, setInside] = useState(true);
  const [palette, setPalette] = useState([]);
  const [paletteSource, setPaletteSource] = useState('');
  const [editPalette, setEditPalette] = useState(false);
  const [settings, setSettings] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [hist, setHist] = useState({ canUndo: false, canRedo: false });
  const [saveState, setSaveState] = useState('saved');
  const [zoom, setZoom] = useState(1);
  const [toast, setToast] = useState(null);

  const showToast = (msg) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  };

  // ------------------------------------------------------------- saving

  const saveNow = useCallback(async () => {
    const p = painterRef.current;
    const key = keyRef.current;
    clearTimeout(saveTimer.current);
    if (!p || !key || !dirtyRef.current || !p.W) return;
    dirtyRef.current = false;
    setSaveState('saving');
    const record = { w: p.W, h: p.H, palette: paletteRef.current, updatedAt: Date.now() };
    // toBlob snapshots the canvas immediately, so switching pages right after is safe.
    const paintP = p.paintBlob();
    const thumbP = p.thumbBlob();
    try {
      const [blob, thumb] = await Promise.all([paintP, thumbP]);
      await dbPut('progress', key, { ...record, blob, thumb });
      setSaveState(dirtyRef.current ? 'unsaved' : 'saved');
    } catch (e) {
      console.error(e);
      dirtyRef.current = true;
      setSaveState('error');
    }
  }, []);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    setSaveState('unsaved');
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(saveNow, 1500);
  }, [saveNow]);

  // ------------------------------------------------------------- painter

  useEffect(() => {
    const painter = new Painter(viewportRef.current, stageRef.current, colorRef.current, lineRef.current, {
      onChange: markDirty,
      onHistory: setHist,
      onZoom: setZoom,
      onPick: (hex) => {
        setColor(hex);
        setTool(prevToolRef.current === 'picker' ? 'fill' : prevToolRef.current);
      },
      onPen: () => {
        const s = settingsRef.current;
        if (s && !s.fingerPans && !s.penPrompted) {
          const next = { ...s, fingerPans: true, penPrompted: true };
          settingsRef.current = next;
          setSettings(next);
          saveSettings(next);
          painter.setSettings(next);
          showToast('Pencil detected: now fingers move and zoom, the Pencil colors. Change this in Settings.');
        }
      },
      onLeak: () => showToast('That fill spread over a big area. If it leaked, tap Undo and raise "Close line gaps" in Settings.'),
      onToolKey: (t) => setTool(t),
      onSizeKey: (dir) => setSize((s) => Math.min(300, Math.max(1, s * (dir > 0 ? 1.2 : 1 / 1.2)))),
    });
    painterRef.current = painter;
    const onResize = () => painter.fit();
    const onHide = () => { if (document.visibilityState === 'hidden') saveNow(); };
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', saveNow);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', saveNow);
      saveNow();
      painter.destroy();
      painterRef.current = null;
    };
  }, [markDirty, saveNow]);

  // ------------------------------------------------------------- page load

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading('Loading page…');
      setError(null);
      try {
        const b = await dbGet('books', bookId);
        if (!b) throw new Error('Book not found on this device.');
        if (page < 1 || page > b.pageCount) throw new Error('That page does not exist.');
        if (cancelled) return;
        setBook(b);
        const s = settingsRef.current || await loadSettings();
        settingsRef.current = s;
        setSettings(s);
        setLoading(b.kind === 'pdf' ? 'Rendering page…' : 'Loading photo page…');
        const canvas = await loadPageCanvas(b, page, s.quality);
        if (cancelled) { canvas.width = canvas.height = 0; return; }
        const p = painterRef.current;
        p.setPage(canvas, s, { photo: b.kind === 'photos' });
        canvas.width = canvas.height = 0;

        const key = pageKey(bookId, page);
        const prog = await dbGet('progress', key);
        if (cancelled) return;
        if (prog?.blob) {
          const img = await blobToCanvas(prog.blob);
          if (cancelled) return;
          p.loadPaint(img);
          img.width = img.height = 0;
        } else {
          p.loadPaint(null);
        }
        keyRef.current = key;
        dirtyRef.current = false;
        setSaveState('saved');

        let pal = prog?.palette;
        let source = 'saved';
        if (!pal?.length) {
          const cols = detectLegend(p.pageData, b.kind === 'photos');
          if (cols.length) { pal = paletteFromColors(cols); source = 'detected'; }
          else { pal = paletteFromColors(FALLBACK_PALETTE); source = 'default'; }
        }
        paletteRef.current = pal;
        setPalette(pal);
        setPaletteSource(source);
        if (pal.length) setColor(pal[0].color);
        setLoading(null);
        if (source === 'detected') showToast(`Found ${pal.length} colors in this page's key.`);
        if (source === 'default') showToast('No color key found on this page, using a starter palette.');
      } catch (e) {
        console.error(e);
        if (!cancelled) { setError(e.message || String(e)); setLoading(null); }
      }
    })();
    return () => {
      cancelled = true;
      saveNow();
      keyRef.current = null;
    };
  }, [bookId, page, saveNow]);

  // ------------------------------------------------------------- sync tool state

  useEffect(() => {
    const p = painterRef.current;
    if (!p) return;
    Object.assign(p, { tool, color, size, opacity, inside });
    p.viewport.dataset.tool = tool;
  }, [tool, color, size, opacity, inside]);

  const chooseTool = (t) => {
    if (t === 'picker' && tool !== 'picker') prevToolRef.current = tool;
    setTool(t);
  };

  const updateSettings = (patch) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings(next);
    saveSettings(next);
    painterRef.current?.setSettings(next);
  };

  // ------------------------------------------------------------- palette

  const setPal = (next) => {
    paletteRef.current = next;
    setPalette(next);
    markDirty();
  };

  const pickSwatch = (i) => {
    if (editPalette) {
      editIndexRef.current = i;
      colorInputRef.current.value = palette[i].color;
      colorInputRef.current.click();
      return;
    }
    setColor(palette[i].color);
    if (tool === 'eraser' || tool === 'picker' || tool === 'hand') setTool(prevToolRef.current === 'brush' ? 'brush' : 'fill');
  };

  const onColorInput = (e) => {
    const hex = e.target.value;
    const i = editIndexRef.current;
    if (i >= 0 && i < palette.length) {
      setPal(palette.map((s, j) => (j === i ? { ...s, color: hex } : s)));
    } else if (i === -2) {
      setPal([...palette, { code: CODES[palette.length] ?? String(palette.length + 1), color: hex }]);
    }
    setColor(hex);
  };

  const addSwatch = () => {
    editIndexRef.current = -2;
    colorInputRef.current.value = color;
    colorInputRef.current.click();
  };

  const customColor = () => {
    editIndexRef.current = -1;
    colorInputRef.current.value = color;
    colorInputRef.current.click();
  };

  const removeSwatch = (i) => {
    const next = palette.filter((_, j) => j !== i).map((s, j) => ({ ...s, code: CODES[j] ?? String(j + 1) }));
    setPal(next);
  };

  const relabel = (i) => {
    const code = prompt('Code printed on the page for this color', palette[i].code);
    if (code == null || !code.trim()) return;
    setPal(palette.map((s, j) => (j === i ? { ...s, code: code.trim().slice(0, 3) } : s)));
  };

  const redetect = () => {
    const p = painterRef.current;
    const cols = detectLegend(p.pageData, book?.kind === 'photos');
    if (!cols.length) { showToast('No color key found at the bottom of this page.'); return; }
    setPal(paletteFromColors(cols));
    setPaletteSource('detected');
    showToast(`Found ${cols.length} colors.`);
  };

  // ------------------------------------------------------------- export

  const exportImage = async () => {
    const p = painterRef.current;
    if (!p?.W) return;
    const c = p.composite();
    const blob = await canvasToBlob(c, 'image/png');
    c.width = c.height = 0;
    const name = `${(book?.name || 'page').replace(/[^\w\s.-]/g, '')} - page ${page}.png`;
    const file = new File([blob], name, { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] }) && /iPad|iPhone|Android/i.test(navigator.userAgent)) {
      try { await navigator.share({ files: [file], title: name }); return; }
      catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };

  const goPage = (n) => { saveNow(); go(`/book/${bookId}/page/${n}`); };

  const p = painterRef.current;
  const saveLabel = { saved: 'Saved', saving: 'Saving…', unsaved: 'Edited', error: 'Save failed' }[saveState];

  return (
    <div className="editor">
      <header className="topbar editor-top">
        <button className="icon-btn" onClick={() => { saveNow(); go(`/book/${bookId}`); }} title="Back to pages"><Icon.back /></button>
        <div className="page-nav">
          <button className="icon-btn sm" disabled={page <= 1} onClick={() => goPage(page - 1)} title="Previous page"><Icon.back /></button>
          <span className="page-title">Page {page}<span className="of">{book ? ` / ${book.pageCount}` : ''}</span></span>
          <button className="icon-btn sm" disabled={!book || page >= book.pageCount} onClick={() => goPage(page + 1)} title="Next page"><Icon.next /></button>
        </div>
        <span className={`save-state ${saveState}`}>{saveLabel}</span>
        <div className="spacer" />
        <button className="icon-btn" disabled={!hist.canUndo} onClick={() => p?.undo()} title="Undo (Ctrl/Cmd+Z)"><Icon.undo /></button>
        <button className="icon-btn" disabled={!hist.canRedo} onClick={() => p?.redo()} title="Redo (Shift+Ctrl/Cmd+Z)"><Icon.redo /></button>
        <button className="zoom-chip" onClick={() => p?.fit()} title="Fit page (0)">{Math.round(zoom * 100)}%</button>
        <button className="icon-btn" onClick={exportImage} title="Export image"><Icon.share /></button>
        <button className={`icon-btn ${showSettings ? 'on' : ''}`} onClick={() => setShowSettings((v) => !v)} title="Settings"><Icon.gear /></button>
      </header>

      <div className="canvas-area" ref={viewportRef} data-tool={tool}>
        <div className="stage" ref={stageRef}>
          <canvas ref={colorRef} className="layer paint" />
          <canvas ref={lineRef} className="layer lines" />
        </div>
        {loading && <div className="overlay"><span className="spinner" /> {loading}</div>}
        {error && (
          <div className="overlay error">
            <p>{error}</p>
            <button className="pill" onClick={() => go(`/book/${bookId}`)}>Back to pages</button>
          </div>
        )}
      </div>

      <aside className="toolrail">
        {TOOLS.map((t) => (
          <button key={t.id} className={`tool ${tool === t.id ? 'on' : ''}`} title={t.label} onClick={() => chooseTool(t.id)}>
            <t.icon />
          </button>
        ))}
        <button className={`tool ${inside ? 'on soft' : ''}`} title="Stay inside the lines (marker & eraser)" onClick={() => setInside((v) => !v)}>
          <Icon.lines />
        </button>
        <div className="rail-sep" />
        <VSlider label="Marker size" value={size} min={1} max={300} log onChange={setSize} />
        <VSlider label="Opacity" value={opacity} min={0.05} max={1} onChange={setOpacity} format={(v) => `${Math.round(v * 100)}%`} />
      </aside>

      <footer className="palette-bar">
        <button className="current" style={{ background: color }} onClick={customColor} title="Pick any color" />
        <div className="swatches">
          {palette.map((s, i) => (
            <div key={i} className={`swatch-wrap ${editPalette ? 'editing' : ''}`}>
              <button
                className={`swatch ${!editPalette && s.color.toLowerCase() === color.toLowerCase() ? 'on' : ''}`}
                style={{ background: s.color, color: textOn(s.color) }}
                onClick={() => pickSwatch(i)}
                onDoubleClick={() => editPalette && relabel(i)}
                title={editPalette ? 'Tap to change color, double-tap to change code' : `Code ${s.code}`}
              >
                {s.code}
              </button>
              {editPalette && <button className="swatch-x" onClick={() => removeSwatch(i)} title="Remove"><Icon.close width={12} height={12} /></button>}
            </div>
          ))}
          {editPalette && <button className="swatch add" onClick={addSwatch} title="Add color"><Icon.plus /></button>}
        </div>
        <div className="palette-actions">
          {editPalette && <button className="pill" onClick={redetect} title="Read the key from the page again"><Icon.refresh /> Re-read key</button>}
          <button className={`pill ${editPalette ? 'on' : ''}`} onClick={() => setEditPalette((v) => !v)}>
            {editPalette ? 'Done' : <><Icon.edit /> Edit</>}
          </button>
        </div>
        <input ref={colorInputRef} type="color" className="hidden-color" onChange={onColorInput} />
      </footer>

      {showSettings && settings && (
        <div className="settings-panel">
          <div className="settings-head"><b>Settings</b><button className="icon-btn sm" onClick={() => setShowSettings(false)}><Icon.close /></button></div>
          <label>Line darkness <span>{settings.lineStrength.toFixed(1)}×</span>
            <input type="range" min="1" max="5" step="0.1" value={settings.lineStrength} onChange={(e) => updateSettings({ lineStrength: +e.target.value })} />
          </label>
          <label>Fill edge sensitivity <span>{settings.threshold}</span>
            <input type="range" min="150" max="250" step="1" value={settings.threshold} onChange={(e) => updateSettings({ threshold: +e.target.value })} />
            <small>Higher = faint lines also stop fills. Lower it if fills stop at specks.</small>
          </label>
          <label>Close line gaps <span>{settings.gap}px</span>
            <input type="range" min="0" max="3" step="1" value={settings.gap} onChange={(e) => updateSettings({ gap: +e.target.value })} />
            <small>Raise it if a fill leaks into the next shape.</small>
          </label>
          <label className="check"><input type="checkbox" checked={settings.fillNumbers} onChange={(e) => updateSettings({ fillNumbers: e.target.checked })} /> Fill covers the printed codes</label>
          <label className="check"><input type="checkbox" checked={settings.fingerPans} onChange={(e) => updateSettings({ fingerPans: e.target.checked, penPrompted: true })} /> Fingers move the page (Pencil colors)</label>
          <label>Detail
            <select value={settings.quality} onChange={(e) => updateSettings({ quality: +e.target.value })}>
              <option value={2000}>Standard (faster)</option>
              <option value={2800}>High</option>
              <option value={3600}>Very high (desktop)</option>
            </select>
            <small>Applies when a page is opened.</small>
          </label>
          <div className="settings-row">
            <button className="pill danger" onClick={() => { if (confirm('Erase all coloring on this page?')) p?.clearPaint(); }}><Icon.trash /> Clear page</button>
          </div>
          <p className="muted small">Palette: {paletteSource === 'detected' ? 'read from the page key' : paletteSource === 'saved' ? 'saved with this page' : 'starter colors'}.
            Shortcuts: G fill, B marker, E eraser, I eyedropper, [ ] size, Space+drag move, 0 fit.</p>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
