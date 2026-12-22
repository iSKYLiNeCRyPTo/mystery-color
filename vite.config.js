import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// A fingerprint of the code that reads the numbers: readings kept on the
// device are used until this changes (not on every new version of the app).
const READER = createHash('sha1').update(['codes', 'fill', 'imageproc'].map((f) => readFileSync(new URL(`./src/lib/${f}.js`, import.meta.url), 'utf8')).join('')).digest('hex').slice(0, 8);

const BUILD = (process.env.CF_PAGES_COMMIT_SHA || 'dev').slice(0, 7);

// version.json (never cached by the service worker) tells an open app which
// version is live, so it can move to it even if its service worker is stuck.
const versionFile = {
  name: 'version-file',
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: 'version.json', source: JSON.stringify({ build: BUILD }) });
  },
};

export default defineConfig({
  // Relative paths: works at a domain root or in a subfolder (e.g. GitHub Pages).
  base: './',
  plugins: [
    react(),
    versionFile,
    VitePWA({
      // A new version downloads in the background and waits; main.jsx starts it
      // when nobody is coloring. (Until then the files in use stay available.)
      registerType: 'prompt',
      injectRegister: false,
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'Mystery Color',
        short_name: 'Mystery Color',
        description: 'Color mystery color-by-number pages from your own PDFs or photos.',
        theme_color: '#1c1c1e',
        background_color: '#1c1c1e',
        display: 'standalone',
        orientation: 'any',
        start_url: './',
        scope: './',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // The page itself always comes from the network when there is one, so
        // it can never point at app files from a version that's gone (a stale
        // saved copy of it stopped the app from starting). Offline, the last
        // copy seen is used. The app's files themselves are saved as before.
        // (index.html too: the offline copy of the page, always the one
        // that goes with these files, so it can't point at files that are gone)
        globPatterns: ['**/*.{js,mjs,css,svg,png,woff2,wasm,html}'],
        globIgnores: ['_pages/**', '_pdf/**', '_*.pdf'],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        navigateFallback: null,
        runtimeCaching: [
          {
            urlPattern: ({ request }) => request.mode === 'navigate',
            handler: 'NetworkFirst',
            options: {
              // a copy per version (an older version's page would point at
              // files that are gone); offline with no copy yet, the page saved
              // with this version's files is used
              cacheName: `mc-pages-${BUILD}`,
              networkTimeoutSeconds: 4,
              matchOptions: { ignoreSearch: true },
              expiration: { maxEntries: 4 },
              precacheFallback: { fallbackURL: 'index.html' },
            },
          },
        ],
      },
    }),
  ],
  define: {
    // Short id of the build, shown in Settings (Cloudflare Pages sets the commit).
    __BUILD__: JSON.stringify(BUILD),
    __READER__: JSON.stringify(READER),
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 1500,
  },
});
