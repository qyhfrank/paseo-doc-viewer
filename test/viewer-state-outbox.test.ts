import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPendingPins } from "../client/pins";
import { viewerMarksQueryKey } from "../client/queries";
import { connectViewerStateHost, createViewerStateOutbox, operationKey, pendingPosition, startViewerStateOutbox, viewerStateOutbox, viewerStateTransport, VIEW_QUERY_KEY } from "../client/viewer-state-outbox";
import { DocumentViewStore } from "../server/documents-view";
import { revisionOf } from "../server/revision";
import { markOpened, markReviewed, readViewerState, setPin, ViewerStateStore } from "../server/viewer-state";
import { ERROR_MESSAGES } from "../shared/errors";
import { PINS_MAX_PER_FILE } from "../shared/limits";
import { documentsViewWriteRpc, viewerStateOpenedRpc, viewerStatePinRpc, viewerStateReviewRpc, viewerStateWriteRpc } from "../shared/rpc";
import type { PagePin } from "../shared/viewer-state";
import { workspace } from "./helpers";

const doc = { workspaceId: "w", path: "report.csv" };
const position = (index: number) => ({ type: "page" as const, index, zoom: 1, text: false });
const key = viewerMarksQueryKey(doc.workspaceId, doc.path);

function webStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

function setup() {
  const root = workspace({ [doc.path]: "amount\n4\n" });
  const directory = workspace();
  const store = new ViewerStateStore(directory);
  const views = new DocumentViewStore(directory);
  const revision = () => revisionOf(statSync(join(root, doc.path)));
  const query = new QueryClient();
  const showError = vi.fn();
  const writes = {
    position: vi.fn(async (input) => {
      const { path, position, updatedAt } = viewerStateWriteRpc.input.parse(input);
      return viewerStateWriteRpc.output.parse(await store.write(await store.key(root, path), position, updatedAt));
    }),
    pin: vi.fn(async (input) => {
      const { path, index, pin } = viewerStatePinRpc.input.parse(input);
      return viewerStatePinRpc.output.parse(await setPin(store, root, path, index, pin));
    }),
    review: vi.fn(async (input) => {
      const { path, revision, expectedRevision } = viewerStateReviewRpc.input.parse(input);
      return viewerStateReviewRpc.output.parse(await markReviewed(store, root, path, revision, expectedRevision));
    }),
    opened: vi.fn(async (input) => {
      const { path, revision } = viewerStateOpenedRpc.input.parse(input);
      return viewerStateOpenedRpc.output.parse({ marked: await markOpened(store, root, path, revision) });
    }),
    view: vi.fn(async (input) => {
      const { layout, view } = documentsViewWriteRpc.input.parse(input);
      return documentsViewWriteRpc.output.parse(await views.write(layout, view));
    }),
  };
  return { root, directory, store, views, revision, query, showError, writes, transport: viewerStateTransport(writes, { queryClient: query, showError }) };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("viewer state outbox", () => {
  it("keeps edits from two offline windows after reload, even before either gets a storage event", () => {
    const localStorage = webStorage();
    const first = createViewerStateOutbox("shared", { localStorage });
    const second = createViewerStateOutbox("shared", { localStorage });
    const wide = { kind: "documents-view", layout: "wide", view: "details" } as const;
    const compact = { kind: "documents-view", layout: "compact", view: "previews" } as const;
    first.enqueue(wide);
    second.enqueue(compact);
    const reloaded = createViewerStateOutbox("shared", { localStorage });
    expect([...reloaded.getSnapshot().values()]).toEqual([wide, compact]);
  });

  it("pulls sibling edits and settlements into memory without restoring a settled edit", async () => {
    const localStorage = webStorage();
    const window = new EventTarget();
    const storageKey = "paseo-doc-viewer:outbox:v1:shared";
    const notify = (key = storageKey) => window.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea: localStorage }));
    const first = createViewerStateOutbox("shared", { localStorage, window });
    const second = createViewerStateOutbox("shared", { localStorage });
    const wide = { kind: "documents-view", layout: "wide", view: "details" } as const;
    const compact = { kind: "documents-view", layout: "compact", view: "previews" } as const;
    const changed = vi.fn();
    first.subscribe(changed);
    second.enqueue(wide);
    notify("unrelated-key");
    expect(changed).not.toHaveBeenCalled();
    notify();
    expect([...first.getSnapshot().values()]).toEqual([wide]);
    const received = first.getSnapshot();
    notify();
    expect(first.getSnapshot()).toBe(received);
    expect(changed).toHaveBeenCalledTimes(1);

    const send = vi.fn().mockResolvedValue(undefined);
    second.connect({ send, reject: vi.fn() });
    await second.flush();
    expect(send).toHaveBeenCalledExactlyOnceWith(wide);
    expect(localStorage.getItem(storageKey)).toBeNull();
    first.enqueue(compact);
    notify();
    expect([...first.getSnapshot().values()]).toEqual([compact]);
    expect([...createViewerStateOutbox("shared", { localStorage }).getSnapshot().values()]).toEqual([compact]);
  });

  it("keeps the newer sibling mutation for a shared coalescing key", () => {
    vi.useFakeTimers();
    const localStorage = webStorage();
    const first = createViewerStateOutbox("shared", { localStorage });
    const second = createViewerStateOutbox("shared", { localStorage });
    const newer = { kind: "documents-view", layout: "wide", view: "details" } as const;
    const older = { kind: "documents-view", layout: "wide", view: "list" } as const;
    vi.setSystemTime(200);
    first.enqueue(newer);
    vi.setSystemTime(100);
    second.enqueue(older);
    expect([...second.getSnapshot().values()]).toEqual([newer]);
    expect([...createViewerStateOutbox("shared", { localStorage }).getSnapshot().values()]).toEqual([newer]);
  });

  it("remembers a locally settled ID when storage temporarily refuses its removal", async () => {
    const localStorage = webStorage();
    const window = new EventTarget();
    const storageKey = "paseo-doc-viewer:outbox:v1:shared";
    const first = createViewerStateOutbox("shared", { localStorage, window });
    const second = createViewerStateOutbox("shared", { localStorage });
    const wide = { kind: "documents-view", layout: "wide", view: "details" } as const;
    const compact = { kind: "documents-view", layout: "compact", view: "previews" } as const;
    first.enqueue(wide);
    vi.spyOn(localStorage, "removeItem").mockImplementationOnce(() => { throw new Error("Storage blocked"); });
    const send = vi.fn().mockResolvedValue(undefined);
    const disconnect = first.connect({ send, reject: vi.fn() });
    await first.flush();
    disconnect();
    expect(send).toHaveBeenCalledExactlyOnceWith(wide);
    expect(localStorage.getItem(storageKey)).not.toBeNull();

    second.enqueue(compact);
    window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey, storageArea: localStorage }));
    expect([...first.getSnapshot().values()]).toEqual([compact]);
    const replacement = { ...wide, view: "tree" } as const;
    first.enqueue(replacement);
    expect([...createViewerStateOutbox("shared", { localStorage }).getSnapshot().values()]).toEqual([compact, replacement]);
  });

  it("replays preexisting queues without entry metadata", async () => {
    const localStorage = webStorage();
    const storageKey = "paseo-doc-viewer:outbox:v1:shared";
    const legacy = { kind: "opened", ...doc, revision: "r1" } as const;
    localStorage.setItem(storageKey, JSON.stringify([legacy]));
    const outbox = createViewerStateOutbox("shared", { localStorage });
    const send = vi.fn().mockResolvedValue(undefined);
    outbox.connect({ send, reject: vi.fn() });
    await outbox.flush();
    expect(send).toHaveBeenCalledExactlyOnceWith(legacy);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it("recovers a coalesced position before its debounce expires and rejects an older offline write", async () => {
    const { root, store, directory, transport, writes } = setup();
    const localStorage = webStorage();
    const first = createViewerStateOutbox("host-a", { localStorage });
    first.enqueue({ kind: "position", ...doc, position: { ...position(1), zooms: { wide: 1.5 } }, updatedAt: 80 }, 1000);
    first.enqueue({ kind: "position", ...doc, position: { ...position(2), zooms: { compact: 2 } }, updatedAt: 90 }, 1000);
    first.enqueue({ kind: "position", ...doc, position: position(0), updatedAt: 70 }, 1000);
    const reloaded = createViewerStateOutbox("host-a", { localStorage });
    expect(createViewerStateOutbox("host-b", { localStorage }).getSnapshot().size).toBe(0);
    expect(pendingPosition(reloaded.getSnapshot(), doc.workspaceId, doc.path)).toMatchObject({
      position: { index: 2, zooms: { wide: 1.5, compact: 2 } }, updatedAt: 90,
    });
    const otherDevice = new ViewerStateStore(directory);
    await otherDevice.write(await otherDevice.key(root, doc.path), position(9), 100);
    reloaded.connect(transport);
    await reloaded.flush();
    expect(writes.position).toHaveBeenCalledTimes(1);
    await expect(writes.position.mock.results[0].value).resolves.toEqual({ saved: false });
    expect((await readViewerState(store, root, doc.path)).saved).toEqual({ position: position(9), updatedAt: 100 });
    expect(reloaded.getSnapshot().size).toBe(0);
    expect(localStorage.getItem("paseo-doc-viewer:outbox:v1:host-a")).toBeNull();
  });

  it("publishes one stable snapshot to both pin consumers and replays removals before additions at the limit", async () => {
    const { root, store, transport, query, writes, showError } = setup();
    const base = Array.from({ length: PINS_MAX_PER_FILE }, (_, index) => ({ index, revision: "r1" }));
    const documentKey = await store.key(root, doc.path);
    await store.update(documentKey, () => ({ pins: base }));
    query.setQueryData(key, await readViewerState(store, root, doc.path));
    const outbox = createViewerStateOutbox("native", {});
    const projections = [vi.fn<(snapshot: unknown) => void>(), vi.fn<(snapshot: unknown) => void>()];
    for (const changed of projections) outbox.subscribe(() => changed(outbox.getSnapshot()));
    outbox.enqueue({ kind: "pin", ...doc, index: 1, pin: null });
    outbox.enqueue({ kind: "pin", ...doc, index: PINS_MAX_PER_FILE, pin: { revision: "r1", label: "First label" } });
    outbox.enqueue({ kind: "pin", ...doc, index: PINS_MAX_PER_FILE, pin: { revision: "r2", label: "Latest label" } });
    outbox.enqueue({ kind: "pin", ...doc, index: 2, pin: null });
    outbox.enqueue({ kind: "pin", ...doc, index: 1, pin: { revision: "r2" } });
    const snapshot = outbox.getSnapshot();
    for (const changed of projections) expect(changed.mock.lastCall?.[0]).toBe(snapshot);
    const pending = new Map<number, Omit<PagePin, "index"> | null>();
    for (const op of snapshot.values()) if (op.kind === "pin") pending.set(op.index, op.pin);
    const projected = applyPendingPins(base, pending);
    expect(projected).toHaveLength(PINS_MAX_PER_FILE);
    expect(projected.at(-1)).toEqual({ index: PINS_MAX_PER_FILE, revision: "r2", label: "Latest label" });
    outbox.connect(transport);
    await outbox.flush();
    expect(writes.pin.mock.calls.map(([input]) => input.index)).toEqual([2, 1, PINS_MAX_PER_FILE]);
    expect((await readViewerState(store, root, doc.path)).pins).toEqual(projected);
    expect(query.getQueryData(key)).toMatchObject({ pins: projected });
    expect(showError).not.toHaveBeenCalled();
  });

  it("keeps the earlier review when the offline reviewed revision changes on disk", async () => {
    const { root, store, revision, transport, query, writes, showError } = setup();
    const prior = await markReviewed(store, root, doc.path, revision());
    const outbox = createViewerStateOutbox("native", {});
    writeFileSync(join(root, doc.path), "amount\n3\n5\n");
    const offlineRevision = revision();
    outbox.enqueue({ kind: "review", ...doc, revision: offlineRevision, at: 200 });
    outbox.enqueue({ kind: "opened", ...doc, revision: offlineRevision });
    expect(outbox.getSnapshot().get(operationKey("review", doc.workspaceId, doc.path))).toMatchObject({ revision: offlineRevision, at: 200 });
    writeFileSync(join(root, doc.path), "amount\n7\n10\n12\n");
    query.setQueryData(key, await readViewerState(store, root, doc.path));
    const openKey = ["doc.open", doc.workspaceId, doc.path];
    const recentKey = ["docs.recent", doc.workspaceId];
    query.setQueryData(openKey, {});
    query.setQueryData(recentKey, {});
    outbox.connect(transport);
    await outbox.flush();
    await expect(writes.review.mock.results[0].value).resolves.toEqual({ review: prior.review, revision: revision() });
    expect(query.getQueryData(key)).toMatchObject({ review: prior.review });
    expect(query.getQueryState(openKey)?.isInvalidated).toBe(true);
    expect(query.getQueryState(recentKey)?.isInvalidated).toBe(true);
    expect(showError).toHaveBeenCalledExactlyOnceWith("The file changed while it was open. Check the latest version, then mark it reviewed.");
    expect((await readViewerState(store, root, doc.path)).review).toEqual(prior.review);
    expect((await store.read(await store.key(root, doc.path)))?.opened).toBeUndefined();
    expect(outbox.getSnapshot().size).toBe(0);

    outbox.enqueue({ kind: "opened", ...doc, revision: revision() });
    await outbox.flush();
    expect((await store.read(await store.key(root, doc.path)))?.opened?.revision).toBe(revision());
  });

  it("preserves a newer review when an offline un-review is replayed after reload", async () => {
    const { root, directory, store, revision, transport, query, writes, showError } = setup();
    const expectedRevision = revision();
    await markReviewed(store, root, doc.path, expectedRevision);
    query.setQueryData(key, await readViewerState(store, root, doc.path));
    const localStorage = webStorage();
    const offline = createViewerStateOutbox("host", { localStorage });
    offline.enqueue({ kind: "review", ...doc, revision: null, expectedRevision, at: 200 });

    writeFileSync(join(root, doc.path), "amount\n3\n5\n");
    const newer = await markReviewed(new ViewerStateStore(directory), root, doc.path, revision());
    const outbox = createViewerStateOutbox("host", { localStorage });
    outbox.connect(transport);
    await outbox.flush();

    await expect(writes.review.mock.results[0].value).resolves.toEqual(newer);
    expect(query.getQueryData(key)).toMatchObject({ review: newer.review });
    expect((await readViewerState(store, root, doc.path)).review).toEqual(newer.review);
    expect(showError).not.toHaveBeenCalled();
    expect(outbox.getSnapshot().size).toBe(0);
  });

  it("recovers the last Documents choice independently for each layout and writes each once", async () => {
    const { views, query, transport, writes } = setup();
    const localStorage = webStorage();
    const offline = createViewerStateOutbox("host", { localStorage });
    offline.enqueue({ kind: "documents-view", layout: "wide", view: "details" });
    offline.enqueue({ kind: "documents-view", layout: "compact", view: "previews" });
    offline.enqueue({ kind: "documents-view", layout: "wide", view: "tree" });
    const outbox = createViewerStateOutbox("host", { localStorage });
    expect(outbox.getSnapshot().get(operationKey("documents-view", "wide"))).toMatchObject({ view: "tree" });
    outbox.connect(transport);
    await outbox.flush();
    expect(writes.view.mock.calls).toEqual([[{ layout: "wide", view: "tree" }], [{ layout: "compact", view: "previews" }]]);
    expect(await views.read()).toEqual({ views: { wide: "tree", compact: "previews" } });
    expect(query.getQueryData(VIEW_QUERY_KEY)).toEqual(await views.read());
  });

  it("rolls a permanently rejected Documents choice back to the last confirmed view", async () => {
    const { query, transport, writes } = setup();
    query.setQueryData(VIEW_QUERY_KEY, { views: { wide: "tree", compact: "details" }, confirmed: { wide: "list" } });
    const outbox = createViewerStateOutbox("native", {});
    writes.view.mockRejectedValueOnce(new Error(ERROR_MESSAGES.invalidPath()));
    outbox.enqueue({ kind: "documents-view", layout: "wide", view: "tree" });
    outbox.connect(transport);
    await outbox.flush();
    expect(outbox.getSnapshot().size).toBe(0);
    expect(query.getQueryData(VIEW_QUERY_KEY)).toMatchObject({ views: { wide: "list", compact: "details" } });
  });

  it("wakes on a successful host query without treating optimistic cache writes as reconnects", async () => {
    const { query, writes, showError, views } = setup();
    const stop = startViewerStateOutbox({});
    try {
      const outbox = createViewerStateOutbox("native", {});
      writes.view.mockRejectedValueOnce(new Error("connection closed"));
      connectViewerStateHost(outbox, writes, query, showError);
      outbox.enqueue({ kind: "documents-view", layout: "wide", view: "details" });
      await outbox.flush();
      query.setQueryData(["cached"], true);
      await outbox.flush();
      expect(writes.view).toHaveBeenCalledTimes(1);
      await query.fetchQuery({ queryKey: VIEW_QUERY_KEY, queryFn: () => views.read() });
      await outbox.flush();
      expect(writes.view).toHaveBeenCalledTimes(2);
      expect(await views.read()).toEqual({ views: { wide: "details" } });
    } finally {
      stop();
    }
  });

  it("keeps a replacement queued while the older request is in flight", async () => {
    const outbox = createViewerStateOutbox("native", {});
    let finishFirst!: () => void;
    const first = new Promise<void>((resolve) => { finishFirst = resolve; });
    const send = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
    outbox.connect({ send, reject: vi.fn() });
    outbox.enqueue({ kind: "documents-view", layout: "wide", view: "details" });
    const running = outbox.flush();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    outbox.enqueue({ kind: "documents-view", layout: "wide", view: "tree" });
    expect(outbox.flush()).toBe(running);
    finishFirst();
    await running;
    expect(send.mock.calls.map(([op]) => op.view)).toEqual(["details", "tree"]);
    expect(outbox.getSnapshot().size).toBe(0);
  });

  it("keeps transient failures silent, backs off, and removes a permanently rejected operation", async () => {
    vi.useFakeTimers();
    const outbox = createViewerStateOutbox("native", {});
    const transient = new Error("connection closed");
    const permanent = new Error(ERROR_MESSAGES.invalidPath());
    const send = vi.fn().mockRejectedValueOnce(transient).mockRejectedValueOnce(new Error("[doc:stopped] Stopped")).mockRejectedValueOnce(permanent);
    const reject = vi.fn();
    outbox.connect({ send, reject });
    outbox.enqueue({ kind: "pin", ...doc, index: 0, pin: { revision: "r" } });
    await outbox.flush();
    expect(reject).not.toHaveBeenCalled();
    expect(outbox.getSnapshot().size).toBe(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(2);
    expect(outbox.getSnapshot().size).toBe(1);
    outbox.wake();
    await outbox.flush();
    expect(reject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "pin" }), permanent);
    expect(outbox.getSnapshot().size).toBe(0);
  });

  it("keeps native memory through bundle re-evaluation and falls back when storage access throws", async () => {
    vi.stubGlobal("localStorage", undefined);
    const before = viewerStateOutbox("native-reconnect");
    const op = { kind: "opened" as const, ...doc, revision: "r" };
    before.enqueue(op);
    vi.resetModules();
    const { viewerStateOutbox: reconnected } = await import("../client/viewer-state-outbox");
    expect(reconnected("native-reconnect")).toBe(before);
    expect(reconnected("native-reconnect").getSnapshot().get(operationKey("opened", doc.workspaceId, doc.path))).toEqual(op);
    const outbox = createViewerStateOutbox("restricted", { get localStorage(): never { throw new Error("Storage blocked"); } });
    outbox.enqueue(op);
    expect([...outbox.getSnapshot().values()]).toEqual([op]);
  });
});
