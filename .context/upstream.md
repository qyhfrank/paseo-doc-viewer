# Upstream

Fork of nkwib/paseo-doc-viewer (remote `upstream`, branch `main`). A release is upstream's GitHub release marked Latest. `origin` is the fork (qyhfrank/paseo-doc-viewer), and Paseo installs track its `main`. `package.json` keeps upstream's version and `CHANGELOG.md` keeps upstream's entries; tag fork releases `v<upstream>.<N>` starting at 1 (for example `v0.8.0.1`), and push no upstream tags.

## Differences

| Area | Difference | Reason | Owner |
| --- | --- | --- | --- |
| Trackpad pinch zoom | Pinching on a trackpad, or Ctrl with a mouse wheel, zooms PDF pages, slides and images around the pointer in the desktop app and web browsers, and the browser itself no longer zooms. Upstream zooms by pinch only on phones. | The owner reads documents on the desktop app. Remove when upstream zooms by trackpad pinch. | OVERVIEW.md; client/use-pinch-zoom.ts |

### Fixes awaiting upstream

- The browser test for the Documents All chip accepts a singular document count (`test/browser/run.mjs`).

## Merge gate

`npm run typecheck`, the vitest files covering the changed code (`npx vitest run test/<file>`; never the whole suite at once on the owner's machines), and `npm run test:browser` when client code changed. Push `main` to `origin`, then update installs with `paseo plugin update paseo-doc-viewer --ref main` on each host.
