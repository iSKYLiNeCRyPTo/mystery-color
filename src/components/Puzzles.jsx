import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { DoneChips } from './Library.jsx';
import { go } from '../lib/router.js';
import { kidColor, loadSettings } from '../lib/db.js';
import { finishedPictures, isSolved, listPuzzles, newPuzzle, pieceCount, puzzleArt, puzzleId } from '../lib/puzzles.js';

const openPuzzle = (id) => go(`/puzzle/${encodeURIComponent(id)}`);
const pctOf = (p) => (p ? p.placed.length / pieceCount(p) : 0);

/** A picture held as a Blob. */
function Pic({ blob, alt }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    if (!blob) return undefined;
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url ? <img src={url} alt={alt} loading="lazy" draggable={false} /> : null;
}

/** Finished pictures, to do as jigsaw puzzles. */
export default function Puzzles({ onHome, onColor }) {
  const [data, setData] = useState(null); // { pics, puzzles, settings, art }
  const [asking, setAsking] = useState(null); // the picture waiting for "who's puzzling?"
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    (async () => {
      try {
        const [settings, pics, puzzles] = [await loadSettings(), await finishedPictures(), await listPuzzles()];
        const art = new Map();
        for (const p of puzzles) if (!isSolved(p) || !pics.some((x) => x.key === p.picKey)) art.set(p.id, await puzzleArt(p.id));
        if (alive.current) setData({ settings, pics, puzzles, art });
      } catch (e) { console.error(e); if (alive.current) setError("The pictures couldn't be opened. Close the app and try again."); }
    })();
    return () => { alive.current = false; };
  }, []);

  const byId = useMemo(() => new Map((data?.puzzles || []).map((p) => [p.id, p])), [data]);
  const going = (data?.puzzles || []).filter((p) => p.placed.length + p.loose.length > 0 && !isSolved(p));
  const kids = data?.settings.artists || [];
  const solvedBy = (key) => (data?.puzzles || []).filter((p) => p.picKey === key && p.solved > 0).map((p) => p.kid || '');

  const play = async (pic, kid) => {
    const old = byId.get(puzzleId(pic.key, kid));
    if (old) { openPuzzle(old.id); return; }
    setAsking(null);
    setBusy(true);
    setError('');
    try {
      await new Promise((r) => setTimeout(r, 40)); // "Cutting" shows first
      const id = await newPuzzle(pic, kid);
      if (alive.current) openPuzzle(id);
    } catch (e) {
      console.error(e);
      if (!alive.current) return;
      setBusy(false);
      setError(e?.name === 'QuotaExceededError' ? 'The iPad is out of space for this app.' : "The puzzle couldn't be made. Try again.");
    }
  };
  const pick = (pic) => (kids.length > 1 ? setAsking(pic) : play(pic, kids[0] || null));

  return (
    <div className="screen library">
      <header className="topbar home-top">
        <button className="icon-btn" onClick={onHome} aria-label="Color or puzzles"><Icon.back /></button>
        <div className="brand">Puzzles</div>
      </header>
      {error && <div className="notice error" role="alert">{error}</div>}

      {data && !data.pics.length && !going.length && (
        <div className="empty">
          <p>No finished pictures yet. Color a page all the way and it turns into a puzzle here.</p>
          <button className="pill primary" onClick={onColor}><Icon.brush /> Go color</button>
        </div>
      )}

      {going.length > 0 && (
        <section className="home-sec">
          <div className="sec-head"><h3>Keep going</h3></div>
          <div className="pz-grid">
            {going.map((p) => (
              <button key={p.id} className="pz-tile" style={{ '--kid': kidColor(data.settings, p.kid) }} onClick={() => openPuzzle(p.id)}>
                <Pic blob={data.art.get(p.id)} alt={p.name} />
                <span className="wip-bar" aria-hidden><span style={{ width: `${pctOf(p) * 100}%` }} /></span>
                <span className="pz-cap">{p.kid && <b>{p.kid}</b>}<span>{p.placed.length} of {pieceCount(p)}</span></span>
              </button>
            ))}
          </div>
        </section>
      )}

      {data?.pics.length > 0 && (
        <section className="home-sec">
          <div className="sec-head"><h3>Pick a picture</h3></div>
          <div className="pz-grid">
            {data.pics.map((g) => (
              <button key={g.key} className="pz-tile" style={{ '--kid': kidColor(data.settings, g.artist) }} onClick={() => pick(g)} aria-label={`Puzzle of ${g.name}`}>
                <Pic blob={g.pic} alt="" />
                <DoneChips by={solvedBy(g.key)} settings={data.settings} />
                {g.artist && <span className="pz-cap"><b>{g.artist}</b></span>}
              </button>
            ))}
          </div>
        </section>
      )}

      {asking && (
        <div className="kid-ask pz-ask" role="dialog" aria-label="Who's puzzling?" onClick={() => setAsking(null)}>
          <b>Who's puzzling?</b>
          <div className="kid-ask-row">
            {kids.map((k) => {
              const p = byId.get(puzzleId(asking.key, k));
              return (
                <button key={k} className="kid-btn" style={{ '--kid': kidColor(data.settings, k) }} onClick={(e) => { e.stopPropagation(); play(asking, k); }}>
                  <span className="kid-name">{k}</span>
                  <span className="kid-pct">{!p ? 'New puzzle' : isSolved(p) ? 'Solved' : `${p.placed.length} of ${pieceCount(p)}`}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {busy && <div className="kid-ask pz-ask"><span className="spinner" /><b>Cutting the pieces…</b></div>}
    </div>
  );
}
