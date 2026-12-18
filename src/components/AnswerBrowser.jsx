import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { bookAnswers, answerTileCanvas } from '../lib/answers.js';

// Every answer picture in the book's answer pages, to pick the one that goes
// with this page. Small pictures are drawn a few at a time, so the first ones
// show right away.
const thumbs = new Map(); // `${bookId}:${i}` -> image URL

export default function AnswerBrowser({ book, current, busy, onPick, onCancel }) {
  const [tiles, setTiles] = useState(null);
  const [, setTick] = useState(0);
  const listRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const a = await bookAnswers(book);
      if (cancelled) return;
      const ts = a?.tiles || [];
      setTiles(ts);
      // the ones around this page's picture first, then the rest in order
      const order = ts.map((_, i) => i);
      if (current >= 0) order.sort((x, y) => Math.abs(x - current) - Math.abs(y - current) || x - y);
      for (const i of order) {
        if (cancelled) return;
        const k = `${book.id}:${i}`;
        if (thumbs.has(k)) continue;
        try {
          const c = await answerTileCanvas(book, i, 300);
          if (!c) continue;
          thumbs.set(k, c.toDataURL('image/jpeg', 0.8));
          c.width = c.height = 0;
        } catch (e) { console.warn('Could not draw answer picture', i, e); }
        if (!cancelled) setTick((t) => t + 1);
      }
    })().catch(() => setTiles([]));
    return () => { cancelled = true; };
  }, [book, current]);

  // start with this page's picture in view
  useEffect(() => {
    if (!tiles || current < 0) return;
    listRef.current?.querySelector(`[data-i="${current}"]`)?.scrollIntoView({ block: 'center' });
  }, [tiles, current]);

  return (
    <div className="keypick answer-browse">
      <div className="keypick-head">
        <b>Pick this page's answer</b>
        <button className="icon-btn sm" onClick={onCancel} title="Close"><Icon.close /></button>
      </div>
      <p className="muted">These are the finished pictures from the back of the book. Tap the one that matches this page.</p>
      {!tiles ? (
        <div className="answer-browse-empty"><span className="spinner" /> Reading the answer pages…</div>
      ) : !tiles.length ? (
        <div className="answer-browse-empty">This book has no answer pages that could be read.</div>
      ) : (
        <div className="answer-browse-grid" ref={listRef}>
          {tiles.map((t, i) => {
            const src = thumbs.get(`${book.id}:${i}`);
            return (
              <button key={i} data-i={i} className={i === current ? 'on' : ''} disabled={busy} onClick={() => onPick(i)}>
                {src ? <img src={src} alt={`Answer picture ${i + 1}`} /> : <span className="answer-browse-wait"><span className="spinner" /></span>}
                <small>{i === current ? 'Now' : `PDF page ${t.page}`}</small>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
