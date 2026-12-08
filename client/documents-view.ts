import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_DOCUMENT_VIEW, type DocumentView } from "../shared/documents-view";
import { documentsViewReadRpc } from "../shared/rpc";
import type { LayoutClass } from "../shared/viewer-state";

import { operationKey, useViewerStateSnapshot, viewerStateOutbox, VIEW_QUERY_KEY, type DocumentsViewCache } from "./viewer-state-outbox";

export const VIEW_OPTIONS: readonly { view: DocumentView; label: string; icon: string; spoken: string }[] = [
  { view: "list", label: "List", icon: "LayoutList", spoken: "List view" },
  { view: "details", label: "Details", icon: "List", spoken: "Details view" },
  { view: "previews", label: "Previews", icon: "LayoutGrid", spoken: "Previews view" },
  { view: "tree", label: "Tree", icon: "FolderTree", spoken: "Tree view" },
];

export function useDocumentView(layout: LayoutClass, hostId?: string): [DocumentView, (view: DocumentView) => void] {
  const read = useRpc(documentsViewReadRpc);
  const queryClient = useQueryClient();
  const outbox = viewerStateOutbox(hostId);
  const pending = useViewerStateSnapshot(hostId).get(operationKey("documents-view", layout));
  const stored = useQuery({ queryKey: VIEW_QUERY_KEY, queryFn: () => read({}), staleTime: 60_000, retry: false });
  const view = pending?.kind === "documents-view" ? pending.view : stored.data?.views[layout] ?? DEFAULT_DOCUMENT_VIEW;
  return [view, (view) => {
    outbox.enqueue({ kind: "documents-view", layout, view });
    void queryClient.cancelQueries({ queryKey: VIEW_QUERY_KEY });
    queryClient.setQueryData<DocumentsViewCache>(VIEW_QUERY_KEY, (current) => ({
      views: { ...current?.views, [layout]: view }, confirmed: current?.confirmed ?? current?.views ?? {},
    }));
  }];
}
