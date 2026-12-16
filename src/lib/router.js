/** Navigate with hash routes (works on any static host, keeps back-swipe working). */
export function go(path) {
  window.location.hash = path.startsWith('#') ? path : '#' + path;
}
