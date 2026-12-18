import { useEffect, useState } from 'react';
import Library from './components/Library.jsx';
import BookView from './components/BookView.jsx';
import Editor from './components/Editor.jsx';
import PhotoImport from './components/PhotoImport.jsx';

// Hash routes keep the back button / iPad back-swipe working on static hosting.
//   #/                       library
//   #/book/:id               page grid
//   #/book/:id/page/:n       editor
//   #/photo[/:bookId]        photo import
function parse() {
  const parts = window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'book' && parts[1]) {
    if (parts[2] === 'page' && parts[3]) return { view: 'editor', bookId: parts[1], page: parseInt(parts[3], 10) || 1 };
    return { view: 'book', bookId: parts[1] };
  }
  if (parts[0] === 'photo') return { view: 'photo', bookId: parts[1] || null };
  return { view: 'library' };
}

export default function App() {
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  switch (route.view) {
    case 'editor': return <Editor key={`${route.bookId}:${route.page}`} bookId={route.bookId} page={route.page} />;
    case 'book': return <BookView key={route.bookId} bookId={route.bookId} />;
    case 'photo': return <PhotoImport key={route.bookId || 'new'} bookId={route.bookId} />;
    default: return <Library />;
  }
}
