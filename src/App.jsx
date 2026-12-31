import { useEffect, useState } from 'react';
import { go } from './lib/router.js';
import Library from './components/Library.jsx';
import BookView from './components/BookView.jsx';
import Editor from './components/Editor.jsx';
import PhotoImport from './components/PhotoImport.jsx';
import MakePage from './components/MakePage.jsx';
import Start from './components/Start.jsx';
import Puzzles from './components/Puzzles.jsx';
import Puzzle from './components/Puzzle.jsx';

// Hash routes keep the back button / iPad back-swipe working on static hosting.
//   #/                       Color or Puzzles? (each time the app starts), then the library
//   #/puzzles                finished pictures to puzzle
//   #/puzzle/:id             a puzzle
//   #/book/:id               page grid
//   #/book/:id/page/:n       editor
//   #/photo[/:bookId]        photo import (color by number)
//   #/drawing[/:bookId]      photo import (plain coloring book)
//   #/make[/:bookId]         make a color by number page from any picture
function parse() {
  const parts = window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'book' && parts[1]) {
    if (parts[2] === 'page' && parts[3]) return { view: 'editor', bookId: parts[1], page: parseInt(parts[3], 10) || 1 };
    return { view: 'book', bookId: parts[1] };
  }
  if (parts[0] === 'photo' || parts[0] === 'drawing') return { view: 'photo', bookId: parts[1] || null, free: parts[0] === 'drawing' };
  if (parts[0] === 'puzzles') return { view: 'puzzles' };
  if (parts[0] === 'puzzle' && parts[1]) return { view: 'puzzle', id: decodeURIComponent(parts[1]) };
  if (parts[0] === 'make') return { view: 'make', bookId: parts[1] || null };
  return { view: 'library' };
}

export default function App() {
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  // Coming back from a page goes to the shelves, not to the question again.
  const [picked, setPicked] = useState(false);
  const coloring = !['library', 'puzzles', 'puzzle'].includes(route.view);
  useEffect(() => { if (coloring) setPicked(true); }, [coloring]);
  const home = () => { setPicked(false); go('/'); };

  switch (route.view) {
    case 'puzzles': return <Puzzles onHome={home} onColor={() => { setPicked(true); go('/'); }} />;
    case 'puzzle': return <Puzzle key={route.id} id={route.id} />;
    case 'editor': return <Editor key={`${route.bookId}:${route.page}`} bookId={route.bookId} page={route.page} />;
    case 'book': return <BookView key={route.bookId} bookId={route.bookId} />;
    case 'photo': return <PhotoImport key={`${route.free ? 'free' : 'cbn'}:${route.bookId || 'new'}`} bookId={route.bookId} free={route.free} />;
    case 'make': return <MakePage key={route.bookId || 'new'} bookId={route.bookId} />;
    default: return picked ? <Library onHome={home} /> : <Start onColor={() => setPicked(true)} onPuzzles={() => go('/puzzles')} />;
  }
}
