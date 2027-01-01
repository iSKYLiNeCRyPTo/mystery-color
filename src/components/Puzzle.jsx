import { useEffect, useRef, useState } from 'react';
import SizePick from './SizePick.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';
import { kidColor, loadSettings } from '../lib/db.js';
import { trackSave } from '../lib/saves.js';
import { blobToCanvas } from '../lib/imageproc.js';
import { PuzzleBoard } from '../lib/puzzleboard.js';
import { again, isSolved, loadPuzzle, pieceCount, puzzleArt, savePuzzle } from '../lib/puzzles.js';

/** One puzzle: the board on top, the pieces along the bottom. */
export default function Puzzle({ id }) {
  const area = useRef(null), view = useRef(null), tray = useRef(null), inner = useRef(null), hand = useRef(null);
  const board = useRef(null), puzzle = useRef(null);
  const [p, setP] = useState(null); // the puzzle as it stands, for the counters
  const [url, setUrl] = useState(null);
  const [kid, setKid] = useState('#8a8f98');
  const [edges, setEdges] = useState(false);
  const [peek, setPeek] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [cheer, setCheer] = useState(false);
  const [asking, setAsking] = useState(false); // "start over?"
  const [error, setError] = useState('');
  const save = useRef(null);

  useEffect(() => {
    let gone = false, last = Date.now(), timer = 0, dirty = false, chain = Promise.resolve(), pic = null, cheerT = 0;
    // saves land in the order they were made; one that fails is tried again
    const now = () => {
      clearTimeout(timer);
      if (!dirty) return;
      dirty = false;
      const rec = puzzle.current;
      chain = chain.then(() => savePuzzle(rec)).then(() => { if (!gone) setError(''); }, (e) => {
        console.error('Puzzle not saved', e);
        if (gone) return;
        dirty = true;
        timer = setTimeout(now, 4000);
        setError(e?.name === 'QuotaExceededError' ? 'Not saved: the iPad is out of space.' : "The puzzle isn't saving. Still trying…");
      });
      trackSave(chain);
    };
    const keep = (next) => { puzzle.current = next; setP(next); dirty = true; clearTimeout(timer); timer = setTimeout(now, 700); };
    save.current = keep;
    const hidden = () => { if (document.visibilityState === 'hidden') now(); else last = Date.now(); };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', now);
    (async () => {
      try {
        const [rec, blob, st] = [await loadPuzzle(id), await puzzleArt(id), await loadSettings()];
        if (gone) return;
        if (!rec || !blob) { go('/puzzles'); return; }
        const img = await blobToCanvas(blob);
        if (gone) { img.width = img.height = 0; return; }
        pic = URL.createObjectURL(blob);
        setUrl(pic);
        setKid(kidColor(st, rec.kid));
        last = Date.now();
        puzzle.current = rec;
        setP(rec);
        board.current = new PuzzleBoard({ area: area.current, view: view.current, tray: tray.current, inner: inner.current, hand: hand.current }, img, rec, {
          onChange: (s) => {
            const next = { ...puzzle.current, ...s }, t = Date.now();
            // time played, for the shelf: long breaks don't count (nor puzzles begun before this was kept)
            if (next.ms != null) next.ms += Math.min(t - last, 120000);
            last = t;
            if (isSolved(next) && !isSolved(puzzle.current)) {
              next.solved = (next.solved || 0) + 1;
              next.wins = [...(next.wins || []), { when: t, ms: next.ms ?? null, pieces: pieceCount(next) }];
              setCheer(true);
              cheerT = setTimeout(() => setCheer(false), 3400);
            }
            keep(next);
          },
          onDone: now,
          onZoom: setZoomed,
        });
        if (window.location.search.includes('debug')) window.__pz = board.current; // for testing
      } catch (e) { console.error(e); if (!gone) setError("This puzzle couldn't be opened. Go back and try again."); }
    })();
    return () => {
      gone = true;
      clearTimeout(cheerT);
      now();
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', now);
      if (board.current) { board.current.img.width = board.current.img.height = 0; board.current.destroy(); board.current = null; }
      if (pic) URL.revokeObjectURL(pic);
    };
  }, [id]);

  const solved = p && isSolved(p);
  const toggleEdges = () => { setEdges(!edges); board.current?.setEdgesOnly(!edges); };
  const redo = (size) => {
    const next = again(puzzle.current, size);
    setEdges(false);
    setPeek(false);
    setAsking(false);
    board.current.edgesOnly = false;
    board.current.start(next);
    save.current(next);
  };

  return (
    <div className="editor pz" style={{ '--kid': kid }}>
      <header className="topbar editor-top">
        <button className="icon-btn" onClick={() => go('/puzzles')} aria-label="Back to the puzzles"><Icon.back /></button>
        {p?.kid && <span className="kid-chip pz-who">{p.kid}</span>}
        {p && <span className="pz-count">{p.placed.length} of {pieceCount(p)}</span>}
        {!solved && p && p.placed.length + p.loose.length > 0 && <button className="pill pz-reset" aria-label="Reset" onClick={() => setAsking(true)}><Icon.refresh /> Reset</button>}
        <span className="spacer" />
        {zoomed && <button className="pill" onClick={() => board.current?.fit()}><Icon.fit /> Zoom out</button>}
        {!solved && p?.loose.some((l) => p.loose.filter((m) => m.g === l.g).length === 1) && <button className="pill" onClick={() => board.current?.tidy()}><Icon.tidy /> Tidy up</button>}
        {!solved && <button className={`pill${edges ? ' primary' : ''}`} aria-pressed={edges} onClick={toggleEdges}><Icon.edges /> Edges</button>}
        {!solved && <button className={`pill${peek ? ' primary' : ''}`} aria-pressed={peek} onClick={() => setPeek(!peek)}><Icon.eye /> Picture</button>}
      </header>

      <div className="canvas-area pz-area" ref={area}>
        <canvas ref={view} />
        {peek && !solved && url && <div className="pz-peek" onPointerDown={(e) => { e.stopPropagation(); }} onClick={() => setPeek(false)}><img src={url} alt="The finished picture" draggable={false} /></div>}
        {!p && !error && <div className="overlay"><span className="spinner" /></div>}
        {error && <div className="save-alert" role="alert">{error}</div>}
      </div>

      <div className="pz-foot">
        <div className="pz-tray" ref={tray}><div ref={inner} /></div>
        {!solved && edges && p && !p.tray.some((n) => { const c = n % p.cols, r = Math.floor(n / p.cols); return !c || !r || c === p.cols - 1 || r === p.rows - 1; }) && (
          <div className="pz-over"><button className="pill primary" onClick={toggleEdges}>No edge pieces left. Show the rest</button></div>
        )}
        {solved && (
          <div className="pz-over"><b>You did it!</b>
            <button className="pill" onClick={() => setAsking(true)}><Icon.refresh /> Do it again</button>
            <button className="pill primary" onClick={() => go('/puzzles')}><Icon.puzzle /> Pick another</button>
          </div>
        )}
      </div>
      <canvas className="pz-hand" ref={hand} />
      {asking && (
        <div className="kid-ask pz-ask" role="dialog" aria-label="How many pieces?" onClick={() => setAsking(false)}>
          <b>{solved ? 'How many pieces?' : 'Start this puzzle over?'}</b>
          {!solved && <span>All the pieces go back in the tray. Pick how many to start over with.</span>}
          <SizePick onPick={redo} />
          <button className={`pill${solved ? '' : ' primary'}`} onClick={() => setAsking(false)}>{solved ? 'Back' : 'Keep my puzzle'}</button>
        </div>
      )}
      {cheer && <div className="cheer" aria-hidden style={{ '--k': kid }}>{Array.from({ length: 24 }, (_, i) => <i key={i} style={{ '--i': i }} />)}</div>}
    </div>
  );
}
