import type { useRpc, PluginClientContext } from "@getpaseo/plugin/client";
import type { QueryClient } from "@tanstack/react-query";
import { createContext, useSyncExternalStore } from "react";
import { z } from "zod";
import type { DocumentViews } from "../shared/documents-view";
import { errorCode, errorText } from "../shared/errors";
import { documentsViewWriteRpc, viewerStateOpenedRpc, viewerStatePinRpc, viewerStateReviewRpc, viewerStateWriteRpc, type ViewerStateReadOutput } from "../shared/rpc";
import { mergeZooms } from "../shared/viewer-state";
import { openedMarks } from "./opened-marks";
import { viewerMarksQueryKey } from "./queries";

const operationSchema = z.discriminatedUnion("kind", [
  viewerStateWriteRpc.input.required({ updatedAt: true }).extend({ kind: z.literal("position") }),
  viewerStatePinRpc.input.extend({ kind: z.literal("pin") }),
  viewerStateReviewRpc.input.extend({ kind: z.literal("review"), at: z.number().nonnegative() }),
  viewerStateOpenedRpc.input.extend({ kind: z.literal("opened") }),
  documentsViewWriteRpc.input.extend({ kind: z.literal("documents-view") }),
]);
export type ViewerStateOperation = z.infer<typeof operationSchema>;
type Position = Extract<ViewerStateOperation, { kind: "position" }>;
type Snapshot = ReadonlyMap<string, ViewerStateOperation>;

export const VIEW_QUERY_KEY = ["documents-view.read"] as const;
export type DocumentsViewCache = { views: DocumentViews; confirmed?: DocumentViews };
export const ViewerStateHost = createContext<string | undefined>(undefined);

export function operationKey(kind: "documents-view", layout: string): string;
export function operationKey(kind: "position" | "review" | "opened", workspaceId: string, path: string): string;
export function operationKey(kind: "pin", workspaceId: string, path: string, index: number): string;
export function operationKey(...parts: (string | number)[]): string {
  return JSON.stringify(parts);
}

function keyOf(op: ViewerStateOperation): string {
  if (op.kind === "documents-view") return operationKey(op.kind, op.layout);
  if (op.kind === "pin") return operationKey(op.kind, op.workspaceId, op.path, op.index);
  return operationKey(op.kind, op.workspaceId, op.path);
}

interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
interface EventSource {
  addEventListener(event: string, listener: () => void): void;
  removeEventListener(event: string, listener: () => void): void;
}
type Environment = { localStorage?: Storage; window?: EventSource; document?: EventSource & { visibilityState: string } };

function load(environment: Environment, key: string): Map<string, ViewerStateOperation> {
  const result = new Map<string, ViewerStateOperation>();
  let values: unknown;
  try {
    const text = environment.localStorage?.getItem(key);
    if (text) values = JSON.parse(text);
  } catch {
    // Restricted storage and a damaged queue both leave the in-memory outbox available.
  }
  if (Array.isArray(values)) {
    for (const value of values) {
      const op = operationSchema.safeParse(value);
      if (op.success) result.set(keyOf(op.data), op.data);
    }
  }
  return result;
}

type Reconcile = (latest: boolean) => void;
type Transport = {
  send: (op: ViewerStateOperation) => Promise<Reconcile | void>;
  reject: (op: ViewerStateOperation, error: unknown) => void;
};

