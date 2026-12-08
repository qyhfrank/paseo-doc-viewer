# Upstream

Fork of nkwib/paseo-doc-viewer (remote `upstream`, branch `main`). A release is upstream's GitHub release marked Latest. `origin` is the fork (qyhfrank/paseo-doc-viewer), and Paseo installs track its `main`. `package.json` keeps upstream's version and `CHANGELOG.md` keeps upstream's entries; tag fork releases `v<upstream>.<N>` starting at 1 (for example `v0.8.0.1`), and push no upstream tags.

## Differences

| Area | Difference | Reason | Owner |
| --- | --- | --- | --- |
| Trackpad pinch zoom | Pinching on a trackpad, or Ctrl with a mouse wheel, zooms PDF pages, slides and images around the pointer in the desktop app and web browsers, and the browser itself no longer zooms. Upstream zooms by pinch only on phones. | The owner reads documents on the desktop app. Remove when upstream zooms by trackpad pinch. | OVERVIEW.md; client/use-pinch-zoom.ts |
| Continuous PDF reader | PDFs scroll as one virtualized column of pages laid out from page sizes `doc.open` returns, and pages travel as binary `pdf.page` frames (PNG for text, JPEG for pages that are mostly a photo) rendered and encoded inside two PDFium workers. `doc.open` accepts a file tab's absolute path and returns the saved position, so a file tab reaches its first page in two calls, and the server reuses a workspace's root lookup for five seconds. Upstream shows one PDF page at a time as base64 PNG inside JSON (`doc.page`), looks the root up on every call, and requires Paseo 0.13.0 where the fork requires 0.16.0 for binary plugin RPC. | Single-page reading was slow, above all on a phone over the relay: about 7x fewer bytes and 8x less server time per text page. Remove when upstream reads PDFs continuously over binary frames. | OVERVIEW.md; client/pdf-reader.tsx; server/pdfium.ts; server/page-encode.ts |
| Documents as file tabs | On a Paseo app with `openFile` (the qyhfrank Paseo fork), turn cards, `/doc`, Open recent document and Documents rows open each document in a normal Paseo file tab placed by Open location, with Previous and Next through the card's or list's viewer files; Documents is then a list without its own reader, and the Open documents setting and first-open chooser are hidden. Without `openFile`, the standalone viewer gains Show beside chat and steps in place. Upstream reads documents inside Documents or the standalone screen route, which replaces the workspace, chat included. | The owner wants documents beside the chat like any file. Remove when published Paseo offers plugins a way to open a file tab and upstream uses it. | OVERVIEW.md; docs/host-api-proposals.md; client/file-tabs.ts |
| Offline viewer state | Reading positions, page pins, reviewed and opened revisions, and Documents view choices queue per host on disconnect. Web windows merge that host's pending changes and share the queue through reloads. The native queue stays in memory. The server ignores older timestamped position writes and checks the document revision while holding the viewer state lock before marking it reviewed. Un-review requests that specify a reviewed revision clear only that revision. Upstream sends changes directly, accepts positions in arrival order, and checks the revision before locking. | Preserve viewer changes through short disconnects and prevent an older device from overwriting newer progress or review marks. | client/viewer-state-outbox.ts; server/viewer-state.ts |

### Fixes awaiting upstream

- The browser test for the Documents All chip accepts a singular document count (`test/browser/run.mjs`).

## Merge gate

`npm run typecheck`, the vitest files covering the changed code (`npx vitest run test/<file>`; never the whole suite at once on the owner's machines), and `npm run test:browser` when client code changed. Push `main` to `origin`, then update installs with `paseo plugin update paseo-doc-viewer --ref main` on each host.
