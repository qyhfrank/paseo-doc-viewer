import { useCallback, useEffect, useRef, useState } from "react";
import type { DocOpenOutput } from "../shared/rpc";
import { zoomFor, type ViewerPosition } from "../shared/viewer-state";
import { pendingPosition, viewerStateOutbox } from "./viewer-state-outbox";

const SAVED_WAIT_MS = 1500;
const POSITION_DEBOUNCE_MS = 1000;

function samePosition(initial: ViewerPosition | null, reported: ViewerPosition | null): boolean {
  if (reported?.type === "page" && initial?.type === "page") {
    const { zooms } = reported;
    const sameZoom = zooms
      ? (zooms.compact ?? zoomFor(initial, "compact")) === zoomFor(initial, "compact") &&
        (zooms.wide ?? zoomFor(initial, "wide")) === zoomFor(initial, "wide")
      : reported.zoom === initial.zoom;
    return initial.index === reported.index && initial.text === reported.text && sameZoom;
  }
  if (reported?.type === "grid" && initial?.type === "grid") {
    return initial.sheet === reported.sheet && initial.rowOffset === reported.rowOffset && initial.columnOffset === reported.columnOffset;
  }
  return initial === reported;
}

// The first position stays fixed once the reader opens. A polled position should never move it.
export function useViewerPosition(workspaceId: string, path: string, known: DocOpenOutput["saved"], hostId?: string, cached?: DocOpenOutput["saved"]) {
  const outbox = viewerStateOutbox(hostId);
  const initial = () => {
    const pending = pendingPosition(outbox.getSnapshot(), workspaceId, path);
    if (pending && pending.updatedAt >= ((known === undefined ? cached : known)?.updatedAt ?? 0)) return { position: pending.position };
    if (known !== undefined) return { position: known?.position ?? null };
  };
  const [saved, setSaved] = useState(initial);
  const writable = useRef(saved !== undefined);
  const reported = useRef(false);
  useEffect(() => {
    if (saved !== undefined) return;
    const next = initial();
    if (next) {
      writable.current = true;
      setSaved(next);
      return;
    }
    const timeout = setTimeout(() => setSaved({ position: null }), SAVED_WAIT_MS);
    return () => clearTimeout(timeout);
  }, [saved, known, cached, outbox, workspaceId, path]);

  useEffect(() => () => outbox.expeditePosition(workspaceId, path), [outbox, workspaceId, path]);
  const save = useCallback((position: ViewerPosition | null) => {
    if (saved === undefined || !writable.current) return;
    if (!reported.current) {
      reported.current = true;
      // Readers report their initial position on mount too. That report is not a new write.
      if (saved.position === null || samePosition(saved.position, position)) return;
    }
    outbox.enqueue({ kind: "position", workspaceId, path, position, updatedAt: Date.now() }, POSITION_DEBOUNCE_MS);
  }, [saved, outbox, workspaceId, path]);

  return { ready: saved !== undefined, initial: saved?.position ?? null, save };
}
