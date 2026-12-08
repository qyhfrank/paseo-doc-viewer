import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { hostOf, storageOf, type PluginHostLike, type PluginStorageLike } from "../client/host-client";
import { createReviewDrafts, pageImageKey, reviewScope } from "../client/review-draft";
import { formatReview } from "../client/review-message";
import { openReviewPersistence } from "../client/review-persistence";
import { prepareReviewSend, submitReview } from "../client/review-send";
import { createViewerStateOutbox, pendingPosition } from "../client/viewer-state-outbox";
import { REVIEW_IMAGE_MAX_BASE64_CHARS, REVIEW_MAX_NOTE_CHARS, REVIEW_MAX_NOTES } from "../shared/limits";

function storageNamespace() {
  type Entry = NonNullable<Awaited<ReturnType<PluginStorageLike["get"]>>>;
  type Listener = Parameters<PluginStorageLike["subscribe"]>[0];
  const data = new Map<string, Entry>();
  const listeners = new Map<Listener, PluginStorageLike>();
  let queue = Promise.resolve();
  let revision = 0;
  return {
    open(): PluginStorageLike {
      const handle: PluginStorageLike = {
        async get(key) {
          await queue;
          return structuredClone(data.get(key) ?? null);
        },
        transaction(keys, mutate) {
          const result = queue.then(() => {
            const checked = (key: string) => {
              if (!keys.includes(key)) throw new Error(`Undeclared storage key: ${key}`);
              return key;
            };
            const writes = new Map<string, Entry | null>();
            const value = mutate({
              get: (key) => structuredClone(writes.has(checked(key)) ? writes.get(key)! : data.get(key) ?? null),
              set(key, input) {
                const value = z.json().parse(input);
                if (Buffer.byteLength(key + JSON.stringify(value)) > 1_048_576) throw new Error("quota");
                writes.set(checked(key), { value, revision: String(++revision) });
              },
              remove: (key) => { writes.set(checked(key), null); },
            });
            for (const [key, entry] of writes) {
              if (entry) data.set(key, entry);
              else data.delete(key);
            }
            if (writes.size) {
              for (const [listener, origin] of listeners) {
                listener({ keys: [...writes.keys()], origin: origin === handle ? "local" : "external" });
              }
            }
            return value;
          });
          queue = result.then(() => {}, () => {});
          return result;
        },
        subscribe(listener) {
          listeners.set(listener, handle);
          return () => { listeners.delete(listener); };
        },
      };
      return handle;
    },
  };
}

