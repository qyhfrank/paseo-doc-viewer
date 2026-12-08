import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Dimensions } from "react-native";
import { createDocumentRouting, type DocumentOpener } from "./client/open-target";
import { documentsViewWriteRpc, viewerStateOpenedRpc, viewerStatePinRpc, viewerStateReviewRpc, viewerStateWriteRpc } from "./shared/rpc";
import { viewerSettingsRpc } from "./shared/settings";
import { createPanelReader } from "./client/panel-reader";
import { createDocumentScreen } from "./client/standalone-screen";
import { documentTitle } from "./client/format";
import { createDocumentsPanel } from "./client/documents-panel";
import { addFilePanel } from "./client/file-panel";
import { FilePanelReader } from "./client/file-panel-reader";
import { addDocumentsHeaderButtons } from "./client/header-button";
import { hostOf, openFileOf, setHostClient, storageOf } from "./client/host-client";
import { DOCUMENT_SCREEN_ID, DOCUMENTS_PANEL_ID, openByPath, openMostRecent, SETTINGS_SCREEN_ID } from "./client/recent";
import { REVIEW_SCREEN_ID, reviewScreen } from "./client/review-note";
import { reviewDrafts } from "./client/review-draft";
import { ReviewScreen } from "./client/review-screen";
import { ViewerSettings } from "./client/settings-screen";
import { connectViewerStateHost, startViewerStateOutbox, viewerStateOutbox, wakeOnRpcSuccess } from "./client/viewer-state-outbox";
import { createTurnDocsCard, legacyTurnDocsCard } from "./client/turn-docs-card";
import { TURN_DOCS_KIND, turnDocsSchema, turnDocsV1Schema } from "./shared/turn-docs";

export default function contribute(client: PluginClientContext) {
  setHostClient(client);
  const host = hostOf(client);
  const storage = storageOf(client);
  const outbox = host && viewerStateOutbox(host.id);
  const unbindOutbox = host && outbox && outbox.bind(storage, host);
  if (outbox) {
    connectViewerStateHost(outbox, {
      position: (input) => client.rpc(viewerStateWriteRpc, input),
      pin: (input) => client.rpc(viewerStatePinRpc, input),
      review: (input) => client.rpc(viewerStateReviewRpc, input),
      opened: (input) => client.rpc(viewerStateOpenedRpc, input),
      view: (input) => client.rpc(documentsViewWriteRpc, input),
    });
  }
  const rpc = wakeOnRpcSuccess(client.rpc.bind(client));
  const reader = createPanelReader();
  const { openDocument, showDocuments, showBesideChat } = createDocumentRouting({
    openFile: openFileOf(client),
    openScreen: (input) => client.openScreen(input),
    openPanel: (id, options) => client.openPanel(id, options),
    readSettings: () => rpc(viewerSettingsRpc.read, {}),
    windowWidth: () => Dimensions.get("window").width,
  }, reader);
  const cleanups = [
    startViewerStateOutbox(undefined, host?.id),
    ...(unbindOutbox ? [unbindOutbox] : []),
    ...(host && storage ? [reviewDrafts.bindStorage(host.id, storage)] : []),
    client.addScreen({ id: DOCUMENT_SCREEN_ID, title: documentTitle, Component: createDocumentScreen(showBesideChat) }),
    client.addCommandCenterItem({
      id: "open-recent-document",
      title: "Open recent document",
      icon: "FileText",
      keywords: ["pdf", "docx", "xlsx", "csv", "tsv", "jsonl", "ndjson", "parquet", "pptx", "viewer", "latest", "mp3", "m4a", "wav", "flac", "audio", "video"],
      context: "workspace",
      onSelect: (context) => openMostRecent({ ...context, rpc: wakeOnRpcSuccess(context.rpc), openScreen: openDocument, openPanel: () => showDocuments(context.workspace.id) }),
    }),
    client.addCommandCenterItem({
      id: "show-documents",
      title: "Show documents",
      icon: "FileText",
      keywords: ["recent", "viewer"],
      context: "workspace",
      onSelect: ({ workspace }) => showDocuments(workspace.id),
    }),
    client.addWorkspacePanel({
      id: DOCUMENTS_PANEL_ID,
      title: "Documents",
      icon: "FileText",
      locations: ["workspace", "explorer"],
      Component: createDocumentsPanel((input) => client.openScreen(input), reader),
    }),
    client.addSlashCommand({
      name: "doc",
      description: "Open a document in the viewer, or the newest PDF, Word, spreadsheet or slide file",
      argumentHint: "[path]",
      context: "workspace",
      onSubmit: (context) => openByPath({ ...context, rpc: wakeOnRpcSuccess(context.rpc), openScreen: openDocument, openPanel: () => showDocuments(context.workspace.id) }),
    }),
    addDocumentsHeaderButtons({ ...client, rpc }, showDocuments),
    client.addScreen({ id: REVIEW_SCREEN_ID, title: "Review notes", Component: (props) => <ReviewScreen {...props} reviewHost={host} /> }),
    client.addCommandCenterItem({
      id: "show-review-notes",
      title: "Show review notes",
      icon: "ClipboardList",
      keywords: ["review", "notes", "feedback", "send", "agent", "pdf"],
      context: "workspace",
      onSelect: ({ openScreen, workspace }) => openScreen(reviewScreen(workspace.id)),
    }),
    ...turnDocsRenderers(client, rpc, openDocument, showDocuments),
    client.addSettingsScreen({ id: SETTINGS_SCREEN_ID, title: "Document viewer", icon: "FileText", Component: ViewerSettings }),
    addFilePanel(client, FilePanelReader),
  ];
  return () => {
    setHostClient(null);
    for (const cleanup of cleanups) cleanup();
  };
}

// Renderers match the exact version. Cards without folder rows are still written as version 1 (TurnDocsRow).
function turnDocsRenderers(client: PluginClientContext, rpc: PluginClientContext["rpc"], openDocument: DocumentOpener, showDocuments: (workspaceId: string) => void) {
  const Card = createTurnDocsCard({
    openDocument,
    showDocuments,
    openSettings: (...args) => client.openSettings(...args),
    rpc,
  });
  return [
    client.addTimelineRenderer({ kind: TURN_DOCS_KIND, version: 1, schema: turnDocsV1Schema, Component: legacyTurnDocsCard(Card) }),
    client.addTimelineRenderer({ kind: TURN_DOCS_KIND, version: 2, schema: turnDocsSchema, Component: Card }),
  ];
}
