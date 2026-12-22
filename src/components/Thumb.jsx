import { useEffect, useRef, useState } from 'react';
import { getThumb } from '../lib/pages.js';

/** Lazy page thumbnail. Shows saved paint if `progressThumb` is given. */
export default function Thumb({ book, page, progressThumb, className = '' }) {
  const ref = useRef(null);
  const [url, setUrl] = useState(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setVisible(true); io.disconnect(); }
    }, { rootMargin: '300px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let objectUrl = null;
    const src = progressThumb ? Promise.resolve(progressThumb) : getThumb(book, page);
    src.then((blob) => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => alive && setFailed(true));
    return () => { alive = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [visible, book, page, progressThumb]);

  return (
    <div ref={ref} className={`thumb ${className}`}>
      {url ? <img src={url} alt={`Page ${page}`} draggable={false} /> : <div className={`thumb-ph ${failed ? 'failed' : visible ? 'busy' : ''}`}>{failed ? '!' : ''}</div>}
    </div>
  );
}
