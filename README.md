# Mystery Color

A web app (PWA) for coloring mystery color-by-number pages, in the spirit of Procreate.

- **Import a PDF book.** The PDF is stored in the browser (IndexedDB) and read in slices, so 200 MB+ scanned books work, including on iPad.
- **Add a page from a photo.** Take or choose a photo of a page you own, then drag the four corners onto the page. The app straightens it, removes shadows and color cast, and deepens the lines so fills hold.
- **Color key detection.** The color strip at the bottom of each page is read automatically, and each swatch gets the codes 1–9, 0, A, B, C… You can change any color or code, add colors, or re-read the key from the palette's **Edit** button.
- **Tools:** tap-to-fill (stops at the lines and also covers the printed code inside a shape), marker with Pencil pressure, eraser, eyedropper (works on your paint or on the printed key), move, and a "stay inside the lines" toggle for the marker and eraser.
- **Navigation:** pinch to zoom and pan, Ctrl/⌘-scroll or the mouse wheel to zoom, Space+drag to pan. Once an Apple Pencil is detected, fingers move the page and the Pencil colors.
- **Saving:** undo and redo, autosave of every page, PNG export (on iPad this opens the share sheet), and offline use after the first visit.

Nothing is uploaded anywhere. Books, photos and your coloring stay on the device that imported them.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
```

## Build & deploy

```bash
npm run build      # static site in dist/
```

**GitHub Pages (easiest):**
1. Create a repo (for example `mystery-color`) and push this folder's contents to `main`. `package.json` must be at the top level of the repo.
2. In the repo, open Settings → Pages → Source and choose **GitHub Actions**.
3. The included workflow (`.github/workflows/deploy.yml`) builds the site and publishes it on every push. It will be at `https://<user>.github.io/mystery-color/`.

**Cloudflare Pages:** set the build command to `npm run build` and the output directory to `dist`. The app uses hash routes (`#/book/...`), so it needs no rewrite rules. Asset paths are relative, so it also works in a subfolder. Netlify, Firebase Hosting and any other static host work the same way.

The app must be served over HTTPS for the camera, offline mode and install-to-home-screen to work. Every host above gives you HTTPS.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| G / B / E / I / H | Fill / Marker / Eraser / Eyedropper / Move |
| [ and ] | Marker size |
| Ctrl/⌘+Z, Shift+Ctrl/⌘+Z | Undo / Redo |
| Space + drag | Move the page |
| 0, +, − | Fit, zoom in, zoom out |

## Tuning (Settings ⚙ in the editor)

- **Line darkness:** how dark the scanned lines are drawn over your color.
- **Fill edge sensitivity:** how light a gray still counts as a line for fills.
- **Close line gaps:** raise this if a fill leaks into a neighboring shape. Photo pages already get +1.
- **Fill covers the printed codes:** fills paint under the little numbers and letters.
- **Detail:** the working resolution. Use Standard on older iPads.

## Project layout

```
src/
  lib/db.js          IndexedDB storage (books, files, progress, thumbs, settings)
  lib/pdf.js         pdf.js with range loading from a Blob
  lib/pages.js       page loading, PDF import, photo pages, thumbnail queue
  lib/fill.js        scanline flood fill, code swallowing, bleed under lines
  lib/imageproc.js   line layer, barrier map, color-key detection, photo warp/flatten
  lib/painter.js     canvas engine: tools, gestures, compositing, undo/redo, export
  components/        Library, BookView, Editor, PhotoImport, VSlider, Thumb, Icons
```

## Blank page?

The app now shows a message when it can't start. The usual causes:
- **The source folder was uploaded or opened instead of the build.** Only `dist/` (made by `npm run build`) is the website. The GitHub workflow does this build for you.
- **`index.html` was opened by double-clicking.** Browsers block apps loaded from a file. Run `npm run dev` instead.