export function createViewerStateOutbox(hostId = "default", environment = globalThis as unknown as Environment) {
  const storageKey = `paseo-doc-viewer:outbox:v1:${hostId}`;
  let snapshot: Snapshot = load(environment, storageKey);
  const listeners = new Set<() => void>();
  const deferredUntil = new Map<string, number>();
  let transport: Transport | undefined;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryAt = 0;
  let retryDelay = 500;

  function publish(next: Map<string, ViewerStateOperation>) {
    snapshot = next;
    try {
      if (next.size) environment.localStorage?.setItem(storageKey, JSON.stringify([...next.values()]));
      else environment.localStorage?.removeItem(storageKey);
    } catch {
      // Storage can be disabled or full. Keep the pending operations in memory.
    }
    for (const listener of listeners) listener();
  }

  function stopTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function schedule() {
    stopTimer();
    if (running || !transport || !snapshot.size) return;
    let readyAt = Infinity;
    for (const key of snapshot.keys()) readyAt = Math.min(readyAt, deferredUntil.get(key) ?? 0);
    const delay = Math.max(readyAt, retryAt) - Date.now();
    if (delay <= 0) void flush();
    else timer = setTimeout(() => void flush(), delay);
  }

  async function drain() {
    while (transport && Date.now() >= retryAt) {
      const ready = [...snapshot].filter(([key]) => (deferredUntil.get(key) ?? 0) <= Date.now());
      // A queued removal can free room for an addition even if coalescing reordered the two.
      const entry = ready.find(([, op]) => op.kind === "pin" && op.pin === null) ?? ready[0];
      if (!entry) return;
      const [key, op] = entry;
      const connection = transport;
      let reconcile: Reconcile | void;
      try {
        reconcile = await connection.send(op);
      } catch (error) {
        if (transport !== connection) continue;
        const code = errorCode(error);
        if (code === null || code === "timeout" || code === "stopped") {
          retryAt = Date.now() + retryDelay;
          retryDelay = Math.min(retryDelay * 2, 30_000);
          return;
        }
        reconcile = (latest) => { if (latest) connection.reject(op, error); };
      }
      if (transport !== connection) continue;
      retryDelay = 500;
      const latest = snapshot.get(key) === op;
      reconcile?.(latest);
      if (snapshot.get(key) === op) {
        const next = new Map(snapshot);
        next.delete(key);
        deferredUntil.delete(key);
        publish(next);
      }
    }
  }

  function flush(): Promise<void> {
    if (running) return running;
    stopTimer();
    running = Promise.resolve().then(drain).finally(() => {
      running = undefined;
      schedule();
    });
    return running;
  }

  function wake() {
    retryAt = 0;
    schedule();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    enqueue(op: ViewerStateOperation, delay = 0) {
      const key = keyOf(op);
      const previous = snapshot.get(key);
      if (op.kind === "position" && previous?.kind === "position") {
        if (previous.updatedAt > op.updatedAt) return;
        if (op.position) op = { ...op, position: mergeZooms(previous.position ?? undefined, op.position) };
      }
      deferredUntil.set(key, Date.now() + delay);
      publish(new Map(snapshot).set(key, op));
      schedule();
    },
    expeditePosition(workspaceId: string, path: string) {
      deferredUntil.delete(operationKey("position", workspaceId, path));
      schedule();
    },
    connect(next: Transport) {
      transport = next;
      wake();
      return () => {
        if (transport !== next) return;
        transport = undefined;
        stopTimer();
      };
    },
    flush,
    wake,
  };
}

type Outbox = ReturnType<typeof createViewerStateOutbox>;

// Paseo can evaluate a fresh client bundle on reconnect. Keep the queue in the app's JS runtime.
const hostsKey = Symbol.for("paseo-doc-viewer/viewer-state-outboxes/v1");
const outboxes: Map<string, Outbox> = Reflect.get(globalThis, hostsKey) ?? new Map();
Reflect.set(globalThis, hostsKey, outboxes);
const connections = new Map<Outbox, { queryClient: QueryClient; disconnect(): void }>();

export function viewerStateOutbox(hostId = "default"): Outbox {
  let outbox = outboxes.get(hostId);
  if (!outbox) {
    outbox = createViewerStateOutbox(hostId);
    outboxes.set(hostId, outbox);
  }
  return outbox;
}

