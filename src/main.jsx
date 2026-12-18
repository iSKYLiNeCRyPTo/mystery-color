import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import './styles.css';
import { registerSW } from 'virtual:pwa-register';

// Look for a new version on start, when the app comes back to the screen and
// every half hour while it stays open (an installed app is rarely reloaded).
// The service worker normally swaps versions by itself (the page then reloads;
// coloring is saved continuously, so nothing is lost). If it hasn't after a
// while, the app drops it and reloads once, straight from the site.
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
    await sleep(20000); // the page reloads by itself if the update goes through
    const flag = `mc-moved-to-${build}`;
    if (sessionStorage.getItem(flag)) return; // tried once already this session
    sessionStorage.setItem(flag, '1');
    await reg?.unregister().catch(() => {});
    window.location.reload();
  } catch {
    // offline or the site is unreachable: try again later
  } finally {
    checking = false;
  }
}

registerSW({
  immediate: true,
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
