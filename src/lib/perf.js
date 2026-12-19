// Timings for tests (?debug in the address): window.__perf gets [label, ms].
const on = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('debug');
export function mark(label) {
  if (!on) return;
  (window.__perf || (window.__perf = [])).push([label, Math.round(performance.now())]);
}
