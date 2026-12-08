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
type PendingEntry = { id: string; timestamp: number; op: ViewerStateOperation; readyAt: number };
type Queue = Map<string, PendingEntry>;
const storedOperation = operationSchema.and(z.object({
  queueId: z.string().optional(),
  queuedAt: z.number().nonnegative().optional(),
}));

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
  addEventListener(event: string, listener: (event: Event) => void): void;
  removeEventListener(event: string, listener: (event: Event) => void): void;
}
type Environment = { localStorage?: Storage; window?: EventSource; document?: EventSource & { visibilityState: string } };

function webStorage(environment: Environment): Storage | undefined {
  try { return environment.localStorage; } catch { return undefined; }
}

function operationTimestamp(op: ViewerStateOperation): number | undefined {
  if (op.kind === "position") return op.updatedAt;
  if (op.kind === "review") return op.at;
  return undefined;
}

function load(storage: Storage | undefined, key: string): Queue | null | undefined {
  if (!storage) return undefined;
  let text: string | null;
  try { text = storage.getItem(key); } catch { return undefined; }
  const result: Queue = new Map();
  if (text === null) return result;
  let values: unknown;
  try { values = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(values)) return null;
  for (const value of values) {
    const parsed = storedOperation.safeParse(value);
    if (!parsed.success) continue;
    const { queueId, queuedAt, ...op } = parsed.data;
    // Queues written before entry IDs used the operation itself as the entire record.
    const id = queueId ?? `legacy:${JSON.stringify(op)}`;
    result.set(keyOf(op), { id, timestamp: queuedAt ?? operationTimestamp(op) ?? 0, op, readyAt: 0 });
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
  const storage = webStorage(environment);
  const writerId = Math.random().toString(36).slice(2);
  let sequence = 0;
  let persisted = load(storage, storageKey);
  let pending: Queue = persisted ?? new Map();
  let snapshot: Snapshot = new Map([...pending].map(([key, entry]) => [key, entry.op]));
  const listeners = new Set<() => void>();
  const dropped = new Set<string>();
  let transport: Transport | undefined;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryAt = 0;
  let retryDelay = 500;

  function sync(change?: (next: Queue) => boolean) {
    const stored = load(storage, storageKey);
    const next = new Map(stored ?? pending);
    if (stored) {
      for (const [key, entry] of stored) {
        const local = pending.get(key);
        if (dropped.has(entry.id)) next.delete(key);
        else if (local?.id === entry.id) next.set(key, local);
      }
      for (const [key, local] of pending) {
        const remote = next.get(key);
        // A previously persisted entry missing from disk has already been removed by a sibling.
        if (remote ? local.timestamp > remote.timestamp : persisted?.get(key)?.id !== local.id) {
          next.set(key, local);
        }
      }
      persisted = stored;
    }
    if (change?.(next) && storage && stored !== undefined) {
      try {
        if (next.size) {
          storage.setItem(storageKey, JSON.stringify([...next.values()].map(({ id, timestamp, op }) => ({
            ...op, queueId: id, queuedAt: timestamp,
          }))));
        } else storage.removeItem(storageKey);
        persisted = next;
        dropped.clear();
      } catch {
        // Keep unpersisted edits and removals in memory until storage can be written again.
      }
    }
    if (next.size === pending.size && [...next].every(([key, entry]) => pending.get(key) === entry)) return;
    pending = next;
    snapshot = new Map([...next].map(([key, entry]) => [key, entry.op]));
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
    for (const entry of pending.values()) readyAt = Math.min(readyAt, entry.readyAt);
    const delay = Math.max(readyAt, retryAt) - Date.now();
    if (delay <= 0) void flush();
    else timer = setTimeout(() => void flush(), delay);
  }

  async function drain() {
    sync();
    while (transport && Date.now() >= retryAt) {
      const ready = [...pending].filter(([, entry]) => entry.readyAt <= Date.now());
      // A queued removal can free room for an addition even if coalescing reordered the two.
      const readyEntry = ready.find(([, { op }]) => op.kind === "pin" && op.pin === null) ?? ready[0];
      if (!readyEntry) return;
      const [key, { id, op }] = readyEntry;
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
      let latest = false;
      sync((next) => {
        latest = next.get(key)?.id === id;
        if (storage) dropped.add(id);
        if (latest) next.delete(key);
        return true;
      });
      reconcile?.(latest);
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
    sync();
    schedule();
  }

  if (storage) environment.window?.addEventListener?.("storage", (event) => {
    const { key, storageArea } = event as Event & { key: string | null; storageArea: Storage | null };
    if (storageArea !== storage || (key !== storageKey && key !== null)) return;
    sync();
    schedule();
  });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    enqueue(op: ViewerStateOperation, delay = 0) {
      const key = keyOf(op);
      const now = Date.now();
      const timestamp = operationTimestamp(op) ?? now;
      sync((next) => {
        const previous = next.get(key);
        if (previous && previous.timestamp > timestamp) return false;
        if (op.kind === "position" && op.position && previous?.op.kind === "position") {
          op = { ...op, position: mergeZooms(previous.op.position ?? undefined, op.position) };
        }
        if (storage && previous) dropped.add(previous.id);
        next.set(key, { id: `${writerId}:${++sequence}`, timestamp, op, readyAt: now + delay });
        return true;
      });
      schedule();
    },
    expeditePosition(workspaceId: string, path: string) {
      const entry = pending.get(operationKey("position", workspaceId, path));
      if (entry) entry.readyAt = 0;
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
          const { workspaceId, path, revision, expectedRevision } = op;
          const answer = await rpc.review({ workspaceId, path, revision, expectedRevision });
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
