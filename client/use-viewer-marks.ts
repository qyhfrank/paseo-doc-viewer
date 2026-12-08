import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useRef } from "react";
import { ERROR_MESSAGES, errorText } from "../shared/errors";
import { PINS_MAX_PER_FILE } from "../shared/limits";
import { documentsViewWriteRpc, viewerStateOpenedRpc, viewerStatePinRpc, viewerStateReadRpc, viewerStateReviewRpc, viewerStateWriteRpc, type ViewerStateReadOutput } from "../shared/rpc";
import { applyPendingPins } from "./pins";
import { viewerMarksQueryKey } from "./queries";
import { connectViewerStateHost, operationKey, useViewerStateSnapshot, ViewerStateHost, viewerStateOutbox, type ViewerStateOperation } from "./viewer-state-outbox";

type PendingPin = Extract<ViewerStateOperation, { kind: "pin" }>["pin"];

function pinsFor(snapshot: ReadonlyMap<string, ViewerStateOperation>, workspaceId: string, path: string) {
  const pending = new Map<number, PendingPin>();
  for (const op of snapshot.values()) {
    if (op.kind === "pin" && op.workspaceId === workspaceId && op.path === path) pending.set(op.index, op.pin);
  }
  return pending;
}

// Pins and the review mark for one document; the reading position arrives with doc.open.
export function useViewerMarks(workspaceId: string, path: string) {
  const hostId = useContext(ViewerStateHost);
  const outbox = viewerStateOutbox(hostId);
  const snapshot = useViewerStateSnapshot(hostId);
  const read = useRpc(viewerStateReadRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const queryKey = viewerMarksQueryKey(workspaceId, path);
  const marks = useQuery({ queryKey, queryFn: () => read({ workspaceId, path }), staleTime: 10_000, retry: false });
  const pending = pinsFor(snapshot, workspaceId, path);
  const review = snapshot.get(operationKey("review", workspaceId, path));
  return {
    pins: applyPendingPins(marks.data?.pins ?? [], pending),
    review: review?.kind === "review"
      ? review.revision === null ? null : { revision: review.revision, at: review.at }
      : marks.data?.review ?? null,
    ready: marks.data !== undefined || marks.isError || marks.isPaused || pending.size > 0 || review !== undefined,
    failed: marks.isError && marks.data === undefined,
    setPin: (index: number, pin: PendingPin) => {
      const current = queryClient.getQueryData<ViewerStateReadOutput>(queryKey);
      const pending = pinsFor(outbox.getSnapshot(), workspaceId, path);
      pending.set(index, pin);
      if (pin !== null && applyPendingPins(current?.pins ?? [], pending).length > PINS_MAX_PER_FILE) {
        toast.error(errorText(ERROR_MESSAGES.tooManyPins(PINS_MAX_PER_FILE)));
        return false;
      }
      outbox.enqueue({ kind: "pin", workspaceId, path, index, pin });
      return true;
    },
    setReview: (revision: string | null, expectedRevision?: string) => {
      outbox.enqueue({ kind: "review", workspaceId, path, revision, expectedRevision, at: Date.now() });
    },
  };
}

// A later revision shown by polling does not count as opening the document again.
export function useOpenedMark(workspaceId: string, path: string, revision: string) {
  const hostId = useContext(ViewerStateHost);
  const outbox = viewerStateOutbox(hostId);
  const sent = useRef<string | null>(null);
  useEffect(() => {
    const document = operationKey("opened", workspaceId, path);
    if (sent.current === document) return;
    sent.current = document;
    outbox.enqueue({ kind: "opened", workspaceId, path, revision });
  }, [outbox, workspaceId, path, revision]);
}


// The SDK exposes a host's ID on its surfaces. Keep its transport after a tab closes.
export function useViewerStateHost(hostId?: string) {
  const position = useRpc(viewerStateWriteRpc);
  const pin = useRpc(viewerStatePinRpc);
  const review = useRpc(viewerStateReviewRpc);
  const opened = useRpc(viewerStateOpenedRpc);
  const view = useRpc(documentsViewWriteRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const latestToast = useRef(toast);
  latestToast.current = toast;
  const outbox = viewerStateOutbox(hostId);
  useEffect(() => {
    connectViewerStateHost(outbox, { position, pin, review, opened, view }, queryClient, (message) => latestToast.current.error(message));
  }, [outbox, position, pin, review, opened, view, queryClient]);
}
