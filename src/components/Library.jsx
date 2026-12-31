import { useEffect, useMemo, useRef, useState } from 'react';
import { listBooks, importPdf, pageKey, splitKey, scanBook, needsScan, difficultyOf, LEVEL_RANGES } from '../lib/pages.js';
import { dbAll, dbKeys, dbGet, dbPut, dbDel, loadSettings, kidColor, preparedSize, freeUpSpace } from '../lib/db.js';
import Thumb from './Thumb.jsx';
import Drawings from './Drawings.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';

// Bottom bar: one button for each kind of thing, then what's going on.
const SECTIONS = [
  { id: 'numbers', label: 'Numbers', icon: 'numbers' },
  { id: 'coloring', label: 'Coloring', icon: 'brush' },
  { id: 'draw', label: 'Draw', icon: 'pencil' },
  { id: 'wip', label: 'Keep going', icon: 'clock' },
  { id: 'gallery', label: 'Pictures', icon: 'image' },
];
const LEVEL_INFO = {
  easy: { label: 'Easy', stars: 1, note: 'Pages with 8 colors or fewer. Good for younger kids.' },
  medium: { label: 'Medium', stars: 2, note: 'Pages with 9 to 16 colors.' },
  hard: { label: 'Hard', stars: 3, note: 'Pages with 17 colors or more. Lots of look-alike shades.' },
};

const LEVELS = ['easy', 'medium', 'hard'];

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes > 1e9) return (bytes / 1e9).toFixed(1) + ' GB';
  return Math.round(bytes / 1e6) + ' MB';
}

/** Pages made ready take room; they can go and be worked out again. Coloring and books are never touched. */
function Storage({ onFreed }) {
  const [state, setState] = useState(null); // null, 'busy', or { pages, bytes }
  const [note, setNote] = useState('');
  const look = async () => {
    setNote('');
    setState('busy');
    try { setState(await preparedSize()); } catch (e) { console.error(e); setState(null); setNote("Couldn't check right now. Try again."); }
  };
  const clear = async () => {
    setState('busy');
    try { await freeUpSpace(); onFreed(); setNote('Done. Pages will be prepared again when opened.'); } catch (e) { console.error(e); setNote("Couldn't clear them. Try again."); }
    setState(null);
  };
  return (
    <div className="storage-box">
      {!state && <button className="pill" onClick={look}>Free up space</button>}
      {state === 'busy' && <span className="muted">Checking…</span>}
      {state?.pages === 0 && <span className="muted">Nothing to clear: no prepared pages.</span>}
      {state?.pages > 0 && (
        <>
          <p className="muted">{state.pages} prepared {state.pages === 1 ? 'page uses' : 'pages use'} {formatSize(state.bytes) === '0 MB' ? 'less than 1 MB' : formatSize(state.bytes)}. Clearing them keeps all books and coloring, but those pages open slower the next time.</p>
          <button className="pill" onClick={clear}>Clear prepared pages</button> <button className="pill" onClick={() => setState(null)}>Keep them</button>
        </>
      )}
      {note && <p className="muted" role="status">{note}</p>}
    </div>
  );
}

