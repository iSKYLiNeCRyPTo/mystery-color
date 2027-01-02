import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import oldSafari from './src/old/postcss.js';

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

// `--mode old` builds the version for old iPads (iOS 12) into dist/old: see
// src/old. The normal page sends browsers there that can't run the normal one.
const SEND_OLD = `<script>
      // An old iPad (iOS 12) can't run this version: it has one of its own.
      (function () {
        var old = !window.PointerEvent || !window.ResizeObserver;
        try { new Function('return window?.x ?? 1'); } catch (e) { old = true; }
        if (old && location.protocol !== 'file:') { window.__leaving = true; location.replace('./old/' + location.hash); }
      })();
    </script>`;
const pageFor = (old) => ({
  name: 'page-for',
  transformIndexHtml: {
    order: 'pre',
    handler: (html) => (old ? html.replace('/src/main.jsx', '/src/old/main.js') : html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    ${SEND_OLD}`)),
  },
});
const OLD_PARTS = [
  { find: 'pdfjs-dist/legacy/build/pdf.mjs', replacement: fileURLToPath(new URL('./src/old/pdfjs.js', import.meta.url)) },
  { find: /^pdfjs-dist\/legacy\/build\/pdf\.worker\.min\.mjs/, replacement: 'pdfjs-old/legacy/build/pdf.worker.min.js' },
];
// (background workers need the missing parts as well)
const oldWorkers = { name: 'old-workers', enforce: 'pre', transform: (code, id) => (/src\/lib\/\w+\.worker\.js/.test(id) ? `import '../old/worker-polyfills.js';\n${code}` : null) };

// Photos come out sideways there without this. (Put in by the build: changing
// imageproc.js itself would make every iPad read all its pages again, see READER)
const UPRIGHT = 'ctx.drawImage(img, 0, 0, c.width, c.height);\n    return c;\n  } finally {';
const oldPhotos = {
  name: 'old-photos', enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/src/lib/imageproc.js')) return null;
    if (code.split(UPRIGHT).length !== 2) this.error('fileToCanvas changed: old iPads would get sideways photos');
    return code.replace(UPRIGHT, UPRIGHT.replace('return c;', 'return window.__upright ? await window.__upright(file, c) : c;'));
  },
};

export default defineConfig(({ mode }) => { const old = mode === 'old'; return {
  // Relative paths: works at a domain root or in a subfolder (e.g. GitHub Pages).
  base: './',
  plugins: [
    react(),
    pageFor(old),
    old && oldPhotos,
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
        ...(old ? { babelPresetEnvTargets: ['safari >= 12'] } : {}),
        globIgnores: ['old/**', ...(old ? ['pdfjs/wasm/**'] : []), '_pages/**', '_pdf/**', '_*.pdf'],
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
    __OLD__: JSON.stringify(old),
  },
  build: {
    target: old ? 'safari12' : 'es2020',
    chunkSizeWarningLimit: 1500,
    ...(old ? { outDir: 'dist/old', cssTarget: 'safari12' } : {}),
  },
  ...(old ? {
    resolve: { alias: OLD_PARTS },
    css: { postcss: { plugins: [oldSafari()] } },
    worker: { format: 'iife', plugins: () => [oldWorkers] },
  } : {}),
}; });
