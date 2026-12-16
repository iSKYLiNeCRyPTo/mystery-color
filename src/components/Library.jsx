import { useEffect, useRef, useState } from 'react';
import { listBooks, importPdf, progressKeys, pageKey } from '../lib/pages.js';
import { deleteBook, dbGet } from '../lib/db.js';
import { closePdf } from '../lib/pdf.js';
import Thumb from './Thumb.jsx';
import { Icon } from './Icons.jsx';
import { go } from '../lib/router.js';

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
  const [covers, setCovers] = useState({});
  const [progress, setProgress] = useState(new Set());
  const fileRef = useRef(null);

  const refresh = async () => {
    const list = await listBooks();
    setBooks(list);
    setProgress(await progressKeys());
    const c = {};
    for (const b of list) {
      const p = await dbGet('progress', pageKey(b.id, 1));
      c[b.id] = p?.thumb || null;
    }
    setCovers(c);
    try {
      const est = await navigator.storage?.estimate?.();
      if (est) setUsage(est);
    } catch { /* ignore */ }
  };

  useEffect(() => { refresh(); }, []);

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

  const onDelete = async (book) => {
    if (!confirm(`Delete "${book.name}" and all your coloring on it? This can't be undone.`)) return;
    closePdf(book.id);
    await deleteBook(book.id);
    refresh();
  };

  return (
    <div className="screen library">
      <header className="topbar">
        <div className="brand"><span className="logo" aria-hidden>◆</span> Mystery Color</div>
      </header>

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
          const started = [...progress].filter((k) => k.startsWith(b.id + ':')).length;
          return (
            <div key={b.id} className="book-card">
              <button className="book-open" onClick={() => go(`/book/${b.id}`)}>
                {b.pageCount > 0
                  ? <Thumb book={b} page={1} progressThumb={covers[b.id]} />
                  : <div className="thumb"><div className="thumb-ph"><Icon.camera /></div></div>}
                <div className="book-meta">
                  <b>{b.name}</b>
                  <small>
                    {b.kind === 'pdf' ? 'PDF' : 'Photos'} · {b.pageCount} page{b.pageCount === 1 ? '' : 's'}
                    {started ? ` · ${started} started` : ''}{b.size ? ` · ${formatSize(b.size)}` : ''}
                  </small>
                </div>
              </button>
              <button className="icon-btn danger" title="Delete book" onClick={() => onDelete(b)}><Icon.trash /></button>
            </div>
          );
        })}
      </div>

      {usage && (
        <p className="muted footnote">
          Using {formatSize(usage.usage)} of storage on this device.
        </p>
      )}
    </div>
  );
}
