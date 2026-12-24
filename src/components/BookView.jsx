import { useEffect, useRef, useState } from 'react';
import { dbGet, dbKeys, dbPut, deleteBook, loadSettings } from '../lib/db.js';
import { DoneChips } from './Library.jsx';
import { closePdf } from '../lib/pdf.js';
import { pageKey, splitKey, scanBook, needsScan, difficultyOf, isColoringPage, pageFacts, isFreeBook, spreadAt, spreadStart } from '../lib/pages.js';
import Thumb from './Thumb.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';
import { notReady, getReady } from '../lib/ready.js';
import { trackSave } from '../lib/saves.js';

export default function BookView({ bookId }) {
  const [book, setBook] = useState(null);
  const [thumbs, setThumbs] = useState({});
  const [missing, setMissing] = useState(false);
  const [doneKeys, setDoneKeys] = useState(new Map());
  const [kidSettings, setKidSettings] = useState(null);
  const [filter, setFilter] = useState('all');
  const [scan, setScan] = useState(null);
  const [showOther, setShowOther] = useState(false);
  const [joinFor, setJoinFor] = useState(null); // page whose joining is being chosen

  useEffect(() => {
    let alive = true;
    (async () => {
      const b = await dbGet('books', bookId);
      if (!alive) return;
      if (!b) { setMissing(true); return; }
      setBook(b);
      // Saved paint thumbnails for this book.
      const keys = (await dbKeys('progress')).map(String).filter((k) => k.startsWith(bookId + ':'));
      // Each page: the latest picture of anyone's coloring, and who finished it.
      const map = {};
      const done = new Map();
      const when = {};
      for (const k of keys) {
        const rec = await dbGet('progress', k);
        const { base, kid } = splitKey(k);
        if (rec?.thumb && (rec.updatedAt || 0) >= (when[base] ?? -1)) { map[base] = rec.thumb; when[base] = rec.updatedAt || 0; }
        if ((rec?.progress || 0) >= 0.97 || rec?.finished) done.set(base, [...(done.get(base) || []), kid || rec.artist || '']);
      }
      setKidSettings(await loadSettings());
      if (!alive) return;
      setThumbs(map);
      setDoneKeys(done);
      // Count each page's colors in the background (once per book).
      if (needsScan(b)) {
        setScan({ done: 0, total: b.pageCount });
        await scanBook(bookId, (d, t) => alive && setScan({ done: d, total: t }));
        if (!alive) return;
        setScan(null);
        setBook(await dbGet('books', bookId));
      }
    })();
    return () => { alive = false; };
  }, [bookId]);

  // Get pages ready: every page worked out ahead of time (see ready.js).
  const [ready, setReady] = useState(null); // { todo, total }
  const [prep, setPrep] = useState(null);   // while it runs: { done, of, left } (left: minutes)
  const [prepNote, setPrepNote] = useState('');
  const prepStop = useRef(null);
  useEffect(() => {
    let alive = true;
    if (book && kidSettings && !scan && !needsScan(book)) notReady(book, kidSettings).then((r) => alive && setReady(r)).catch(() => {});
    else setReady(null);
    return () => { alive = false; };
  }, [book, kidSettings, scan]);
  useEffect(() => () => prepStop.current?.abort(), []); // leaving the book stops it
  const startPrep = async () => {
    if (prepStop.current || !ready?.todo.length) return;
    const stop = new AbortController(), { todo } = ready, t0 = performance.now();
    prepStop.current = stop;
    setPrepNote('');
    setPrep({ done: 0, of: todo.length });
    const run = getReady(book, kidSettings, todo, (done) => {
      if (!stop.signal.aborted) setPrep({ done, of: todo.length, left: Math.ceil(((performance.now() - t0) / done) * (todo.length - done) / 60000) });
    }, stop.signal);
    trackSave(run); // a new version of the app waits for it
    const r = await run.catch((e) => { console.error(e); return null; });
    prepStop.current = null;
    setPrep(null);
    setReady(await notReady(book, kidSettings).catch(() => null));
    setPrepNote(!r ? 'Something went wrong. Tap Get pages ready to carry on.'
      : r.full ? 'The iPad is out of space for this app, so the rest will be worked out when opened.'
        : r.failed ? `Done, but ${r.failed} ${r.failed === 1 ? 'page' : 'pages'} couldn't be prepared.`
          : stop.signal.aborted ? '' : 'All pages are ready.');
  };

  const rename = async () => {
    const name = prompt('Book name', book.name);
    if (!name || !name.trim()) return;
    const next = { ...book, name: name.trim() };
    await dbPut('books', book.id, next);
    setBook(next);
  };

  // Tucked away at the bottom of the page list, and you have to type the
  // book's name, so it can't be deleted by an accidental tap.
  const remove = async () => {
    const typed = prompt(`To delete "${book.name}" and all the coloring in it, type the book's name below.\nThis can't be undone.`);
    if (typed == null) return;
    if (typed.trim().toLowerCase() !== book.name.trim().toLowerCase()) {
      alert('The name didn\'t match, so nothing was deleted.');
      return;
    }
    closePdf(book.id);
    await deleteBook(book.id);
    go('/');
  };

  if (missing) {
    return (
      <div className="screen">
        <header className="topbar"><button className="icon-btn" onClick={() => go('/')}><Icon.back /></button><h1>Not found</h1></header>
        <p className="empty">That book isn't on this device.</p>
      </div>
    );
  }
  if (!book) return <div className="screen center"><span className="spinner" /></div>;

  /** Show or hide one page for the kids, by hand. */
  /** Join page n with the next one as one picture ('h' side by side, 'v' stacked), or keep them apart ('no'). */
  const setJoined = async (n, how) => {
    const fresh = (await dbGet('books', book.id)) || book;
    const next = { ...fresh, joined: { ...(fresh.joined || {}), [n]: how } };
    await dbPut('books', book.id, next);
    setBook(next);
    setJoinFor(null);
  };

  const setShown = async (n, on) => {
    const fresh = (await dbGet('books', book.id)) || book;
    const next = { ...fresh, shown: { ...(fresh.shown || {}), [n]: on } };
    await dbPut('books', book.id, next);
    setBook(next);
  };

  const diff = difficultyOf(book);
  const info = pageFacts(book);
  const all = Array.from({ length: book.pageCount }, (_, i) => i + 1);
  const coloring = all.filter((n) => isColoringPage(book, n));
  const other = all.filter((n) => !isColoringPage(book, n));
  const pages = filter === 'all'
    ? (showOther ? all : coloring)
    : all.filter((n) => info[n]?.coloring && isColoringPage(book, n) && diff.level(info[n].colors) === filter);

  return (
    <div className="screen book-view">
      <header className="topbar">
        <button className="icon-btn" onClick={() => go('/')} title="Library"><Icon.back /></button>
        <h1 onClick={rename} title="Rename">{book.name}</h1>
        {book.made && <button className="pill" onClick={() => go(`/make/${book.id}`)}><Icon.image /> Make another page</button>}
        {book.kind === 'photos' && !book.made && (
          <button className="pill" onClick={() => go(`/${isFreeBook(book) ? 'drawing' : 'photo'}/${book.id}`)}><Icon.camera /> Add photo page</button>
        )}
        {!prep && ready?.todo.length > 0 && (
          <button className="pill" onClick={startPrep} title="Works out every page now, so each one opens quickly. Best while charging.">
            <Icon.sparkle /> Get pages ready ({ready.todo.length})
          </button>
        )}
      </header>
      {prep && (
        <div className="notice prep" role="status">
          <span className="prep-text">
            <b>Getting pages ready: {prep.done} of {prep.of}</b>
            <small>{prep.left ? `About ${prep.left} min left. ` : ''}Best while charging. Keep this screen open; opening a page or leaving pauses it.</small>
            <progress max={prep.of} value={prep.done} />
          </span>
          <button className="pill" onClick={() => { prepStop.current?.abort(); setPrep((v) => v && { ...v, stopping: true }); }} disabled={prep.stopping}>{prep.stopping ? 'Stopping…' : 'Stop'}</button>
        </div>
      )}
      {!prep && prepNote && <div className="notice" onClick={() => setPrepNote('')}>{prepNote}</div>}
      {book.pageCount > 0 && !isFreeBook(book) && (
        <div className="tabs small" role="tablist">
          {['all', 'easy', 'medium', 'hard'].map((f) => (
            <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
              {{ all: 'All pages', easy: 'Easy', medium: 'Medium', hard: 'Hard' }[f]}
              {diff.ranges?.[f] && <small>{diff.ranges[f]} colors</small>}
            </button>
          ))}
        </div>
      )}
      {scan && filter !== 'all' && <div className="notice"><span className="spinner" /> Counting colors on each page… {scan.done} of {scan.total}</div>}
      {book.pageCount === 0 && <p className="empty">No pages yet. Add one from a photo.</p>}
      <div className="page-grid">
        {pages.map((n) => {
          const k = pageKey(book.id, n);
          const on = isColoringPage(book, n);
          return (
            <div key={n} className={`page-wrap ${showOther && !on ? 'hidden-page' : ''}`}>
              <button className={`page-tile ${thumbs[k] ? 'started' : ''}`} onClick={() => go(`/book/${book.id}/page/${n}`)}>
                <Thumb book={book} page={n} progressThumb={thumbs[k]} />
                <span className="page-num">{n}</span>
                {info[n]?.coloring && !isFreeBook(book) && <span className="colors-chip">{info[n].colors} colors</span>}
                {doneKeys.has(k) && <DoneChips by={doneKeys.get(k)} settings={kidSettings} />}
              </button>
              {spreadAt(book, n) && <span className="joined-chip">{n}+{n + 1}</span>}
              {showOther && filter === 'all' && book.kind === 'pdf' && n < book.pageCount && !spreadStart(book, n) && (
                <button className={`join-toggle ${spreadAt(book, n) ? 'on' : ''}`} onClick={() => setJoinFor(n)} title="Join with the next page (a picture printed across two pages)">
                  {spreadAt(book, n) ? `Joined with ${n + 1}` : `Join with ${n + 1}`}
                </button>
              )}
              {showOther && filter === 'all' && (
                <button className={`show-toggle ${on ? 'on' : ''}`} onClick={() => setShown(n, !on)} title={on ? 'Hide this page from the kids' : 'Show this page to the kids'}>
                  {on ? <><Icon.check width={14} height={14} /> Shown</> : <><Icon.plus width={14} height={14} /> Show</>}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {joinFor && (
        <div className="sheet-back" onClick={() => setJoinFor(null)}>
          <div className="sheet join-sheet" onClick={(e) => e.stopPropagation()}>
            <h3>Pages {joinFor} and {joinFor + 1}</h3>
            <p className="footnote">For a picture printed across two pages: they become one page to color, and get one answer.</p>
            <div className="join-options">
              <button className="pill" onClick={() => setJoined(joinFor, 'h')}><span className="join-pic h"><i /><i /></span> Side by side</button>
              <button className="pill" onClick={() => setJoined(joinFor, 'v')}><span className="join-pic v"><i /><i /></span> One above the other</button>
              <button className="pill" onClick={() => setJoined(joinFor, 'no')}>Keep them apart</button>
            </div>
          </div>
        </div>
      )}
      {filter === 'all' && (other.length > 0 || showOther || book.shown) && book.kind === 'pdf' && (
        <div className="other-pages">
          <button className="pill" onClick={() => setShowOther((v) => !v)}>
            {showOther ? 'Done' : other.length ? `Show other pages (${other.length}): ${isFreeBook(book) ? 'cover and other pages' : 'cover, intro, answer key'}` : 'Show, hide or join pages'}
          </button>
          {showOther && <p className="footnote">Tap Show on a page to put it in the book for the kids, or Shown to hide it again.</p>}
        </div>
      )}
      <div className="book-danger">
        <button className="pill danger" onClick={remove}><Icon.trash /> Delete this book</button>
      </div>
    </div>
  );
}