function hostConnection(initial: ReturnType<PluginHostLike["getStatus"]>) {
  type Status = ReturnType<PluginHostLike["getStatus"]>;
  let status = initial;
  const listeners = new Set<(status: Status) => void>();
  const host: PluginHostLike = {
    id: "host",
    getStatus: () => status,
    subscribeStatus(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { host, set(statusValue: Status) {
    status = statusValue;
    for (const listener of listeners) listener(status);
  } };
}

const scope = reviewScope("host", "workspace");
const reviewKey = "review/v1/workspace";
const attemptKey = "review/v1/send/workspace";
const note = { path: "report.pdf", page: 0, revision: "r1", text: "Check legend" };
const largeImage = { data: "A".repeat(REVIEW_IMAGE_MAX_BASE64_CHARS), mimeType: "image/png" as const, width: 30, height: 40 };
const opened = { kind: "opened", workspaceId: "workspace", path: note.path, revision: note.revision } as const;
const compact = { kind: "documents-view", layout: "compact", view: "previews" } as const;
const wide = { kind: "documents-view", layout: "wide", view: "details" } as const;

function draftsOn(storage: PluginStorageLike) {
  const drafts = createReviewDrafts();
  const stop = drafts.bindStorage("host", storage);
  return { drafts, stop };
}

async function hydrated(drafts: ReturnType<typeof createReviewDrafts>) {
  await vi.waitFor(() => expect(drafts.hydrated(scope)).toBe(true));
  expect(drafts.persistError(scope)).toBeNull();
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Wave 3 review storage", () => {
  it("round-trips notes, composing and an interrupted send on native without storing screenshot bytes", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const namespace = storageNamespace();
    const writer = namespace.open();
    const { drafts, stop } = draftsOn(writer);
    const saved = drafts.addNote(scope, note)!;
    const imageKey = pageImageKey(saved);
    expect(drafts.attachImage(scope, imageKey, largeImage)).toBe(true);
    drafts.setComposing(scope, "next.pdf", { ...note, text: "Not yet added" });
    const send = prepareReviewSend("agent", formatReview(drafts.get(scope), () => "r1"));
    await drafts.setSendAttempt(scope, send);
    expect(drafts.view(scope)).toMatchObject({ imagesInMemory: true, sendAttempt: send });
    await vi.waitFor(async () => {
      expect((await writer.get(reviewKey))?.value).toMatchObject({
        notes: [saved], composing: { "next.pdf": { text: "Not yet added" } },
      });
    });
    expect(JSON.stringify(await writer.get(reviewKey))).not.toContain(largeImage.data);
    expect((await writer.get(attemptKey))?.value).toMatchObject({ messageId: send.messageId, imageKeys: [] });
    expect(JSON.stringify(await writer.get(attemptKey))).not.toContain(largeImage.data);
    expect((await writer.get("review/v1/index"))?.value).toMatchObject({ workspaces: ["workspace"] });
    stop();

    const { drafts: reloaded } = draftsOn(namespace.open());
    await hydrated(reloaded);
    expect(reloaded.get(scope)).toEqual({ notes: [saved], images: {} });
    expect(reloaded.composing(scope, "next.pdf")?.text).toBe("Not yet added");
    expect(reloaded.view(scope)).toMatchObject({ restoredSend: true, sendAttempt: { ...send, images: [] } });
    expect(reloaded.addNote(scope, note)?.id).not.toBe(saved.id);
  });

  it("debounces composing, trims to the character limit and keeps the latest 50 paths", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const storage = storageNamespace().open();
    const { drafts } = draftsOn(storage);
    await hydrated(drafts);
    vi.useFakeTimers();
    for (let i = 0; i <= 50; i++) drafts.setComposing(scope, `${i}.pdf`, {
      page: 0, revision: "r1", text: "N".repeat(REVIEW_MAX_NOTE_CHARS + 1),
    });
    await vi.advanceTimersByTimeAsync(299);
    expect(await storage.get(reviewKey)).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    const composing = ((await storage.get(reviewKey))?.value as { composing: Record<string, { text: string }> }).composing;
    expect(Object.keys(composing)).toHaveLength(50);
    expect(composing["0.pdf"]).toBeUndefined();
    expect(composing["50.pdf"]?.text).toHaveLength(REVIEW_MAX_NOTE_CHARS);
  });

  it("keeps a full UTF-8 draft and its send payload within the per-value cap", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const storage = storageNamespace().open();
    const { drafts } = draftsOn(storage);
    await hydrated(drafts);
    vi.useFakeTimers();
    const text = "评".repeat(REVIEW_MAX_NOTE_CHARS);
    for (let page = 0; page < REVIEW_MAX_NOTES; page++) {
      drafts.addNote(scope, { ...note, page, text });
      drafts.setComposing(scope, `${page}.pdf`, { ...note, text });
    }
    const send = prepareReviewSend("agent", formatReview(drafts.get(scope), () => "r1"));
    await drafts.persistSendAttempt(scope, send);
    await vi.advanceTimersByTimeAsync(300);
    expect(drafts.persistError(scope)).toBeNull();
    expect((await storage.get(reviewKey))?.value).toMatchObject({ notes: expect.arrayContaining([expect.objectContaining({ text })]) });
    expect((await storage.get(attemptKey))?.value).toMatchObject({ text: send.text });
  });

  it("keeps a failed SDK edit in memory and persists it with the next edit", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const storage = storageNamespace().open();
    const { drafts } = draftsOn(storage);
    await hydrated(drafts);
    vi.spyOn(storage, "transaction").mockRejectedValueOnce(new Error("Plugin storage unavailable"));
    const saved = drafts.addNote(scope, note)!;
    await vi.waitFor(() => expect(drafts.persistError(scope)).toBe("Plugin storage unavailable"));
    expect(drafts.get(scope).notes).toEqual([saved]);
    expect(await storage.get(reviewKey)).toBeNull();
    drafts.editNote(scope, saved.id, "Edited after the storage error");
    await vi.waitFor(async () => {
      expect(drafts.persistError(scope)).toBeNull();
      expect((await storage.get(reviewKey))?.value).toMatchObject({ notes: [{ ...saved, text: "Edited after the storage error" }] });
    });
  });

  it("flushes pending composing text after rebinding the hot cache to a new SDK handle", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const namespace = storageNamespace();
    const { drafts, stop } = draftsOn(namespace.open());
    await hydrated(drafts);
    vi.useFakeTimers();
    drafts.setComposing(scope, note.path, note);
    stop();
    await vi.advanceTimersByTimeAsync(300);
    const storage = namespace.open();
    expect(await storage.get(reviewKey)).toBeNull();
    const cleanup = drafts.bindStorage("host", storage);
    await vi.advanceTimersByTimeAsync(0);
    expect((await storage.get(reviewKey))?.value).toMatchObject({ composing: { [note.path]: { text: note.text } } });
    cleanup();
  });

  it("merges concurrent adds and reloads external edits and removals without losing local composing", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const namespace = storageNamespace();
    const { drafts: first } = draftsOn(namespace.open());
    const { drafts: second } = draftsOn(namespace.open());
    await Promise.all([hydrated(first), hydrated(second)]);
    const a = first.addNote(scope, note)!;
    const b = second.addNote(scope, { ...note, page: 1 })!;
    await vi.waitFor(() => {
      expect(first.get(scope).notes).toEqual([a, b]);
      expect(second.get(scope).notes).toEqual([a, b]);
    });
    first.setComposing(scope, "new.pdf", { ...note, text: "Editing in the first tab" });
    second.editNote(scope, a.id, "Edited in the second tab");
    first.removeNote(scope, b.id);
    await vi.waitFor(() => {
      expect(first.get(scope).notes).toEqual([{ ...a, text: "Edited in the second tab" }]);
      expect(second.get(scope).notes).toEqual(first.get(scope).notes);
    });
    expect(first.composing(scope, "new.pdf")?.text).toBe("Editing in the first tab");
    await vi.waitFor(() => expect(second.composing(scope, "new.pdf")?.text).toBe("Editing in the first tab"));
  });

  it("keeps the first send attempt when two tabs start a send at once", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const namespace = storageNamespace();
    const { drafts: first } = draftsOn(namespace.open());
    const { drafts: second } = draftsOn(namespace.open());
    await Promise.all([hydrated(first), hydrated(second)]);
    const saved = first.addNote(scope, note)!;
    await vi.waitFor(() => expect(second.get(scope).notes).toEqual([saved]));
    const preview = formatReview(first.get(scope), () => "r1");
    const earlier = prepareReviewSend("first-agent", preview);
    const later = prepareReviewSend("other-agent", preview);
    const firstSend = first.persistSendAttempt(scope, earlier);
    const secondSend = second.persistSendAttempt(scope, later);
    await Promise.all([
      expect(firstSend).resolves.toBeUndefined(),
      expect(secondSend).rejects.toThrow("already pending in another window"),
    ]);
    expect(second.view(scope).sendAttempt).toEqual(earlier);
  });

  it("migrates Wave 1 text and frozen send once and uses its original images store on web", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const legacy = openReviewPersistence()!;
    const saved = { ...note, id: "note-legacy" };
    const key = pageImageKey(saved);
    const draft = { notes: [saved], images: { [key]: largeImage } };
    const { images: _images, ...attempt } = prepareReviewSend("agent", formatReview(draft, () => "r1"));
    const frozen = `\0${attempt.messageId}\0${0}`;
    const scopeData = {
      version: 1 as const, hostId: "host", workspaceId: "workspace", notes: [saved],
      composing: { "next.pdf": { ...note, text: "Legacy composing" } },
      imageKeys: [key, frozen], sendAttempt: { ...attempt, imageKeys: [frozen] }, updatedAt: new Date().toISOString(),
    };
    await legacy.saveScopeAndImages!(scope, scopeData, { put: { [key]: largeImage, [frozen]: largeImage }, remove: [] });
    const namespace = storageNamespace();
    const first = namespace.open();
    const { drafts: migrated, stop } = draftsOn(first);
    await hydrated(migrated);
    expect(migrated.get(scope)).toEqual(draft);
    expect(migrated.view(scope)).toMatchObject({ imagesInMemory: false, sendAttempt: { ...attempt, images: [largeImage] } });
    expect(migrated.composing(scope, "next.pdf")?.text).toBe("Legacy composing");
    expect(JSON.stringify(await first.get(reviewKey))).not.toContain(largeImage.data);
    expect((await legacy.load(scope))?.scope).toMatchObject({ notes: [], composing: {}, imageKeys: [key, frozen] });

    const { drafts: sibling } = draftsOn(namespace.open());
    await hydrated(sibling);
    expect(sibling.get(scope)).toEqual(draft);
    migrated.clear(scope);
    await vi.waitFor(() => expect(sibling.get(scope).notes).toEqual([]));
    expect(await first.get(reviewKey)).toBeNull();
    stop();
    await legacy.saveScope(scope, scopeData);
    const { drafts: reloaded } = draftsOn(namespace.open());
    await hydrated(reloaded);
    expect(reloaded.get(scope)).toEqual({ notes: [], images: {} });
    expect(reloaded.composing(scope, "next.pdf")).toBeUndefined();
  });

  it("stores new web screenshots in Wave 1 IDB and reloads image changes across tabs", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const namespace = storageNamespace();
    const storage = namespace.open();
    const { drafts: first } = draftsOn(storage);
    const { drafts: second } = draftsOn(namespace.open());
    await Promise.all([hydrated(first), hydrated(second)]);
    const added = first.addNote(scope, note)!;
    const key = pageImageKey(added);
    expect(first.attachImage(scope, key, largeImage)).toBe(true);
    await vi.waitFor(() => expect(second.get(scope).images[key]).toEqual(largeImage));
    const { drafts: reloaded } = draftsOn(namespace.open());
    await hydrated(reloaded);
    expect(reloaded.get(scope).images[key]).toEqual(largeImage);
    const stored = (await storage.get(reviewKey))?.value as { imageRefs: Record<string, string> };
    const id = stored.imageRefs[key]!;
    const legacy = openReviewPersistence()!;
    expect(await legacy.loadImages(scope, [id])).toEqual({ [id]: largeImage });
    expect(JSON.stringify(stored)).not.toContain(largeImage.data);
    second.detachImage(scope, key);
    await vi.waitFor(() => expect(first.get(scope).images).toEqual({}));
    await vi.waitFor(async () => expect(await legacy.loadImages(scope, [id])).toEqual({}));
  });

  it("keeps old hosts on Wave 1 IndexedDB or in memory when IndexedDB is absent", async () => {
    expect(storageOf({})).toBeNull();
    expect(storageOf({ storage: { get: () => {} } })).toBeNull();
    expect(hostOf({})).toBeNull();
    vi.stubGlobal("indexedDB", new IDBFactory());
    const legacy = createReviewDrafts();
    const saved = legacy.addNote(scope, note)!;
    await legacy.setSendAttempt(scope);
    const web = createReviewDrafts();
    await hydrated(web);
    expect(web.get(scope).notes).toEqual([saved]);
    vi.stubGlobal("indexedDB", undefined);
    const native = createReviewDrafts();
    expect(native.canPersist(scope)).toBe(false);
    expect(native.view(scope).imagesInMemory).toBe(true);
  });

  it("blocks sending before persistence or agent RPCs when the host is offline", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { host, set } = hostConnection("offline");
    expect(hostOf({ host })).toBe(host);
    const { drafts } = draftsOn(storageNamespace().open());
    drafts.addNote(scope, note);
    const agents = { ref: vi.fn() };
    const preview = formatReview(drafts.get(scope), () => "r1");
    for (const status of ["idle", "connecting", "offline", "error"] as const) {
      set(status);
      await expect(submitReview(drafts, scope, agents, "agent", preview, () => host.getStatus() === "online")).rejects.toThrow("Reconnect");
      expect(drafts.view(scope).sendAttempt).toBeUndefined();
    }
    expect(agents.ref).not.toHaveBeenCalled();
  });
});

