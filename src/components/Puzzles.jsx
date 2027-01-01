import { useEffect, useMemo, useRef, useState } from 'react';
import SizePick from './SizePick.jsx';
import { Icon } from './Icons.jsx';
import { DoneChips } from './Library.jsx';
import { go } from '../lib/router.js';
import { kidColor, loadSettings } from '../lib/db.js';
import { finishedPictures, isPhoto, isSolved, listPuzzles, newPuzzle, photoPicture, photosLeft, pieceCount, puzzleArt, puzzleId } from '../lib/puzzles.js';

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

const mins = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ''}`; };
let lastTab = 'play'; // coming back from a puzzle opens the same side

/** Finished pictures, to do as jigsaw puzzles. */
export default function Puzzles({ onHome, onColor }) {
  const [data, setData] = useState(null); // { pics, puzzles, settings, art }
  const [asking, setAsking] = useState(null); // the picture waiting for "who's puzzling?"
  const [sizing, setSizing] = useState(null); // { pic, kid }: waiting for how many pieces
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTabState] = useState(lastTab);
  const setTab = (t) => { lastTab = t; setTabState(t); window.scrollTo(0, 0); };
  const [photo, setPhoto] = useState(null); // 'who', or { pic, kid }: a photo to say yes to
  const photoKid = useRef(null);
  const fileRef = useRef(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    (async () => {
      try {
        const [settings, pics, puzzles] = [await loadSettings(), await finishedPictures(), await listPuzzles()];
        const art = new Map();
        for (const p of puzzles) if (!isSolved(p) || p.solved) art.set(p.id, await puzzleArt(p.id));
        if (alive.current) setData({ settings, pics, puzzles, art });
      } catch (e) { console.error(e); if (alive.current) setError("The pictures couldn't be opened. Close the app and try again."); }
    })();
    return () => { alive.current = false; };
  }, []);

  const byId = useMemo(() => new Map((data?.puzzles || []).map((p) => [p.id, p])), [data]);
  const going = (data?.puzzles || []).filter((p) => !isSolved(p) && (p.placed.length + p.loose.length > 0 || (isPhoto(p) && !p.solved)));
  const won = (data?.puzzles || []).filter((p) => p.solved > 0).map((p) => ({ p, win: p.wins?.[p.wins.length - 1] || null }))
    .sort((a, b) => (b.win?.when || b.p.updatedAt) - (a.win?.when || a.p.updatedAt));
  const kids = data?.settings.artists || [];
  const solvedBy = (key) => (data?.puzzles || []).filter((p) => p.picKey === key && p.solved > 0).map((p) => p.kid || '');

  const play = (pic, kid) => {
    const old = byId.get(puzzleId(pic.key, kid));
    if (old) { openPuzzle(old.id); return; }
    setAsking(null);
    setPhoto(null);
    setSizing({ pic, kid });
  };
  const cut = async (size) => {
    const { pic, kid } = sizing;
    setSizing(null);
    setBusy(true);
    setError('');
    try {
      await new Promise((r) => setTimeout(r, 40)); // "Cutting" shows first
      const id = await newPuzzle(pic, kid, size);
      if (alive.current) openPuzzle(id);
    } catch (e) {
      console.error(e);
      if (!alive.current) return;
      setBusy(false);
      setError(e?.name === 'QuotaExceededError' ? 'The iPad is out of space for this app.' : "The puzzle couldn't be made. Try again.");
    }
  };
  const left = (kid) => photosLeft(data.pics, data.puzzles, kid);
  const pickPhoto = (kid) => { photoKid.current = kid; fileRef.current?.click(); };
  const onPhoto = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError('');
    try {
      const pic = await photoPicture(file);
      if (alive.current) setPhoto({ pic, kid: photoKid.current });
    } catch (err) { console.error(err); if (alive.current) { setPhoto(null); setError("That photo couldn't be opened. Try another one."); } }
  };
  const pick = (pic) => (kids.length > 1 ? setAsking(pic) : play(pic, kids[0] || null));

  const playing = tab === 'play' || !won.length;

  return (
    <div className="screen library">
      <header className="topbar home-top">
        <button className="icon-btn" onClick={onHome} aria-label="Color or puzzles"><Icon.back /></button>
        <div className="brand">Puzzles</div>
        {won.length > 0 && (
          <div className="seg tab-seg pz-tabs">
            <button className={tab === 'play' ? 'on' : ''} aria-pressed={tab === 'play'} onClick={() => setTab('play')}>Play</button>
            <button className={tab === 'shelf' ? 'on' : ''} aria-pressed={tab === 'shelf'} onClick={() => setTab('shelf')}>Finished</button>
          </div>
        )}
      </header>
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={onPhoto} />
      {error && <div className="notice error" role="alert">{error}</div>}

      {playing && data && !data.pics.length && !going.length && (
        <div className="empty">
          <p>No finished pictures yet. Color a page all the way and it turns into a puzzle here.</p>
          <button className="pill primary" onClick={onColor}><Icon.brush /> Go color</button>
        </div>
      )}

      {playing && going.length > 0 && (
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

      {!playing && [...new Set([...kids, ...won.map(({ p }) => p.kid)])].map((k) => {
        const mine = won.filter(({ p }) => p.kid === k);
        return mine.length > 0 && (
          <section key={k || '-'} className="home-sec" style={{ '--kid': kidColor(data.settings, k) }}>
            <div className="sec-head"><h3>{k || 'Everyone'}: {mine.length} {mine.length === 1 ? 'puzzle' : 'puzzles'} finished</h3></div>
            <div className="pz-shelf">
              {mine.map(({ p, win }) => (
                <button key={p.id} className="pz-won" onClick={() => openPuzzle(p.id)} aria-label={`Finished puzzle of ${p.name}`}>
                  <span className="pz-frame"><Pic blob={data.art.get(p.id)} alt="" /></span>
                  <b>{win?.pieces || pieceCount(p)} pieces</b>
                  {win?.ms > 0 && <small>{mins(win.ms)}</small>}
                </button>
              ))}
            </div>
          </section>
        );
      })}

      {playing && data?.pics.length > 0 && (
        <section className="home-sec">
          <div className="sec-head"><h3>Pick a picture</h3></div>
          <div className="pz-grid">
            <button className="pz-photo" onClick={() => (kids.length > 1 ? setPhoto('who') : left(kids[0] || null) ? pickPhoto(kids[0] || null) : setPhoto('who'))}>
              <Icon.image width={44} height={44} /><b>Use a photo</b><small>Finish a page, get a photo puzzle</small>
            </button>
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
          <button className="pill" onClick={() => setAsking(null)}>Back</button>
        </div>
      )}
      {photo === 'who' && (
        <div className="kid-ask pz-ask" role="dialog" aria-label="Whose photo puzzle?" onClick={() => setPhoto(null)}>
          <b>Whose photo puzzle?</b>
          <div className="kid-ask-row">
            {(kids.length ? kids : [null]).map((k) => {
              const n = left(k);
              return (
                <button key={k || '-'} className="kid-btn" style={{ '--kid': kidColor(data.settings, k) }} disabled={!n} onClick={(e) => { e.stopPropagation(); pickPhoto(k); }}>
                  <span className="kid-name">{k || 'Photo'}</span>
                  <span className="kid-pct">{n ? `${n} to use` : 'Finish a page to get one'}</span>
                </button>
              );
            })}
          </div>
          <button className="pill" onClick={() => setPhoto(null)}>Back</button>
        </div>
      )}
      {photo?.pic && !busy && (
        <div className="kid-ask pz-ask" role="dialog" aria-label="Make this a puzzle?">
          <div className="pz-yes"><Pic blob={photo.pic.pic} alt="The photo picked" /></div>
          <b>Make this a puzzle?</b>
          <div className="kid-ask-row">
            <button className="pill" onClick={() => setPhoto(null)}>No</button>
            <button className="pill" onClick={() => pickPhoto(photo.kid)}>Pick another</button>
            <button className="pill primary" onClick={() => play(photo.pic, photo.kid)}>Yes!</button>
          </div>
        </div>
      )}
      {sizing && (
        <div className="kid-ask pz-ask" role="dialog" aria-label="How many pieces?" style={{ '--kid': kidColor(data.settings, sizing.kid) }} onClick={() => setSizing(null)}>
          <b>How many pieces?</b>
          <SizePick onPick={cut} onAuto={() => cut(null)} />
          <button className="pill" onClick={() => setSizing(null)}>Back</button>
        </div>
      )}
      {busy && <div className="kid-ask pz-ask"><span className="spinner" /><b>Cutting the pieces…</b></div>}
    </div>
  );
}
