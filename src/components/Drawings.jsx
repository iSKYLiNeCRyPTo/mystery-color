import { useState } from 'react';
import Thumb from './Thumb.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';
import { kidColor } from '../lib/db.js';
import { pageKey } from '../lib/pages.js';
import { newDrawing, deleteDrawing } from '../lib/drawings.js';

const PAPERS = [
  ['#ffffff', 'White'], ['#fbf3df', 'Cream'], ['#fff3a8', 'Yellow'], ['#ffd9b8', 'Peach'], ['#ffcfe0', 'Pink'], ['#e3d3ff', 'Lilac'],
  ['#cfe8ff', 'Sky'], ['#c9f2e4', 'Mint'], ['#d5efb8', 'Green'], ['#d8b98c', 'Craft paper'], ['#1f3a6b', 'Night blue'], ['#1a1a1c', 'Black'],
];

/** The "Draw" tab: start a blank page, and all the drawings made so far. */
export default function Drawings({ book, byPage, artists, settings, onChange }) {
  const [making, setMaking] = useState(false);
  const [paper, setPaper] = useState('#ffffff');
  const [tall, setTall] = useState(() => window.innerHeight > window.innerWidth);
  const [who, setWho] = useState(artists.length === 1 ? artists[0] : null);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const pages = [];
  for (let n = book?.pageCount || 0; n >= 1; n--) if (!book.gone?.includes(n)) pages.push(n);

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const at = await newDrawing(paper, tall, who);
      go(`/book/${at.bookId}/page/${at.n}`);
    } catch (e) {
      console.error(e);
      setBusy(false);
      setError(e?.name === 'QuotaExceededError' ? 'The iPad is out of space for this app.' : "The page couldn't be made. Try again.");
    }
  };

  const remove = async (n) => {
    if (!confirm('Delete this drawing for good? If it was framed with "I\'m done!", the framed picture stays in Pictures.')) return;
    try { await deleteDrawing(book.id, n); setError(''); } catch (e) { console.error(e); setError("The drawing couldn't be deleted. Try again."); }
    onChange();
  };

  return (
    <>
      <div className="draw-head">
        <h2 className="sec-title">Draw</h2>
        {pages.length > 0 && <button className="pill" onClick={() => setRemoving((v) => !v)}>{removing ? 'Done' : <><Icon.trash /> Delete some</>}</button>}
      </div>
      {error && !making && <div className="notice error" role="alert">{error}</div>}
      <div className="draw-grid">
        {!removing && (
          <button className="draw-new" onClick={() => setMaking(true)}><Icon.plus width={44} height={44} /><b>New drawing</b></button>
        )}
        {pages.map((n) => {
          const info = book.photoInfo?.[n] || {}, by = info.artist;
          return (
            <button key={n} className={`draw-tile${removing ? ' removing' : ''}`} style={by ? { '--kid': kidColor(settings, by) } : undefined}
              onClick={() => (removing ? remove(n) : go(`/book/${book.id}/page/${n}`))} aria-label={`${removing ? 'Delete' : 'Open'} drawing ${n}${by ? ` by ${by}` : ''}`}>
              <Thumb book={book} page={n} progressThumb={byPage.get(pageKey(book.id, n))?.thumb} />
              {by && <span className="draw-by">{by}</span>}
              {removing && <span className="draw-x"><Icon.trash /></span>}
            </button>
          );
        })}
      </div>

      {making && (
        <div className="sheet-back" onClick={() => !busy && setMaking(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="New drawing">
            <div className="sheet-head"><b>Pick your paper</b><button className="icon-btn" aria-label="Close" onClick={() => setMaking(false)}><Icon.close /></button></div>
            <div className="paper-grid">
              {PAPERS.map(([c, name]) => <button key={c} className={paper === c ? 'on' : ''} style={{ background: c }} onClick={() => setPaper(c)} aria-label={name} aria-pressed={paper === c} title={name} />)}
              <label className={`paper-any${PAPERS.some(([c]) => c === paper) ? '' : ' on'}`} style={PAPERS.some(([c]) => c === paper) ? undefined : { background: paper }} title="Any color">
                <span className="rainbow" /><input type="color" value={paper} onChange={(e) => setPaper(e.target.value)} aria-label="Any color" />
              </label>
            </div>
            <div className="seg">
              <button className={!tall ? 'on' : ''} aria-pressed={!tall} onClick={() => setTall(false)}>Wide</button>
              <button className={tall ? 'on' : ''} aria-pressed={tall} onClick={() => setTall(true)}>Tall</button>
            </div>
            {artists.length > 1 && (
              <div className="draw-who"><b>Who's drawing?</b>
                {artists.map((n) => <button key={n} className={`pill kid-pill${who === n ? ' primary' : ''}`} style={{ '--kid': kidColor(settings, n) }} aria-pressed={who === n} onClick={() => setWho(n)}>{n}</button>)}
              </div>
            )}
            {error && <div className="notice error" role="alert">{error}</div>}
            <button className="pill primary draw-start" onClick={start} disabled={busy || (artists.length > 1 && !who)}>{busy ? 'Getting the paper…' : 'Start drawing'}</button>
          </div>
        </div>
      )}
    </>
  );
}
