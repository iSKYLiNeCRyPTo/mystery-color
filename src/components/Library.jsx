import { useEffect, useMemo, useRef, useState } from 'react';
import { listBooks, importPdf, pageKey, scanBook, needsScan, difficultyOf } from '../lib/pages.js';
import { dbAll, dbKeys } from '../lib/db.js';
import Thumb from './Thumb.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';

const TABS = [
  { id: 'books', label: 'Books' },
  { id: 'easy', label: 'Easy' },
  { id: 'medium', label: 'Medium' },
  { id: 'hard', label: 'Hard' },
];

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

  const refresh = async () => {
    const list = await listBooks();
    if (!alive.current) return;
    setBooks(list);
    const recs = await dbAll('progress');
    const keys = (await dbKeys('progress')).map(String);
    const map = new Map();
    keys.forEach((k, i) => map.set(k, { thumb: recs[i]?.thumb || null, done: (recs[i]?.progress || 0) >= 0.97, started: !!recs[i]?.blob }));
    if (alive.current) setProgress(map);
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
      const book = await importPdf(file, setStatus);
      setStatus(null);
      go(`/book/${book.id}`);
    } catch (err) {
      console.error(err);
      setStatus(null);
      setError(`Could not import that PDF: ${err.message || err}`);
    }
  };

  // Pages for the difficulty tabs, easiest first.
  const levelPages = useMemo(() => {
    if (!books || tab === 'books') return [];
    const out = [];
    for (const b of books) {
      const d = difficultyOf(b);
      for (const p of d.pages) if (d.level(p.colors) === tab) out.push({ book: b, page: p.page, colors: p.colors });
    }
    out.sort((a, b) => a.colors - b.colors || a.book.name.localeCompare(b.book.name) || a.page - b.page);
    return out;
  }, [books, tab]);

  const ranges = useMemo(() => {
    if (!books || books.length !== 1) return null;
    return difficultyOf(books[0]).ranges;
  }, [books]);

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

      {scanning && tab !== 'books' && (
        <div className="notice"><span className="spinner" /> Sorting pages of {scanning.name} by difficulty… {scanning.done} of {scanning.total}</div>
      )}

      {tab === 'books' && (
        <>
          <div className="lib-actions">
            <button className="big-btn" onClick={() => fileRef.current?.click()}>
              <Icon.book /> <span><b>Import a PDF book</b><small>Scanned mystery coloring books work best</small></span>
            </button>
            <button className="big-btn" onClick={() => go('/photo')}>
              <Icon.camera /> <span><b>Add a page from a photo</b><small>Snap a page you own, get its color key</small></span>
            </button>
            <input ref={fileRef} type="file" accept="application/pdf,.pdf" hidden onChange={onPdf} />
          </div>

          {status && <div className="notice"><span className="spinner" /> {status}</div>}
          {error && <div className="notice error">{error}</div>}

          {books && books.length === 0 && !status && (
            <div className="empty">
              <p>No books yet.</p>
              <p className="muted">Your books and coloring stay on this device. Nothing is uploaded.</p>
            </div>
          )}

          <div className="book-grid">
            {books?.map((b) => {
              const started = [...progress.keys()].filter((k) => k.startsWith(b.id + ':')).length;
              return (
                <div key={b.id} className="book-card">
                  <button className="book-open" onClick={() => go(`/book/${b.id}`)}>
                    {b.pageCount > 0
                      ? <Thumb book={b} page={1} progressThumb={progress.get(pageKey(b.id, 1))?.thumb} />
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

      {tab !== 'books' && (
        <>
          <p className="muted level-note">
            {tab === 'easy' && 'Pages with the fewest colors to match. Good for younger kids.'}
            {tab === 'medium' && 'A few more colors to match.'}
            {tab === 'hard' && 'The most colors to match. Lots of look-alike shades.'}
          </p>
          {books && !levelPages.length && !scanning && <p className="empty">No pages here yet.</p>}
          <div className="page-grid">
            {levelPages.map(({ book, page, colors }) => {
              const pr = progress.get(pageKey(book.id, page));
              return (
                <button key={book.id + ':' + page} className={`page-tile ${pr?.started ? 'started' : ''}`} onClick={() => go(`/book/${book.id}/page/${page}`)}>
                  <Thumb book={book} page={page} progressThumb={pr?.thumb} />
                  <span className="page-num">{page}</span>
                  <span className="colors-chip">{colors} colors</span>
                  {pr?.done && <span className="done-chip">✓</span>}
                  {books.length > 1 && <span className="tile-book">{book.name}</span>}
                </button>
              );
            })}
          </div>
        </>
      )}

      {tab === 'books' && (
        <p className="muted footnote">
          {usage && <>Using {formatSize(usage.usage)} of storage on this device. </>}
          Version {__BUILD__}
        </p>
      )}
    </div>
  );
}