export function useViewerStateSnapshot(hostId?: string) {
  const { subscribe, getSnapshot } = viewerStateOutbox(hostId);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function pendingPosition(snapshot: Snapshot, workspaceId: string, path: string): Position | undefined {
  const op = snapshot.get(operationKey("position", workspaceId, path));
  return op?.kind === "position" ? op : undefined;
}

export function startViewerStateOutbox(environment = globalThis as unknown as Environment) {
  const { window, document } = environment;
  const visible = () => { if (document?.visibilityState === "visible") wakeConnectedOutboxes(); };
  window?.addEventListener?.("online", wakeConnectedOutboxes);
  document?.addEventListener?.("visibilitychange", visible);
  return () => {
    window?.removeEventListener?.("online", wakeConnectedOutboxes);
    document?.removeEventListener?.("visibilitychange", visible);
    for (const { disconnect } of connections.values()) disconnect();
    connections.clear();
  };
}

function wakeConnectedOutboxes() {
  for (const outbox of connections.keys()) outbox.wake();
}

export function wakeOnRpcSuccess(rpc: PluginClientContext["rpc"]): PluginClientContext["rpc"] {
  return async (contract, input) => {
    const answer = await rpc(contract, input);
    wakeConnectedOutboxes();
    return answer;
  };
}

type WriteRpcs = {
  position: ReturnType<typeof useRpc<typeof viewerStateWriteRpc.input, typeof viewerStateWriteRpc.output>>;
  pin: ReturnType<typeof useRpc<typeof viewerStatePinRpc.input, typeof viewerStatePinRpc.output>>;
  review: ReturnType<typeof useRpc<typeof viewerStateReviewRpc.input, typeof viewerStateReviewRpc.output>>;
  opened: ReturnType<typeof useRpc<typeof viewerStateOpenedRpc.input, typeof viewerStateOpenedRpc.output>>;
  view: ReturnType<typeof useRpc<typeof documentsViewWriteRpc.input, typeof documentsViewWriteRpc.output>>;
};

export function viewerStateTransport(rpc: WriteRpcs, queryClient: QueryClient, showError: (message: string) => void): Transport {
  function mergeMarks(workspaceId: string, path: string, change: Partial<ViewerStateReadOutput>) {
    const queryKey = viewerMarksQueryKey(workspaceId, path);
    void queryClient.cancelQueries({ queryKey });
    const hadMarks = queryClient.getQueryData(queryKey) !== undefined;
    queryClient.setQueryData<ViewerStateReadOutput>(queryKey, (current) => ({
      ...(current ?? { saved: null, pins: [], review: null }), ...change,
    }));
    // A mutation may be the first successful RPC after an offline mount.
    if (!hadMarks) void queryClient.invalidateQueries({ queryKey });
  }

  return {
    async send(op) {
      switch (op.kind) {
        case "position": {
          const { position, updatedAt, workspaceId, path } = op;
          const answer = await rpc.position({ workspaceId, path, position, updatedAt });
          if (!answer.saved) return () => { void queryClient.invalidateQueries({ queryKey: ["doc.open", workspaceId] }); };
          break;
        }
        case "pin": {
          const { workspaceId, path, index, pin } = op;
          const answer = await rpc.pin({ workspaceId, path, index, pin });
          return () => mergeMarks(workspaceId, path, answer);
        }
        case "review": {
          const { workspaceId, path, revision } = op;
          const answer = await rpc.review({ workspaceId, path, revision });
          return (latest) => {
            mergeMarks(workspaceId, path, { review: answer.review });
            void queryClient.invalidateQueries({ queryKey: ["docs.recent", workspaceId] });
            if (revision !== null && answer.revision !== revision) {
              void queryClient.invalidateQueries({ queryKey: ["doc.open", workspaceId] });
              if (latest) showError("The file changed while it was open. Check the latest version, then mark it reviewed.");
            }
          };
        }
        case "opened": {
          const { workspaceId, path, revision } = op;
          const { marked } = await rpc.opened({ workspaceId, path, revision });
          return () => {
            if (marked) void queryClient.invalidateQueries({ queryKey: ["docs.recent", workspaceId] });
            openedMarks.notify({ workspaceId, path });
          };
        }
        case "documents-view": {
          const answer = await rpc.view({ layout: op.layout, view: op.view });
          return () => {
            void queryClient.cancelQueries({ queryKey: VIEW_QUERY_KEY });
            queryClient.setQueryData(VIEW_QUERY_KEY, answer);
          };
        }
      }
    },
    reject(op, error) {
      if (op.kind === "pin" || op.kind === "review") showError(errorText(error));
      if (op.kind === "documents-view") {
        queryClient.setQueryData<DocumentsViewCache>(VIEW_QUERY_KEY, (current) => {
          if (!current?.confirmed) return current;
          const views = { ...current.views };
          const confirmed = current.confirmed[op.layout];
          if (confirmed === undefined) delete views[op.layout];
          else views[op.layout] = confirmed;
          return { ...current, views };
        });
      }
    },
  };
}

export function connectViewerStateHost(outbox: Outbox, rpc: WriteRpcs, queryClient: QueryClient, showError: (message: string) => void) {
  const current = connections.get(outbox);
  if (current?.queryClient === queryClient) return;
  current?.disconnect();
  const disconnect = outbox.connect(viewerStateTransport(rpc, queryClient, showError));
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success" && !event.action.manual) outbox.wake();
  });
  connections.set(outbox, { queryClient, disconnect() { unsubscribe(); disconnect(); } });
}