describe("Wave 3 viewer-state outbox", () => {
  it("persists a native queue before debounce, restores it and replays only after the host is online", async () => {
    const namespace = storageNamespace();
    const storage = namespace.open();
    expect(storageOf({ storage })).toBe(storage);
    const { host, set } = hostConnection("offline");
    const first = createViewerStateOutbox("host", {});
    const stop = first.bind(storage, host);
    const position = { kind: "position", workspaceId: opened.workspaceId, path: opened.path,
      position: { type: "page", index: 3, zoom: 1, text: false }, updatedAt: 90 } as const;
    first.enqueue(position, 10_000);
    first.enqueue(opened);
    await vi.waitFor(async () => expect((await storage.get("outbox/v1"))?.value).toMatchObject([position, opened]));
    stop();

    const reloaded = createViewerStateOutbox("host", {});
    reloaded.bind(namespace.open(), host);
    const send = vi.fn().mockResolvedValue(undefined);
    const disconnect = reloaded.connect({ send, reject: vi.fn() });
    await reloaded.flush();
    expect(send).not.toHaveBeenCalled();
    expect(pendingPosition(reloaded.getSnapshot(), opened.workspaceId, opened.path)).toEqual(position);
    set("online");
    await reloaded.flush();
    expect(send.mock.calls).toEqual([[position], [opened]]);
    expect((await storage.get("outbox/v1"))?.value).toEqual([]);
    disconnect();
  });

  it("merges concurrent external changes and settles only the matching queue ID", async () => {
    const namespace = storageNamespace();
    const first = createViewerStateOutbox("host", {});
    first.bind(namespace.open(), null);
    const second = createViewerStateOutbox("host", {});
    second.bind(namespace.open(), null);
    first.enqueue(wide);
    second.enqueue(compact);
    await vi.waitFor(() => {
      expect([...first.getSnapshot().values()]).toEqual([wide, compact]);
      expect([...second.getSnapshot().values()]).toEqual([wide, compact]);
    });
    let finish!: () => void;
    const send = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
    const disconnect = first.connect({ send, reject: vi.fn() });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(wide));
    const replacement = { ...wide, view: "list" } as const;
    second.enqueue(replacement);
    await vi.waitFor(() => expect([...first.getSnapshot().values()]).toContainEqual(replacement));
    finish();
    await first.flush();
    expect(send.mock.calls).toEqual([[wide], [replacement], [compact]]);
    await vi.waitFor(() => expect(second.getSnapshot().size).toBe(0));
    disconnect();
  });

  it("migrates the host's Wave 2 localStorage queue once, including after it is drained", async () => {
    const oldKey = "paseo-doc-viewer:outbox:v1:host";
    const values = new Map([[oldKey, JSON.stringify([opened])]]);
    const localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    expect([...createViewerStateOutbox("host", { localStorage }).getSnapshot().values()]).toEqual([opened]);
    const namespace = storageNamespace();
    const storage = namespace.open();
    const migrated = createViewerStateOutbox("host", { localStorage });
    migrated.bind(storage, null);
    const send = vi.fn().mockResolvedValue(undefined);
    const stop = migrated.connect({ send, reject: vi.fn() });
    await migrated.flush();
    expect(send).toHaveBeenCalledExactlyOnceWith(opened);
    expect((await storage.get("outbox/v1"))?.value).toEqual([]);
    expect(values.has(oldKey)).toBe(false);
    stop();
    values.set(oldKey, JSON.stringify([compact satisfies JsonValue]));
    const reloaded = createViewerStateOutbox("host", { localStorage });
    reloaded.bind(namespace.open(), null);
    const replay = vi.fn();
    const disconnect = reloaded.connect({ send: replay, reject: vi.fn() });
    await reloaded.flush();
    expect(replay).not.toHaveBeenCalled();
    expect(reloaded.getSnapshot().size).toBe(0);
    disconnect();
  });
});
