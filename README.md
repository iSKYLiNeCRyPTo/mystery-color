# Mystery Color

A web app (PWA) for coloring mystery color-by-number pages, in the spirit of Procreate.

- **Import a PDF book.** The PDF is stored in the browser (IndexedDB) and read in slices, so 200 MB+ scanned books work, including on iPad.
- **Add a page from a photo.** Take or choose a photo of a page you own, then drag the four corners onto the page. The app straightens it, removes shadows and color cast, and deepens the lines so fills hold.
- **Color key detection.** The color strip at the bottom of each page is read automatically, and each swatch gets the codes 1–9, 0, A, B, C… You can change any color or code, add colors, or re-read the key from the palette's **Edit** button.
- **Built for iPad.** Tap a shape to fill it. Tap it again with the same color to clear it. Drag to move the page, pinch to zoom. A big undo button sits on the canvas: two-finger tap undoes, three-finger tap redoes.
- **Fill or Brush.** Fill mode: tap a shape. Brush mode: drag to color with one of three brush sizes. When you lift your finger, the stroke snaps to the lines: any shape you've colored more than half of fills in neatly, stray bits over a line are cleaned up, and a shape you're partway through keeps what you brushed.
- **Reads the printed numbers.** Each page's small codes are read from a sharp render of the page and matched against the color key, with extra checks for look-alikes (1 vs 4, 8 vs B). Shapes you've already colored become confirmed examples, so reading gets more accurate as you go. This powers:
  - **Finished colors:** a ✓ appears on a swatch when every shape with that number is colored, and the app moves to the next color.
  - **Fill touching shapes:** tapping a shape also fills the connected shapes with the same number (can be turned off in Settings).
- **Easy / Medium / Hard.** The home screen sorts every coloring page by how many colors its key has (title and answer pages are skipped). The same filter is inside each book, and finished pages get a ✓. The first sort of a new book runs in the background and is saved.
- **Progress and smooth finish.** A progress bar shows how much of the page is colored. **Finished look** hides the divider lines and printed numbers inside the areas you've colored. Shapes with no printed number count as white, and the picture is cropped to its frame, with no color key or margins. Areas still waiting for color stay as printed. Shapes with no number also don't count toward progress, so a finished page reaches 100%. Export saves whichever view you're looking at, and a page stays in finished look until you switch back.
- **Traced pages, clean fills.** When a page opens, it's traced into its shapes so that every pixel belongs to exactly one shape. Line pixels are split down the middle between neighbors, and the tiny pockets where lines meet, the printed numbers and scan dust all join the shape around them. A fill colors exactly that shape: no overlap, no white gaps, nothing bleeding into the next shape. When a break in a scanned line joins two shapes, the printed numbers give it away (one shape holding, say, a 1 and a C), and the app splits them by closing the gap harder in just that spot. Faint-line detection and gap closing can be tuned in Settings.
- **Saving:** every page saves automatically, PNG export (on iPad this opens the share sheet), and offline use after the first visit.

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
| Ctrl/⌘+Z, Shift+Ctrl/⌘+Z | Undo / Redo |
| Drag / right-drag | Move the page |
| 0, +, − | Fit, zoom in, zoom out |

## Tuning (Settings ⚙ in the editor)

- **Close line gaps:** raise this if a fill leaks into a neighboring shape. Photo pages already get +1.
- **Faint line detection:** how light a gray still counts as a line for fills.
- **Line darkness:** how dark the lines are drawn over your color.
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
  lib/painter.js     canvas engine: tap-fill, gestures, progress, undo/redo, export
  lib/partition.js   traces the page into shapes (every pixel in exactly one)
  lib/codes.js       reading printed codes, per-color status, touching shapes
  lib/smooth.js      finished look (hides dividers between colored shapes)
  components/        Library, BookView, Editor, PhotoImport, Thumb, Icons, ErrorBoundary
```

## Blank page?

The app now shows a message when it can't start. The usual causes:
- **The source folder was uploaded or opened instead of the build.** Only `dist/` (made by `npm run build`) is the website. The GitHub workflow does this build for you.
- **`index.html` was opened by double-clicking.** Browsers block apps loaded from a file. Run `npm run dev` instead.
