# Upstream

Fork of nkwib/paseo-doc-viewer (remote `upstream`, branch `main`). A release is upstream's GitHub release marked Latest. `origin` is the fork (qyhfrank/paseo-doc-viewer), and Paseo installs track its `main`. `package.json` keeps upstream's version and `CHANGELOG.md` keeps upstream's entries; tag fork releases `v<upstream>.<N>` starting at 1 (for example `v0.8.0.1`), and push no upstream tags.

## Differences

| Area | Difference | Reason | Owner |
| --- | --- | --- | --- |
| Trackpad pinch zoom | Pinching on a trackpad, or Ctrl with a mouse wheel, zooms PDF pages, slides and images around the pointer in the desktop app and web browsers, and the browser itself no longer zooms. Upstream zooms by pinch only on phones. | The owner reads documents on the desktop app. Remove when upstream zooms by trackpad pinch. | OVERVIEW.md; client/use-pinch-zoom.ts |
| Continuous PDF reader | PDF pages are rendered and encoded inside two PDFium workers (PNG for text, JPEG for pages that are mostly a photo), and the `pdf.page` RPC answers a page as a binary frame; `doc.open` returns every PDF page's size. The viewer does not read `pdf.page` yet and still shows one page at a time through `doc.page`. Upstream renders in one PDFium worker, encodes each page as PNG on the server's main thread and sends it as base64 inside JSON, and requires Paseo 0.13.0 where the fork requires 0.16.0 for binary plugin RPC. | Single-page reading was slow, above all on a phone over the relay: about 7x fewer bytes and 8x less server time per text page. Remove when upstream reads PDFs continuously over binary frames. | server/pdfium.ts; server/page-encode.ts |

### Fixes awaiting upstream

- The browser test for the Documents All chip accepts a singular document count (`test/browser/run.mjs`).

## Merge gate

`npm run typecheck`, the vitest files covering the changed code (`npx vitest run test/<file>`; never the whole suite at once on the owner's machines), and `npm run test:browser` when client code changed. Push `main` to `origin`, then update installs with `paseo plugin update paseo-doc-viewer --ref main` on each host.
