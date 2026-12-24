# AGENTS.md

## Following upstream

Fork of nkwib/paseo-doc-viewer (remote `upstream`). Change and sync it with @fork-maintenance; `FORK.md` records every difference, and a new or wider difference needs the owner's approval.

- `origin` is qyhfrank/paseo-doc-viewer, and Paseo installs track its `main`: after pushing, run `paseo plugin update paseo-doc-viewer --ref main` on each host.
- `package.json` and `CHANGELOG.md` keep upstream's version and entries. Tag fork releases `v<upstream>.<N>` from 1, and push no upstream tags.
- Check with `npm run typecheck`, the vitest files covering the changed code (`npx vitest run test/<file>`, never the whole suite) and, when client code changed, `npm run test:browser`.
