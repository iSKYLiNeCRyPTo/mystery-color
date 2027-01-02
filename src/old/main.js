// The version for old iPads (iOS 12): the same app, with what their Safari is
// missing filled in first. Built on its own into /old/ (see vite.config.js);
// the page sends old iPads there, and nothing here reaches newer ones.
import './polyfills.js';
import './pointers.js';
import './css.js';
import '../main.jsx';
