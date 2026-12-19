import { useEffect, useMemo, useRef, useState } from 'react';
import { listBooks, importPdf, pageKey, splitKey, scanBook, needsScan, difficultyOf, LEVEL_RANGES } from '../lib/pages.js';
import { dbAll, dbKeys, dbGet, dbPut, dbDel, loadSettings, kidColor } from '../lib/db.js';
import Thumb from './Thumb.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';

const TABS = [
  { id: 'books', label: 'Color by number' },
  { id: 'coloring', label: 'Coloring books' },
  { id: 'wip', label: 'In progress' },
  { id: 'gallery', label: 'Gallery' },
  { id: 'easy', label: 'Easy' },
  { id: 'medium', label: 'Medium' },
  { id: 'hard', label: 'Hard' },
];

const LEVELS = ['easy', 'medium', 'hard'];

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes > 1e9) return (bytes / 1e9).toFixed(1) + ' GB';
  return Math.round(bytes / 1e6) + ' MB';
}

export default function Library() {
  const [books, setBooks] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [usage, setUsage] = useState(null);
  const [progress, setProgress] = useState(new Map()); // key -> { thumb, done }
  const [tab, setTab] = useState(() => { try { return sessionStorage.getItem('mc-tab') || 'books'; } catch { return 'books'; } });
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
      const book = byId.get(g.bookId) || null;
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

  const galleryUrls = useMemo(() => new Map(tab === 'gallery' ? allPictures.map((g) => [g.key, URL.createObjectURL(g.pic)]) : []), [allPictures, tab]);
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

  const pickTab = (t) => {
    setTab(t);
    try { sessionStorage.setItem('mc-tab', t); } catch { /* ignore */ }
  };

  const onPdf = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      const book = await importPdf(file, setStatus, tab === 'coloring' ? 'free' : null);
      setStatus(null);
      go(`/book/${book.id}`);
    } catch (err) {
      console.error(err);
      setStatus(null);
      setError(`Could not import that PDF: ${err.message || err}`);
    }
  };

  // The books on this shelf: color by number, or plain coloring books.
  const shelf = useMemo(() => {
    if (!books || (tab !== 'books' && tab !== 'coloring')) return null;
    return books.filter((b) => (b.style === 'free') === (tab === 'coloring'));
  }, [books, tab]);

  // Pages for the difficulty tabs, easiest first.
  const levelPages = useMemo(() => {
    if (!books || !LEVELS.includes(tab)) return [];
    const out = [];
    for (const b of books) {
      if (b.style === 'free') continue; // levels are for color by number
      const d = difficultyOf(b);
      for (const p of d.pages) if (d.level(p.colors) === tab) out.push({ book: b, page: p.page, colors: p.colors });
    }
    out.sort((a, b) => a.colors - b.colors || a.book.name.localeCompare(b.book.name) || a.page - b.page);
    return out;
  }, [books, tab]);

  const ranges = LEVEL_RANGES;

  return (
    <div className="screen library">
      <header className="topbar">
        <div className="brand"><span className="logo" aria-hidden>◆</span> Mystery Color</div>
      </header>

      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'on' : ''} onClick={() => pickTab(t.id)}>
            {t.label}
            {ranges?.[t.id] && <small>{ranges[t.id]} colors</small>}
          </button>
        ))}
      </div>

      {scanning && LEVELS.includes(tab) && (
        <div className="notice"><span className="spinner" /> Sorting pages of {scanning.name} by difficulty… {scanning.done} of {scanning.total}</div>
      )}

      {shelf && (
        <>
          <div className="lib-actions">
            <button className="big-btn" onClick={() => fileRef.current?.click()}>
              <Icon.book /> <span><b>Import a PDF book</b><small>{tab === 'coloring' ? 'Any coloring book: pick your own colors' : 'Scanned mystery coloring books work best'}</small></span>
            </button>
            <button className="big-btn" onClick={() => go(tab === 'coloring' ? '/drawing' : '/photo')}>
              <Icon.camera /> <span><b>Add a page from a photo</b><small>{tab === 'coloring' ? 'Snap a coloring page you own' : 'Snap a page you own, get its color key'}</small></span>
            </button>
            <input ref={fileRef} type="file" accept="application/pdf,.pdf" hidden onChange={onPdf} />
          </div>

          {status && <div className="notice"><span className="spinner" /> {status}</div>}
          {error && <div className="notice error">{error}</div>}

          {shelf && shelf.length === 0 && !status && (
            <div className="empty">
              <p>{tab === 'coloring' ? 'No coloring books yet. Add one to color with any colors you like.' : 'No books yet.'}</p>
              <p className="muted">Your books and coloring stay on this device. Nothing is uploaded.</p>
            </div>
          )}

          <div className="book-grid">
            {shelf?.map((b) => {
              const started = [...progress.entries()].filter(([k, pr]) => k.startsWith(b.id + ':') && pr.started).length;
              return (
                <div key={b.id} className="book-card">
                  <button className="book-open" onClick={() => go(`/book/${b.id}`)}>
                    {b.pageCount > 0
                      ? <Thumb book={b} page={1} progressThumb={byPage.get(pageKey(b.id, 1))?.thumb} />
                      : <div className="thumb"><div className="thumb-ph"><Icon.camera /></div></div>}
                    <div className="book-meta">
                      <b>{b.name}</b>
                      <small>
                        {b.kind === 'pdf' ? 'PDF' : 'Photos'} · {b.pageCount} page{b.pageCount === 1 ? '' : 's'}
                        {started ? ` · ${started} started` : ''}{b.size ? ` · ${formatSize(b.size)}` : ''}
                      </small>
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}

      {tab === 'wip' && (
        <>
          {books && !inProgress.length && <p className="empty">Nothing in progress. Pages you've started coloring show up here so you can pick up where you left off.</p>}
          <div className="page-grid">
            {inProgress.map(({ key, book, page, pr, kid }) => (
              <button key={key} className="page-tile started wip-tile" style={kid ? { '--kid': kidColor(appSettings, kid) } : undefined} onClick={() => go(`/book/${book.id}/page/${page}`)}>
                {kid && <span className="kid-tag">{kid}</span>}
                <Thumb book={book} page={page} progressThumb={pr.thumb} />
                <span className="page-num">{page}</span>
                <span className="colors-chip">{Math.min(99, Math.round(pr.pct * 100))}% done</span>
                <span className="wip-bar" aria-hidden><span style={{ width: `${Math.min(100, pr.pct * 100)}%` }} /></span>
                {books.length > 1 && <span className="tile-book">{book.name}</span>}
              </button>
            ))}
          </div>
        </>
      )}

      {tab === 'gallery' && (
        <>
          <p className="muted level-note">Every finished picture, newest first. Tap one to see it big.</p>
          {galleryNames.length > 0 && allPictures.length > 0 && (
            <div className="artist-filter">
              <button className={`pill${!who ? ' primary' : ''}`} onClick={() => setWho(null)}>Everyone</button>
              {galleryNames.map((n) => (
                <button key={n} className={`pill${who === n ? ' primary' : ''}`} onClick={() => setWho(n)}>{n}</button>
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

      {LEVELS.includes(tab) && (
        <>
          <p className="muted level-note">
            {tab === 'easy' && 'Pages with 8 colors or fewer. Good for younger kids.'}
            {tab === 'medium' && 'Pages with 9 to 16 colors.'}
            {tab === 'hard' && 'Pages with 17 colors or more. Lots of look-alike shades.'}
          </p>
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

      {shelf && (
        <p className="muted footnote">
          {usage && <>Using {formatSize(usage.usage)} of storage on this device. </>}
          Version {__BUILD__}
        </p>
      )}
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
