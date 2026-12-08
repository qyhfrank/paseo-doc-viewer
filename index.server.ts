import { fileInfo, fileChunk } from "./server/files";
import { markOpened, markReviewed, openedRevisions, readViewerState, setPin, stateDirectory, viewerStateStore } from "./server/viewer-state";
import { TipsStore } from "./server/tips";
import { DocumentViewStore } from "./server/documents-view";
import { VisitStore } from "./server/visits";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { TurnDocsHost } from "./server/turn-docs";
import { searchDocument, listRecent, openDocument, readBlocks, readMediaChunk, readPageText, readRows, readCell, renderPage, renderPdfFrame, renderThumbnail, scanIssues, renderReviewPage } from "./server/documents";
import { searchGenerations } from "./server/search";
import { cachedWorkspaceRoots, workspacePath, workspaceRoot } from "./server/paths";
import { forgetScan, hasDocuments, scannedDocuments } from "./server/recent";
import { createTurnDocs } from "./server/turn-docs";
import { viewerSettings } from "./shared/settings";
import { docBlocksRpc, docIssuesRpc, docOpenRpc, docPageRpc, pdfPageRpc, docRowsRpc, docCellRpc, docsRecentRpc, docsVisitRpc, docsAnyRpc, docTextRpc, docThumbnailRpc, mediaChunkRpc, fileInfoRpc, fileChunkRpc, docLocateRpc, docSearchRpc, tipsDismissRpc, tipsReadRpc, documentsViewReadRpc, documentsViewWriteRpc, viewerStateOpenedRevisionsRpc, viewerStateOpenedRpc, viewerStatePinRpc, viewerStateReadRpc, viewerStateReviewRpc, viewerStateWriteRpc, reviewPageImageRpc } from "./shared/rpc";