export default function Library({ onHome }) {
  const [books, setBooks] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [usage, setUsage] = useState(null);
  const [progress, setProgress] = useState(new Map()); // key -> { thumb, done }
  const [section, setSection] = useState(() => {
    let t = null;
    try { t = sessionStorage.getItem('mc-section'); } catch { /* ignore */ }
    return SECTIONS.some((x) => x.id === t) ? t : 'numbers';
  });
  // Numbers tab: whole books, or single pages by how hard they are
  const [byLevel, setByLevelState] = useState(() => { try { return sessionStorage.getItem('mc-by-level') === '1'; } catch { return false; } });
  const setByLevel = (on) => { setByLevelState(on); try { sessionStorage.setItem('mc-by-level', on ? '1' : ''); } catch { /* ignore */ } };
  const [level, setLevelState] = useState(() => { try { const l = sessionStorage.getItem('mc-level'); return LEVELS.includes(l) ? l : 'easy'; } catch { return 'easy'; } });
  const setLevel = (l) => { setLevelState(l); try { sessionStorage.setItem('mc-level', l); } catch { /* ignore */ } };
  const [adding, setAdding] = useState(false);     // the "Add a book" sheet
  const [coverFor, setCoverFor] = useState(null);  // book whose cover is being picked
  const importStyle = useRef(null);
  const [scanning, setScanning] = useState(null); // { name, done, total }
  const fileRef = useRef(null);
  const alive = useRef(true);
  const [viewing, setViewing] = useState(null); // a gallery picture shown big
  const [kept, setKept] = useState([]);          // pictures kept when a page was started over
  const [artists, setArtists] = useState([]);    // who colors (from settings)
  const [appSettings, setAppSettings] = useState(null);
  const [who, setWho] = useState(null);          // gallery filter: one artist, or everyone

  // Finished pictures, newest first: pages finished now, and the ones kept
  // when a page was started over.
  const allPictures = useMemo(() => {
    if (!books) return [];
    const byId = new Map(books.map((b) => [b.id, b]));
    const out = [];
    for (const [k, pr] of progress) {
      if (!pr.done && !pr.finished) continue;
      const { bookId, page, kid } = splitKey(k);
      const book = byId.get(bookId);
      const pic = pr.art || pr.thumb;
      if (!book || !pic) continue;
      out.push({ key: k, book, bookName: book.name, page, pic, when: pr.updatedAt, artist: kid || pr.artist, fixed: !!kid });
    }
    for (const g of kept) {
      if (!g.art) continue;
      const from = byId.get(g.bookId), book = from && !from.gone?.includes(g.page) ? from : null;
      out.push({ key: `kept:${g.id}`, keptId: g.id, book, bookName: book?.name || g.bookName || 'A book', page: g.page, pic: g.art, when: g.when, artist: g.artist });
    }
    return out.sort((a, b) => b.when - a.when);
  }, [books, progress, kept]);
  const gallery = useMemo(() => (who ? allPictures.filter((g) => g.artist === who) : allPictures), [allPictures, who]);
  const galleryNames = useMemo(() => {
    const names = [...artists];
    for (const g of allPictures) if (g.artist && !names.includes(g.artist)) names.push(g.artist);
    return names;
  }, [artists, allPictures]);

  /** Set who colored a gallery picture. */
  const setPictureArtist = async (g, name) => {
    if (g.keptId) {
      const rec = await dbGet('gallery', g.keptId);
      if (rec) await dbPut('gallery', g.keptId, { ...rec, artist: name });
    } else {
      const rec = await dbGet('progress', g.key);
      if (rec) await dbPut('progress', g.key, { ...rec, artist: name });
    }
    setViewing({ ...g, artist: name });
    refresh();
  };

  const deleteKept = async (g) => {
    if (!g.keptId || !confirm('Delete this picture from the Gallery?')) return;
    await dbDel('gallery', g.keptId);
    setViewing(null);
    refresh();
  };

  // Pages started but not finished, most recently colored first.
  const inProgress = useMemo(() => {
    if (!books) return [];
    const byId = new Map(books.map((b) => [b.id, b]));
    const out = [];
    for (const [k, pr] of progress) {
      if (!pr.started || pr.done || pr.finished || !(pr.pct > 0)) continue;
      const { bookId, page, kid } = splitKey(k);
      const book = byId.get(bookId);
      if (!book || !page) continue;
      out.push({ key: k, book, page, pr, kid: kid || pr.artist });
    }
    return out.sort((a, b) => b.pr.updatedAt - a.pr.updatedAt);
  }, [books, progress]);

  // Each page's progress across kids: the latest picture, and who finished it.
  const byPage = useMemo(() => {
    const m = new Map();
    for (const [k, pr] of progress) {
      const { base, kid } = splitKey(k);
      let e = m.get(base);
      if (!e) m.set(base, (e = { thumb: null, when: -1, started: false, done: false, doneBy: [] }));
      if (pr.thumb && pr.updatedAt > e.when) { e.thumb = pr.thumb; e.when = pr.updatedAt; }
      if (pr.started) e.started = true;
      if (pr.done || pr.finished) { e.done = true; e.doneBy.push(kid || pr.artist || ''); }
    }
    return m;
  }, [progress]);

  const galleryUrls = useMemo(() => new Map(section === 'gallery' ? allPictures.map((g) => [g.key, URL.createObjectURL(g.pic)]) : []), [allPictures, section]);
  useEffect(() => () => { for (const u of galleryUrls.values()) URL.revokeObjectURL(u); }, [galleryUrls]);

  const sharePicture = async (g) => {
    const name = `${g.bookName.replace(/[^\w\s.-]/g, '')} - page ${g.page}.jpg`;
    const file = new File([g.pic], name, { type: g.pic.type || 'image/jpeg' });
    const touch = navigator.maxTouchPoints > 1 || /iPad|iPhone|Android/i.test(navigator.userAgent);
    if (touch && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; }
      catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(g.pic);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };

  const refresh = async () => {
    const list = await listBooks();
    if (!alive.current) return;
    setBooks(list);
    const recs = await dbAll('progress');
    const keys = (await dbKeys('progress')).map(String);
    const map = new Map();
    keys.forEach((k, i) => map.set(k, {
      thumb: recs[i]?.thumb || null, art: recs[i]?.art || null, done: (recs[i]?.progress || 0) >= 0.97,
      started: !!recs[i]?.blob, pct: recs[i]?.progress || 0, finished: !!recs[i]?.finished, updatedAt: recs[i]?.updatedAt || 0,
      artist: recs[i]?.artist || null,
    }));
    if (alive.current) setProgress(map);
    // finished pictures kept when a page was started over
    try {
      const kept = await dbAll('gallery');
      const ids = (await dbKeys('gallery')).map(String);
      if (alive.current) setKept(kept.map((g, i) => ({ ...g, id: ids[i] })));
    } catch { /* older database */ }
    try { const st = await loadSettings(); if (alive.current) { setArtists(st.artists || []); setAppSettings(st); } } catch { /* ignore */ }
    try {
      const est = await navigator.storage?.estimate?.();
      if (est && alive.current) setUsage(est);
    } catch { /* ignore */ }
  };

  // Sort pages by difficulty in the background, one book at a time.
  const scanAll = async () => {
    const list = await listBooks();
    for (const b of list) {
      if (!alive.current) return;
      if (!b.pageCount || !needsScan(b)) continue;
      setScanning({ name: b.name, done: 0, total: b.pageCount });
      await scanBook(b.id, (done, total) => {
        if (alive.current) setScanning({ name: b.name, done, total });
      });
      if (alive.current) setBooks(await listBooks());
    }
    if (alive.current) setScanning(null);
  };

  useEffect(() => {
    alive.current = true;
    refresh().then(scanAll);
    return () => { alive.current = false; };
  }, []);

  const pickSection = (t) => {
    setSection(t);
    setViewing(null);
    try { sessionStorage.setItem('mc-section', t); } catch { /* ignore */ }
    window.scrollTo(0, 0);
  };

  const pickPdf = (style) => {
    importStyle.current = style;
    setAdding(false);
    fileRef.current?.click();
  };

  /** Show page n of the PDF as the book's cover. */
  const setCover = async (book, n) => {
    const rec = await dbGet('books', book.id);
    if (rec) await dbPut('books', book.id, { ...rec, coverPage: n });
    setCoverFor(null);
    refresh();
  };

  const onPdf = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      const book = await importPdf(file, setStatus, importStyle.current);
      setStatus(null);
      go(`/book/${book.id}`);
    } catch (err) {
      console.error(err);
      setStatus(null);
      setError(`Could not import that PDF: ${err.message || err}`);
    }
  };

  const shelf = useMemo(() => {
    if (!books || (section !== 'numbers' && section !== 'coloring')) return null;
    return books.filter((b) => !b.draw && (b.style === 'free') === (section === 'coloring'));
  }, [books, section]);

  // How far each book is: pages finished and pages being colored.
  const bookStats = useMemo(() => {
    const m = new Map();
    for (const [base, e] of byPage) {
      const { bookId } = splitKey(base);
      let st = m.get(bookId);
      if (!st) m.set(bookId, (st = { done: 0, going: 0 }));
      if (e.done) st.done++; else if (e.started) st.going++;
    }
    return m;
  }, [byPage]);

  // Pages for the difficulty levels, easiest first.
  const levelPages = useMemo(() => {
    if (!books || section !== 'numbers' || !byLevel) return [];
    const out = [];
    for (const b of books) {
      if (b.style === 'free') continue; // levels are for color by number
      const d = difficultyOf(b);
      for (const p of d.pages) if (d.level(p.colors) === level) out.push({ book: b, page: p.page, colors: p.colors });
    }
    out.sort((a, b) => a.colors - b.colors || a.book.name.localeCompare(b.book.name) || a.page - b.page);
    return out;
  }, [books, section, byLevel, level]);

  const ranges = LEVEL_RANGES;

  // pages being colored, of the kind this tab is about
  const going = inProgress.filter((x) => !x.book.draw && (x.book.style === 'free') === (section === 'coloring'));
  const keepGoing = going.slice(0, 12);
  const drawBook = books?.find((b) => b.draw) || null;
  const free = section === 'coloring';

  const wipTile = ({ key, book, page, pr, kid }) => (
    <button key={key} className="page-tile started wip-tile" style={kid ? { '--kid': kidColor(appSettings, kid) } : undefined} onClick={() => go(`/book/${book.id}/page/${page}`)}>
      {kid && <span className="kid-tag">{kid}</span>}
      <Thumb book={book} page={page} progressThumb={pr.thumb} />
      <span className="page-num">{page}</span>
      <span className="colors-chip">{Math.min(99, Math.round(pr.pct * 100))}% done</span>
      <span className="wip-bar" aria-hidden><span style={{ width: `${Math.min(100, pr.pct * 100)}%` }} /></span>
      {books.length > 1 && <span className="tile-book">{book.name}</span>}
    </button>
  );

  return (
    <div className="screen library has-nav">
      <header className="topbar home-top">
        <button className="icon-btn" onClick={onHome} aria-label="Color or puzzles"><Icon.back /></button>
        <div className="brand"><span className="logo" aria-hidden>◆</span> Mystery Color</div>
      </header>

      {status && <div className="notice"><span className="spinner" /> {status}</div>}
      {error && <div className="notice error">{error}</div>}
      <input ref={fileRef} type="file" accept="application/pdf,.pdf" hidden onChange={onPdf} />

      {(section === 'numbers' || section === 'coloring') && (
        <>
          <div className="tab-head">
            <h2 className="sec-title">{free ? 'Coloring books' : 'Color by number'}</h2>
            {!free && shelf?.length > 0 && (
              <div className="seg tab-seg">
                <button className={!byLevel ? 'on' : ''} aria-pressed={!byLevel} onClick={() => setByLevel(false)}>Books</button>
                <button className={byLevel ? 'on' : ''} aria-pressed={byLevel} onClick={() => setByLevel(true)}>Pick a page</button>
              </div>
            )}
            {shelf?.length > 0 && <button className="pill" onClick={() => setAdding(true)}><Icon.plus /> Add a book</button>}
          </div>

          {shelf && !shelf.length && !status && (
            <div className="empty">
              <p>{free ? 'No coloring books yet.' : 'No color by number books yet.'}</p>
              <button className="pill primary" onClick={() => setAdding(true)}><Icon.plus /> Add a book</button>
              <p className="muted">Your books and coloring stay on this device. Nothing is uploaded.</p>
            </div>
          )}

          {(free || !byLevel) && shelf?.length > 0 && (
            <>
              {keepGoing.length > 0 && (
                <section className="home-sec">
                  <div className="sec-head">
                    <h3>Keep coloring</h3>
                    {going.length > keepGoing.length && <button className="link-btn" onClick={() => pickSection('wip')}>See all {going.length}</button>}
                  </div>
                  <div className="strip">{keepGoing.map(wipTile)}</div>
                </section>
              )}
              <section className="home-sec">
                {keepGoing.length > 0 && <div className="sec-head"><h3>All books</h3></div>}
                <div className="shelf">
                  {shelf.map((b) => (
                    <BookCard key={b.id} book={b} stats={bookStats.get(b.id)} onOpen={() => go(`/book/${b.id}`)} onCover={() => setCoverFor(b)} />
                  ))}
                </div>
              </section>
              <div className="grownups">
                <p className="muted footnote">
                  Press and hold a cover to change it.<br />
                  {usage && <>Using {formatSize(usage.usage)} of storage on this device. </>}
                  Version {__BUILD__}
                </p>
                <Storage onFreed={() => navigator.storage?.estimate?.().then(setUsage)} />
              </div>
            </>
          )}
        </>
      )}

      {section === 'draw' && books && <Drawings key={artists.join()} book={drawBook} byPage={byPage} artists={artists} settings={appSettings} onChange={refresh} />}

      {section === 'wip' && (
        <>
          <h2 className="sec-title">Keep going</h2>
          {books && !inProgress.length && <p className="empty">Nothing in progress. Pages you've started coloring show up here so you can pick up where you left off.</p>}
          <div className="page-grid">{inProgress.map(wipTile)}</div>
        </>
      )}

      {section === 'numbers' && byLevel && shelf?.length > 0 && (
        <>
          <div className="level-pick">
            {LEVELS.map((l) => (
              <button key={l} className={`level-btn lv-${l}${level === l ? ' on' : ''}`} onClick={() => setLevel(l)} aria-pressed={level === l}>
                <span className="level-stars" aria-hidden>{Array.from({ length: LEVEL_INFO[l].stars }, (_, i) => <Icon.star key={i} />)}</span>
                <b>{LEVEL_INFO[l].label}</b>
                {ranges?.[l] && <small>{ranges[l]} colors</small>}
              </button>
            ))}
          </div>
          {scanning && <div className="notice"><span className="spinner" /> Sorting pages of {scanning.name} by difficulty… {scanning.done} of {scanning.total}</div>}
          <p className="muted level-note">{LEVEL_INFO[level].note}</p>
          {books && !levelPages.length && !scanning && <p className="empty">No pages here yet.</p>}
          <div className="page-grid">
            {levelPages.map(({ book, page, colors }) => {
              const pr = byPage.get(pageKey(book.id, page));
              return (
                <button key={book.id + ':' + page} className={`page-tile ${pr?.started ? 'started' : ''}`} onClick={() => go(`/book/${book.id}/page/${page}`)}>
                  <Thumb book={book} page={page} progressThumb={pr?.thumb} />
                  <span className="page-num">{page}</span>
                  <span className="colors-chip">{colors} colors</span>
                  {pr?.done && <DoneChips by={pr.doneBy} settings={appSettings} />}
                  {books.length > 1 && <span className="tile-book">{book.name}</span>}
                </button>
              );
            })}
          </div>
        </>
      )}

      {section === 'gallery' && (
        <>
          <h2 className="sec-title">Pictures</h2>
          {galleryNames.length > 0 && allPictures.length > 0 && (
            <div className="artist-filter">
              <button className={`pill${!who ? ' primary' : ''}`} onClick={() => setWho(null)}>Everyone</button>
              {galleryNames.map((n) => (
                <button key={n} className={`pill kid-pill${who === n ? ' primary' : ''}`} style={{ '--kid': kidColor(appSettings, n) }} onClick={() => setWho(n)}>{n}</button>
              ))}
            </div>
          )}
          {books && !gallery.length && <p className="empty">{who ? `No finished pictures by ${who} yet.` : 'No finished pictures yet. They show up here when a page is all colored in.'}</p>}
          <div className="gallery-grid">
            {gallery.map((g) => (
              <button key={g.key} className={`gallery-tile${g.artist ? ' framed' : ''}`} style={g.artist ? { '--kid': kidColor(appSettings, g.artist) } : undefined} onClick={() => setViewing(g)}>
                <img src={galleryUrls.get(g.key)} alt={`${g.bookName}, page ${g.page}`} loading="lazy" />
                <span className="gallery-cap">
                  {g.artist && <b>{g.artist}</b>}
                  {g.artist ? ' · ' : ''}{books.length > 1 ? `${g.bookName} · ` : ''}Page {g.page}
                </span>
              </button>
            ))}
          </div>
          {viewing && (
            <div className="viewer" onClick={() => setViewing(null)}>
              <img src={galleryUrls.get(viewing.key)} alt={`${viewing.bookName}, page ${viewing.page}`} onClick={(e) => e.stopPropagation()}
                className={viewing.artist ? 'framed' : ''} style={viewing.artist ? { '--kid': kidColor(appSettings, viewing.artist) } : undefined} />
              <div className="viewer-bar" onClick={(e) => e.stopPropagation()}>
                <span>{viewing.artist ? `${viewing.artist} · ` : ''}{viewing.bookName} · Page {viewing.page}</span>
                {viewing.book && <button className="pill" onClick={() => go(`/book/${viewing.book.id}/page/${viewing.page}`)}>Open the page</button>}
                <button className="pill" onClick={() => sharePicture(viewing)}><Icon.share /> Save</button>
                {viewing.keptId && <button className="pill danger" onClick={() => deleteKept(viewing)}><Icon.trash /> Delete</button>}
                <button className="pill" onClick={() => setViewing(null)}>Close</button>
              </div>
              {galleryNames.length > 0 && !viewing.fixed && (
                <div className="viewer-bar" onClick={(e) => e.stopPropagation()}>
                  <span>Colored by</span>
                  {galleryNames.map((n) => (
                    <button key={n} className={`pill${viewing.artist === n ? ' primary' : ''}`} onClick={() => setPictureArtist(viewing, viewing.artist === n ? null : n)}>{n}</button>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}

      <nav className="bottom-nav" role="tablist">
        {SECTIONS.map((t) => {
          const I = Icon[t.icon];
          const count = t.id === 'wip' ? inProgress.length : 0;
          return (
            <button key={t.id} role="tab" aria-selected={section === t.id} className={section === t.id ? 'on' : ''} onClick={() => pickSection(t.id)}>
              <span className="nav-ico"><I />{count > 0 && <span className="nav-badge">{count}</span>}</span>
              <span>{t.label}</span>
            </button>
          );
        })}
      </nav>

      {adding && (
        <div className="sheet-back" onClick={() => setAdding(false)}>
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head"><b>Add a book</b><button className="icon-btn" aria-label="Close" onClick={() => setAdding(false)}><Icon.close /></button></div>
            {!free && <><h3>Color by number</h3>
            <div className="lib-actions">
              <button className="big-btn" onClick={() => pickPdf(null)}><Icon.book /> <span><b>Import a PDF book</b><small>Scanned mystery coloring books work best</small></span></button>
              <button className="big-btn" onClick={() => go('/make')}><Icon.image /> <span><b>Make one from a picture</b><small>Any photo or drawing becomes a page with numbers</small></span></button>
              <button className="big-btn" onClick={() => go('/photo')}><Icon.camera /> <span><b>Add a page from a photo</b><small>Snap a page you own, get its color key</small></span></button>
            </div>
            </>}
            {free && <><h3>Coloring book</h3>
            <div className="lib-actions">
              <button className="big-btn" onClick={() => pickPdf('free')}><Icon.book /> <span><b>Import a PDF book</b><small>Any coloring book: pick your own colors</small></span></button>
              <button className="big-btn" onClick={() => go('/drawing')}><Icon.camera /> <span><b>Add a page from a photo</b><small>Snap a coloring page you own</small></span></button>
            </div>
            </>}
            <p className="muted small">Your books and coloring stay on this device. Nothing is uploaded.</p>
          </div>
        </div>
      )}

      {coverFor && (
        <div className="sheet-back" onClick={() => setCoverFor(null)}>
          <div className="sheet tall" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-head">
              <span><b>Pick the cover</b><small className="muted"> · {coverFor.name}</small></span>
              <button className="icon-btn" aria-label="Close" onClick={() => setCoverFor(null)}><Icon.close /></button>
            </div>
            <p className="muted small">Tap the page to show on the shelf.</p>
            <div className="cover-grid">
              {Array.from({ length: coverFor.pageCount || 0 }, (_, i) => i + 1).map((n) => (
                <button key={n} className={`cover-opt${(coverFor.coverPage || 1) === n ? ' on' : ''}`} onClick={() => setCover(coverFor, n)}>
                  <Thumb book={coverFor} page={n} />
                  <span className="page-num">{n}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** A book on the shelf. Tap opens it; press and hold (or right-click) picks its cover. */
function BookCard({ book, stats, onOpen, onCover }) {
  const timer = useRef(null);
  const held = useRef(false);
  const start = useRef(null);
  const clear = () => { clearTimeout(timer.current); timer.current = null; };
  useEffect(() => clear, []);
  const canPick = book.pageCount > 0;

  const handlers = {
    onPointerDown: (e) => {
      held.current = false;
      start.current = [e.clientX, e.clientY];
      clear();
      if (!canPick) return;
      timer.current = setTimeout(() => {
        held.current = true;
        try { navigator.vibrate?.(15); } catch { /* ignore */ }
        onCover();
      }, 550);
    },
    onPointerMove: (e) => {
      if (start.current && Math.hypot(e.clientX - start.current[0], e.clientY - start.current[1]) > 10) clear();
    },
    onPointerUp: clear,
    onPointerLeave: clear,
    onPointerCancel: clear,
    onContextMenu: (e) => { e.preventDefault(); if (canPick && !held.current) { clear(); onCover(); } },
    onClick: () => { if (held.current) { held.current = false; return; } onOpen(); },
  };

  return (
    <div className="book-card">
      <button className="book-open" {...handlers}>
        <div className="cover-wrap">
          {canPick
            ? <Thumb book={book} page={book.coverPage || 1} />
            : <div className="thumb"><div className="thumb-ph"><Icon.camera /></div></div>}
          {stats?.done > 0 && <span className="cover-badge">✓ {stats.done}</span>}
        </div>
        <div className="book-meta">
          <b>{book.name}</b>
          <small>
            {book.pageCount} page{book.pageCount === 1 ? '' : 's'}
            {stats?.going ? ` · ${stats.going} going` : ''}
          </small>
        </div>
      </button>
    </div>
  );
}

/** ✓ marks for a finished page, one per kid who finished it, in their color. */
export function DoneChips({ by, settings }) {
  const kids = [...new Set(by)];
  return (
    <span className="done-chips">
      {kids.map((k) => (
        <span key={k || '-'} className="done-chip" style={k ? { background: kidColor(settings, k) } : undefined} title={k ? `${k} finished it` : 'Finished'}>✓</span>
      ))}
    </span>
  );
}
