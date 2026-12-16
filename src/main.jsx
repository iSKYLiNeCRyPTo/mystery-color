import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import './styles.css';
import { registerSW } from 'virtual:pwa-register';

// Pick up new versions automatically (the page reloads once a new version
// is ready; coloring is saved continuously, so nothing is lost).
// Look for a new version on start, when the app comes back to the screen and
// every half hour while it stays open (an installed app is rarely reloaded).
registerSW({
  immediate: true,
  onRegisteredSW(swUrl, reg) {
    if (!reg) return;
    const check = () => {
      if (!navigator.onLine || reg.installing) return;
      reg.update().catch(() => {});
    };
    check();
    setInterval(check, 30 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
  },
});

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