// Workspace roots are salted with the viewer-state secret, so the file does not reveal them.
const visitStore = new VisitStore(stateDirectory(), async (root) => (await viewerStateStore.scannedKeys(root))(""));
const tipsStore = new TipsStore(stateDirectory());
const viewStore = new DocumentViewStore(stateDirectory());

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(viewerSettings);
  const rootOf = cachedWorkspaceRoots();
  const turnDocs = createTurnDocs({
    scan: scannedDocuments,
    // An unreadable settings file keeps the default (on) rather than silently dropping cards.
    enabled: async () => {
      const state = await settings.read().catch(() => null);
      return state?.status !== "ready" || state.values.turnCards;
    },
  });
  const unsubscribe = [
    server.on("agent.turn_started", (event, { paseo }) => turnDocs.turnStarted(event, turnDocsHost(paseo))),
    server.on("agent.turn_ended", async (event, { paseo }) => {
      await turnDocs.turnEnded(event, turnDocsHost(paseo)).catch((error: unknown) => console.error("[doc-viewer] turn card failed:", error));
    }),
    server.on("agent.closed", ({ agent }) => turnDocs.forget(agent.id)),
    server.on("agent.archived", ({ agent }) => turnDocs.forget(agent.id)),
  ];
  server.handle(docOpenRpc, async ({ workspaceId, password, ...file }, { paseo }) => {
    const root = await rootOf(paseo, workspaceId);
    const path = "path" in file ? file.path : await workspacePath(root, file.absolutePath);
    const [opened, saved] = await Promise.all([
      openDocument({ root, path, password }),
      // Reading never waits on, or fails with, the saved position.
      readViewerState(viewerStateStore, root, path).then((state) => state.saved, () => undefined),
    ]);
    return { ...opened, path, saved };
  });
  server.handle(pdfPageRpc, async ({ workspaceId, path, password, ...request }, { paseo }) =>
    renderPdfFrame({ root: await rootOf(paseo, workspaceId), path, password }, request),
  );
  server.handle(docPageRpc, async ({ workspaceId, path, password, ...request }, { paseo }) =>
    renderPage({ root: await rootOf(paseo, workspaceId), path, password }, request),
  );
  server.handle(docThumbnailRpc, async ({ workspaceId, path, password, ...request }, { paseo }) =>
    renderThumbnail({ root: await rootOf(paseo, workspaceId), path, password }, request),
  );
  server.handle(docTextRpc, async ({ workspaceId, path, password, ...request }, { paseo }) =>
    readPageText({ root: await rootOf(paseo, workspaceId), path, password }, request),
  );
  server.handle(docRowsRpc, async ({ workspaceId, path, ...request }, { paseo }) =>
    readRows({ root: await rootOf(paseo, workspaceId), path }, request),
  );
  server.handle(docCellRpc, async ({ workspaceId, path, ...request }, { paseo }) =>
    readCell({ root: await rootOf(paseo, workspaceId), path }, request),
  );
  server.handle(docIssuesRpc, async ({ workspaceId, path, cursor }, { paseo }) =>
    scanIssues({ root: await rootOf(paseo, workspaceId), path }, cursor),
  );
  server.handle(docBlocksRpc, async ({ workspaceId, path, ...request }, { paseo }) =>
    readBlocks({ root: await rootOf(paseo, workspaceId), path }, request),
  );
  server.handle(mediaChunkRpc, async ({ workspaceId, path, ...request }, { paseo }) =>
    readMediaChunk({ root: await rootOf(paseo, workspaceId), path }, request),
  );
  server.handle(docsRecentRpc, async ({ workspaceId, since, ...request }, { paseo }) => {
    const list = await listRecent(await rootOf(paseo, workspaceId), request);
    return list.version === since ? { unchanged: true as const, version: list.version } : list;
  });
  server.handle(docsVisitRpc, async ({ workspaceId }, { paseo }) => ({ since: await visitStore.visit(await rootOf(paseo, workspaceId)) }));
  server.handle(docsAnyRpc, async ({ workspaceId }, { paseo }) => ({ found: await hasDocuments(await rootOf(paseo, workspaceId)) }));
  server.handle(fileInfoRpc, async ({ workspaceId, path }, { paseo }) =>
    fileInfo(await rootOf(paseo, workspaceId), path),
  );
  server.handle(fileChunkRpc, async ({ workspaceId, path, revision, offset, length }, { paseo }) =>
    fileChunk(await rootOf(paseo, workspaceId), path, revision, offset, length),
  );
  server.handle(docLocateRpc, async ({ workspaceId, absolutePath }, { paseo }) =>
    ({ path: await workspacePath(await rootOf(paseo, workspaceId), absolutePath) }),
  );
  server.handle(docSearchRpc, async ({ workspaceId, path, password, query, cursor, searchId }, { paseo }) =>
    searchDocument({ root: await rootOf(paseo, workspaceId), path, password }, query, cursor, undefined,
      searchId && searchGenerations.begin(searchId.session, searchId.generation)),
  );
  server.handle(viewerStateReadRpc, async ({ workspaceId, path }, { paseo }) =>
    readViewerState(viewerStateStore, await rootOf(paseo, workspaceId), path),
  );
  server.handle(viewerStateWriteRpc, async ({ workspaceId, path, position, updatedAt }, { paseo }) => {
    const key = await viewerStateStore.key(await rootOf(paseo, workspaceId), path);
    return viewerStateStore.write(key, position, updatedAt);
  });
  server.handle(viewerStatePinRpc, async ({ workspaceId, path, index, pin }, { paseo }) =>
    setPin(viewerStateStore, await rootOf(paseo, workspaceId), path, index, pin),
  );
  server.handle(viewerStateReviewRpc, async ({ workspaceId, path, revision, expectedRevision }, { paseo }) => {
    const root = await rootOf(paseo, workspaceId);
    const answer = await markReviewed(viewerStateStore, root, path, revision, expectedRevision);
    forgetScan(root);
    return answer;
  });
  server.handle(viewerStateOpenedRpc, async ({ workspaceId, path, revision }, { paseo }) => {
    const root = await rootOf(paseo, workspaceId);
    const marked = await markOpened(viewerStateStore, root, path, revision);
    if (marked) forgetScan(root);
    return { marked };
  });
  server.handle(viewerStateOpenedRevisionsRpc, async ({ workspaceId, paths }, { paseo }) =>
    ({ opened: await openedRevisions(viewerStateStore, await rootOf(paseo, workspaceId), paths) }),
  );
  server.handle(tipsReadRpc, () => tipsStore.read());
  server.handle(tipsDismissRpc, () => tipsStore.dismiss());
  server.handle(documentsViewReadRpc, () => viewStore.read());
  server.handle(documentsViewWriteRpc, ({ layout, view }) => viewStore.write(layout, view));
  server.handle(reviewPageImageRpc, async ({ workspaceId, path, password, ...request }, { paseo }) =>
    renderReviewPage({ root: await rootOf(paseo, workspaceId), path, password }, request),
  );
  return () => {
    for (const stop of unsubscribe) stop();
  };
}

function turnDocsHost(paseo: PluginHandlerContext["paseo"]): TurnDocsHost {
  return {
    resolveRoot: (workspaceId) => workspaceRoot(paseo, workspaceId),
    append: (agentId, row) => paseo.agents.ref(agentId).timeline.append(row),
  };
}
