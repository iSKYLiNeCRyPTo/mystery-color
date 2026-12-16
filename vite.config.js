import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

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
      registerType: 'autoUpdate',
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
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,woff2}'],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
      },
    }),
  ],
  define: {
    // Short id of the build, shown in Settings (Cloudflare Pages sets the commit).
    __BUILD__: JSON.stringify(BUILD),
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 1500,
  },
});
