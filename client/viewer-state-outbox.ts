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
import type { PluginHostLike, PluginStorageLike } from "./host-client";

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
const sdkQueue = z.array(storedOperation);
const OUTBOX_KEY = "outbox/v1";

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
  return decodeWebQueue(readWebQueue(storage, key));
}

function readWebQueue(storage: Storage | undefined, key: string): string | null | undefined {
  try { return storage?.getItem(key); } catch { return undefined; }
}

function decodeWebQueue(text: string | null | undefined): Queue | null | undefined {
  if (text === undefined) return undefined;
  if (text === null) return new Map();
  let values: unknown;
  try { values = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(values)) return null;
  return decodeQueue(values);
}

function decodeQueue(values: readonly unknown[]): Queue {
  const result: Queue = new Map();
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

function encodeQueue(queue: Queue) {
  return [...queue.values()].map(({ id, timestamp, op }) => ({ ...op, queueId: id, queuedAt: timestamp }));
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
  let host: PluginHostLike | null = null;
  let sdk: PluginStorageLike | null = null;
  let sdkWork: { storage: PluginStorageLike; settled: Promise<boolean> } | undefined;
  let refresh = false;
  type Change = (next: Queue) => boolean;
  const changes: Change[] = [];

  function publish(next: Queue) {
    if (next.size === pending.size && [...next].every(([key, entry]) => pending.get(key) === entry)) return;
    pending = next;
    snapshot = new Map([...next].map(([key, entry]) => [key, entry.op]));
    for (const listener of listeners) listener();
  }

  function syncWeb(change?: Change) {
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
          storage.setItem(storageKey, JSON.stringify(encodeQueue(next)));
        } else storage.removeItem(storageKey);
        persisted = next;
        dropped.clear();
      } catch {
        // Keep unpersisted edits and removals in memory until storage can be written again.
      }
    }
    publish(next);
  }

  function syncSdk(sdkStorage: PluginStorageLike, change?: Change) {
    if (change) {
      changes.push(change);
      const next = new Map(pending);
      if (change(next)) publish(next);
    }
    refresh = true;
    if (sdkWork?.storage === sdkStorage) return sdkWork.settled;
    const settled = (sdkWork?.settled ?? Promise.resolve()).then(async () => {
      try {
        while (sdk === sdkStorage && refresh) {
          refresh = false;
          const batch = changes.slice();
          const { next, migrated } = await sdkStorage.transaction([OUTBOX_KEY], (tx) => {
            const entry = tx.get(OUTBOX_KEY);
            const legacy = entry ? undefined : readWebQueue(storage, storageKey);
            const imported = decodeWebQueue(legacy);
            // An empty array marks migration even after the last operation settles.
            const next = entry ? decodeQueue(sdkQueue.parse(entry.value)) : imported ?? new Map<string, PendingEntry>();
            for (const [key, item] of next) {
              const local = pending.get(key);
              if (local?.id === item.id) next.set(key, local);
            }
            let dirty = !entry;
            for (const apply of batch) if (apply(next)) dirty = true;
            if (dirty) tx.set(OUTBOX_KEY, JSON.parse(JSON.stringify(encodeQueue(next))));
            return { next, migrated: imported ? legacy : undefined };
          });
          changes.splice(0, batch.length);
          if (storage && typeof migrated === "string" && readWebQueue(storage, storageKey) === migrated) {
            try { storage.removeItem(storageKey); }
            catch (error) { console.warn("Could not remove the migrated viewer state outbox", error); }
          }
          if (sdk !== sdkStorage) return false;
          for (const apply of changes) apply(next);
          publish(next);
        }
        return sdk === sdkStorage;
      } catch (error) {
        console.warn("Could not persist viewer state outbox", error);
        return false;
      } finally {
        if (sdkWork?.settled === settled) sdkWork = undefined;
      }
    });
    sdkWork = { storage: sdkStorage, settled };
    return settled;
  }

  const sync = (change?: Change) => sdk ? syncSdk(sdk, change) : syncWeb(change);
  const connected = () => transport && (!host || host.getStatus() === "online") ? transport : undefined;

  function stopTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function schedule() {
    stopTimer();
    if (running || !connected() || (!snapshot.size && !changes.length)) return;
    let readyAt = changes.length ? Date.now() : Infinity;
    for (const entry of pending.values()) readyAt = Math.min(readyAt, entry.readyAt);
    const delay = Math.max(readyAt, retryAt) - Date.now();
    if (delay <= 0) void flush();
    else timer = setTimeout(() => void flush(), delay);
  }

  async function drain() {
    if (!sdk) syncWeb();
    else if (!await syncSdk(sdk)) {
      deferRetry();
      return;
    }
    while (Date.now() >= retryAt) {
      const connection = connected();
      if (!connection) return;
      const ready = [...pending].filter(([, entry]) => entry.readyAt <= Date.now());
      // A queued removal can free room for an addition even if coalescing reordered the two.
      const readyEntry = ready.find(([, { op }]) => op.kind === "pin" && op.pin === null) ?? ready[0];
      if (!readyEntry) return;
      const [key, { id, op }] = readyEntry;
      let reconcile: Reconcile | void;
      try {
        reconcile = await connection.send(op);
      } catch (error) {
        if (transport !== connection) continue;
        const code = errorCode(error);
        if (code === null || code === "timeout" || code === "stopped") {
          deferRetry();
          return;
        }
        reconcile = (latest) => { if (latest) connection.reject(op, error); };
      }
      if (transport !== connection) continue;
      retryDelay = 500;
      let latest = false;
      const settle = (next: Queue) => {
        latest = next.get(key)?.id === id;
        if (!sdk && storage) dropped.add(id);
        if (latest) next.delete(key);
        return !sdk || latest;
      };
      const saved = sdk ? await syncSdk(sdk, settle) : syncWeb(settle);
      reconcile?.(latest);
      if (saved === false) {
        deferRetry();
        return;
      }
    }
  }

  function deferRetry() {
    retryAt = Date.now() + retryDelay;
    retryDelay = Math.min(retryDelay * 2, 30_000);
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
    if (sdk) void syncSdk(sdk).then(schedule);
    else {
      syncWeb();
      schedule();
    }
  }

  if (storage) environment.window?.addEventListener?.("storage", (event) => {
    if (sdk) return;
    const { key, storageArea } = event as Event & { key: string | null; storageArea: Storage | null };
    if (storageArea !== storage || (key !== storageKey && key !== null)) return;
    sync();
    schedule();
  });

  return {
    bind(nextStorage: PluginStorageLike | null, nextHost: PluginHostLike | null) {
      sdk = nextStorage;
      host = nextHost;
      const unsubscribe = sdk?.subscribe(({ keys, origin }) => {
        if (origin === "external" && keys.includes(OUTBOX_KEY)) wake();
      });
      const unsubscribeStatus = host?.subscribeStatus(wake);
      wake();
      return () => {
        unsubscribe?.();
        unsubscribeStatus?.();
        if (sdk === nextStorage && host === nextHost) {
          sdk = null;
          host = null;
          stopTimer();
        }
      };
    },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    enqueue(op: ViewerStateOperation, delay = 0) {
      const key = keyOf(op);
      const now = Date.now();
      const timestamp = operationTimestamp(op) ?? now;
      const id = `${writerId}:${++sequence}`;
      sync((next) => {
        const previous = next.get(key);
        if (previous && previous.timestamp > timestamp) return false;
        const merged = op.kind === "position" && op.position && previous?.op.kind === "position"
          ? { ...op, position: mergeZooms(previous.op.position ?? undefined, op.position) }
          : op;
        if (!sdk && storage && previous) dropped.add(previous.id);
        next.set(key, { id, timestamp, op: merged, readyAt: pending.get(key)?.id === id ? pending.get(key)!.readyAt : now + delay });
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
const hostsKey = Symbol.for("paseo-doc-viewer/viewer-state-outboxes/v2");
const outboxes: Map<string, Outbox> = Reflect.get(globalThis, hostsKey) ?? new Map();
Reflect.set(globalThis, hostsKey, outboxes);
type Feedback = { queryClient?: QueryClient; showError(message: string): void };
type Connection = { atActivation: boolean; feedback: Feedback; unsubscribe?: () => void; disconnect(): void };
const connections = new Map<Outbox, Connection>();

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

export function startViewerStateOutbox(environment = globalThis as unknown as Environment, hostId?: string) {
  const { window, document } = environment;
  const visible = () => { if (document?.visibilityState === "visible") wakeConnectedOutboxes(); };
  window?.addEventListener?.("online", wakeConnectedOutboxes);
  document?.addEventListener?.("visibilitychange", visible);
  return () => {
    window?.removeEventListener?.("online", wakeConnectedOutboxes);
    document?.removeEventListener?.("visibilitychange", visible);
    for (const [outbox, connection] of connections) {
      if (hostId !== undefined && outboxes.get(hostId) !== outbox) continue;
      connection.disconnect();
      connections.delete(outbox);
    }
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

export function viewerStateTransport(rpc: WriteRpcs, feedback: Feedback): Transport {
  function mergeMarks(workspaceId: string, path: string, change: Partial<ViewerStateReadOutput>) {
    const { queryClient } = feedback;
    if (!queryClient) return;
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
          if (!answer.saved) return () => { void feedback.queryClient?.invalidateQueries({ queryKey: ["doc.open", workspaceId] }); };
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
            void feedback.queryClient?.invalidateQueries({ queryKey: ["docs.recent", workspaceId] });
            if (revision !== null && answer.revision !== revision) {
              void feedback.queryClient?.invalidateQueries({ queryKey: ["doc.open", workspaceId] });
              if (latest) feedback.showError("The file changed while it was open. Check the latest version, then mark it reviewed.");
            }
          };
        }
        case "opened": {
          const { workspaceId, path, revision } = op;
          const { marked } = await rpc.opened({ workspaceId, path, revision });
          return () => {
            if (marked) void feedback.queryClient?.invalidateQueries({ queryKey: ["docs.recent", workspaceId] });
            openedMarks.notify({ workspaceId, path });
          };
        }
        case "documents-view": {
          const answer = await rpc.view({ layout: op.layout, view: op.view });
          return () => {
            void feedback.queryClient?.cancelQueries({ queryKey: VIEW_QUERY_KEY });
            feedback.queryClient?.setQueryData(VIEW_QUERY_KEY, answer);
          };
        }
      }
    },
    reject(op, error) {
      if (op.kind === "pin" || op.kind === "review") feedback.showError(errorText(error));
      if (op.kind === "documents-view") {
        feedback.queryClient?.setQueryData<DocumentsViewCache>(VIEW_QUERY_KEY, (current) => {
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

export function connectViewerStateHost(outbox: Outbox, rpc: WriteRpcs, queryClient?: QueryClient, showError = (message: string) => console.warn(message)) {
  let connection = connections.get(outbox);
  if (!queryClient || !connection || (!connection.atActivation && connection.feedback.queryClient !== queryClient)) {
    connection?.disconnect();
    const feedback = { showError };
    const disconnect = outbox.connect(viewerStateTransport(rpc, feedback));
    connection = { atActivation: !queryClient, feedback, disconnect() { this.unsubscribe?.(); disconnect(); } };
    connections.set(outbox, connection);
  }
  if (!queryClient || connection.feedback.queryClient === queryClient) return;
  connection.unsubscribe?.();
  connection.feedback.queryClient = queryClient;
  connection.feedback.showError = showError;
  connection.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success" && !event.action.manual) outbox.wake();
  });
}
