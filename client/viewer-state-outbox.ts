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
  queueId: z.string(),
  queuedAt: z.number().nonnegative(),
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

interface EventSource {
  addEventListener(event: string, listener: (event: Event) => void): void;
  removeEventListener(event: string, listener: (event: Event) => void): void;
}
type Environment = { window?: EventSource; document?: EventSource & { visibilityState: string } };

function operationTimestamp(op: ViewerStateOperation): number | undefined {
  if (op.kind === "position") return op.updatedAt;
  if (op.kind === "review") return op.at;
  return undefined;
}

function decodeQueue(value: unknown): Queue {
  const result: Queue = new Map();
  for (const { queueId, queuedAt, ...op } of sdkQueue.parse(value)) {
    result.set(keyOf(op), { id: queueId, timestamp: queuedAt, op, readyAt: 0 });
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

export function createViewerStateOutbox() {
  const writerId = Math.random().toString(36).slice(2);
  let sequence = 0;
  let pending: Queue = new Map();
  let snapshot: Snapshot = new Map();
  const listeners = new Set<() => void>();
  let transport: Transport | undefined;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryAt = 0;
  let retryDelay = 500;
  let binding: { storage: PluginStorageLike; host: PluginHostLike } | undefined;
  let sdkWork: { binding: NonNullable<typeof binding>; settled: Promise<boolean> } | undefined;
  let refresh = false;
  type Change = { apply(next: Queue): boolean; afterSave?(next: Queue): void };
  const changes: Change[] = [];

  function publish(next: Queue) {
    if (next.size === pending.size && [...next].every(([key, entry]) => pending.get(key) === entry)) return;
    pending = next;
    snapshot = new Map([...next].map(([key, entry]) => [key, entry.op]));
    for (const listener of listeners) listener();
  }

  function sync(change?: Change) {
    if (change) {
      changes.push(change);
      if (!change.afterSave) {
        const next = new Map(pending);
        if (change.apply(next)) publish(next);
      }
    }
    const current = binding;
    if (!current) return;
    const { storage } = current;
    refresh = true;
    if (sdkWork?.binding === current) return sdkWork.settled;
    const settled = (sdkWork?.settled ?? Promise.resolve()).then(async () => {
      try {
        while (binding === current && refresh) {
          refresh = false;
          const batch = changes.slice();
          const next = await storage.transaction([OUTBOX_KEY], (tx) => {
            const entry = tx.get(OUTBOX_KEY);
            const next = entry ? decodeQueue(entry.value) : new Map<string, PendingEntry>();
            for (const [key, item] of next) {
              const local = pending.get(key);
              if (local?.id === item.id) next.set(key, local);
            }
            let dirty = false;
            for (const { apply } of batch) if (apply(next)) dirty = true;
            if (dirty) tx.set(OUTBOX_KEY, JSON.parse(JSON.stringify(encodeQueue(next))));
            return next;
          });
          changes.splice(0, batch.length);
          if (binding !== current) return false;
          for (const change of changes) if (!change.afterSave) change.apply(next);
          // Update the confirmed cache before readers stop seeing the pending operation.
          for (const change of batch) change.afterSave?.(next);
          publish(next);
        }
        return binding === current;
      } catch (error) {
        console.warn("Could not persist viewer state outbox", error);
        return false;
      } finally {
        if (sdkWork?.settled === settled) sdkWork = undefined;
      }
    });
    sdkWork = { binding: current, settled };
    return settled;
  }

  const connected = () => binding?.host.getStatus() === "online" ? transport : undefined;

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
    if (!await sync()) {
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
      const saved = await sync({
        apply(next) {
          latest = next.get(key)?.id === id;
          if (latest) next.delete(key);
          return latest;
        },
        afterSave(next) {
          reconcile?.(latest && !next.has(key));
        },
      });
      if (!saved) {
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
    void sync()?.then(schedule);
  }

  return {
    bind(storage: PluginStorageLike, host: PluginHostLike) {
      const current = { storage, host };
      binding = current;
      const unsubscribe = storage.subscribe(({ keys, origin }) => {
        if (origin === "external" && keys.includes(OUTBOX_KEY)) wake();
      });
      const unsubscribeStatus = host.subscribeStatus(wake);
      wake();
      return () => {
        unsubscribe();
        unsubscribeStatus();
        if (binding === current) {
          binding = undefined;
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
      sync({
        apply(next) {
          const previous = next.get(key);
          if (previous && previous.timestamp > timestamp) return false;
          const merged = op.kind === "position" && op.position && previous?.op.kind === "position"
            ? { ...op, position: mergeZooms(previous.op.position ?? undefined, op.position) }
            : op;
          const local = pending.get(key);
          next.set(key, { id, timestamp, op: merged, readyAt: local?.id === id ? local.readyAt : now + delay });
          return true;
        },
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
    outbox = createViewerStateOutbox();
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
