import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import './styles.css';
import { registerSW } from 'virtual:pwa-register';
import { savesDone } from './lib/saves.js';

// Safari on iPad ignores the page's "no zooming" setting: a pinch that starts
// on a toolbar would blow up the whole app and leave it stuck like that.
for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, (e) => e.preventDefault(), { passive: false });

// Look for a new version on start, when the app comes back to the screen and
// every half hour while it stays open (an installed app is rarely reloaded).
// It downloads in the background, then starts once nobody is coloring: right
// away on the shelves, or when the open page is left (its coloring saved
// first). If the service worker is stuck, the app drops it and reloads once,
// straight from the site.
// (or in the middle of a puzzle)
const coloring = () => /^#\/(book\/[^/]+\/page|photo|drawing|make|puzzle\/)/.test(window.location.hash);
let waiting = false;
function whenFree(fn) {
  if (waiting) return;
  waiting = true;
  const go = async () => {
    await sleep(50); // the page being left hands in its save
    await savesDone();
    // (a page may have been opened meanwhile: wait for that one too)
    if (coloring()) { window.addEventListener('hashchange', go, { once: true }); return; }
    await fn();
  };
  if (coloring()) window.addEventListener('hashchange', go, { once: true });
  else go();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let checking = false;
async function checkVersion(reg) {
  if (checking || !navigator.onLine || __BUILD__ === 'dev') return;
  checking = true;
  try {
    const res = await fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const { build } = await res.json();
    if (!build || build === __BUILD__) return;
    await reg?.update().catch(() => {});
    await sleep(20000); // time to download; it then starts by itself
    if (waiting) return;
    const flag = `mc-moved-to-${build}`;
    if (sessionStorage.getItem(flag)) return; // tried once already this session
    sessionStorage.setItem(flag, '1');
    whenFree(async () => {
      await reg?.unregister().catch(() => {});
      window.location.reload();
    });
  } catch {
    // offline or the site is unreachable: try again later
  } finally {
    checking = false;
  }
}

const startNewVersion = registerSW({
  immediate: true,
  onNeedRefresh: () => whenFree(async () => {
    await startNewVersion(); // the page reloads as soon as it takes over
    await sleep(5000);
    window.location.reload();
  }),
  onRegisteredSW(swUrl, reg) {
    const check = () => checkVersion(reg);
    check();
    setInterval(check, 30 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
  },
});

try { localStorage.removeItem('mc-boot-retry'); sessionStorage.removeItem('mc-boot-retry'); } catch { /* ignore */ }

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
