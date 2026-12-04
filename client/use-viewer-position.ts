import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { viewerStateWriteRpc } from "../shared/rpc";
import type { ViewerPosition } from "../shared/viewer-state";

const SAVED_WAIT_MS = 1500;

// Mount once per document identity. Persistence is best-effort and never blocks reading.
// `known` is the position doc.open returned: undefined until a fresh answer has it. Without one in
// time the document opens at its start and nothing is written over the position that was not read.
export function useViewerPosition(workspaceId: string, path: string, known: { position: ViewerPosition } | null | undefined) {
  const write = useRpc(viewerStateWriteRpc);
  const [saved, setSaved] = useState(known);
  const pending = useRef<{ position: ViewerPosition | null } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const writable = useRef(known !== undefined);
  const writer = useRef(write);
  writer.current = write;
  const flush = useCallback(() => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    const value = pending.current;
    pending.current = null;
    if (value) void writer.current({ workspaceId, path, ...value }).catch(() => {});
  }, [workspaceId, path]);
  useEffect(() => flush, [flush]);
  useEffect(() => {
    if (saved !== undefined) return;
    if (known !== undefined) {
      writable.current = true;
      setSaved(known);
      return;
    }
    const timeout = setTimeout(() => setSaved(null), SAVED_WAIT_MS);
    return () => clearTimeout(timeout);
  }, [saved, known]);

  const save = useCallback((position: ViewerPosition | null) => {
    if (saved === undefined || !writable.current) return;
    pending.current = { position };
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(flush, 1000);
  }, [saved, flush]);

  return {
    ready: saved !== undefined,
    initial: saved?.position ?? null,
    save,
  };
}
