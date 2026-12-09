import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PluginStorageLike } from "../client/host-client";
import { createReviewDrafts, pageImageKey, reviewScope } from "../client/review-draft";
import { formatReview } from "../client/review-message";
import { openReviewImageStorage } from "../client/review-image-storage";
import { prepareReviewSend, submitReview } from "../client/review-send";
import { createViewerStateOutbox, pendingPosition } from "../client/viewer-state-outbox";
import { REVIEW_IMAGE_MAX_BASE64_CHARS, REVIEW_MAX_NOTE_CHARS, REVIEW_MAX_NOTES } from "../shared/limits";

import { hostConnection, storageNamespace } from "./fake-plugin-client";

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

  it("flushes pending composing text after rebinding to an unchanged saved draft", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const namespace = storageNamespace();
    const storage = namespace.open();
    const { drafts, stop } = draftsOn(storage);
    await hydrated(drafts);
    const saved = drafts.addNote(scope, note)!;
    await vi.waitFor(async () => expect((await storage.get(reviewKey))?.value).toMatchObject({ notes: [saved] }));
    await drafts.setSendAttempt(scope);
    vi.useFakeTimers();
    drafts.setComposing(scope, note.path, note);
    stop();
    const rebound = namespace.open();
    const cleanup = drafts.bindStorage("host", rebound);
    await vi.advanceTimersByTimeAsync(0);
    expect((await rebound.get(reviewKey))?.value).toMatchObject({ composing: { [note.path]: { text: note.text } } });
    cleanup();
  });

  it("keeps newer composing text typed while the rebind is reading the saved draft", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const namespace = storageNamespace();
    const { drafts, stop } = draftsOn(namespace.open());
    await hydrated(drafts);
    drafts.addNote(scope, note);
    await drafts.setSendAttempt(scope);
    vi.useFakeTimers();
    drafts.setComposing(scope, note.path, note);
    stop();

    const rebound = namespace.open();
    let finishRead!: () => void;
    const reading = new Promise<void>((resolve) => { finishRead = resolve; });
    const transaction = rebound.transaction;
    vi.spyOn(rebound, "transaction").mockImplementationOnce(async (keys, apply) => {
      await reading;
      return transaction(keys, apply);
    });
    const cleanup = drafts.bindStorage("host", rebound);
    try {
      drafts.setComposing(scope, note.path, { ...note, text: "Typed after rebind" });
      await vi.advanceTimersByTimeAsync(300);
      finishRead();
      await vi.advanceTimersByTimeAsync(0);
      expect((await rebound.get(reviewKey))?.value).toMatchObject({ composing: { [note.path]: { text: "Typed after rebind" } } });
    } finally {
      finishRead();
      cleanup();
    }
  });

  it.each(["empty", "repopulated"])("discards pre-disposal edits when rebinding to a %s replacement namespace", async (replacement) => {
    vi.stubGlobal("indexedDB", undefined);
    const storage = storageNamespace().open();
    const { drafts, stop } = draftsOn(storage);
    await hydrated(drafts);
    const old = drafts.addNote(scope, note)!;
    await drafts.setSendAttempt(scope);
    const fresh = storageNamespace().open();
    if (replacement === "repopulated") {
      await fresh.transaction([reviewKey], (tx) => tx.set(reviewKey, {
        notes: [], imageRefs: {}, composing: { [note.path]: { revision: note.revision, page: note.page, text: "New host draft" } },
      }));
    }
    const expected = await fresh.get(reviewKey);
    vi.useFakeTimers();
    drafts.setComposing(scope, note.path, note);
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect.soft(vi.getTimerCount()).toBe(0);
    const cleanup = drafts.bindStorage("host", fresh);
    try {
      await vi.advanceTimersByTimeAsync(300);
      expect(await fresh.get(reviewKey)).toEqual(expected);
      expect(drafts.composing(scope, note.path)?.text).toBe(replacement === "empty" ? undefined : "New host draft");
      expect(drafts.get(scope).notes).toEqual([]);
      expect((await storage.get(reviewKey))?.value).toMatchObject({ notes: [old], composing: {} });
    } finally {
      cleanup();
    }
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

  it("stores web screenshots in IndexedDB and reloads image changes across tabs", async () => {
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
    const web = openReviewImageStorage()!;
    expect(await web.loadImages(scope, [id])).toEqual({ [id]: largeImage });
    expect(JSON.stringify(stored)).not.toContain(largeImage.data);
    second.detachImage(scope, key);
    await vi.waitFor(() => expect(first.get(scope).images).toEqual({}));
    await vi.waitFor(async () => expect(await web.loadImages(scope, [id])).toEqual({}));
  });

  it("rolls back a new screenshot in IDB when the SDK rejects its reference with quota", async () => {
    const indexedDB = new IDBFactory();
    vi.stubGlobal("indexedDB", indexedDB);
    const storage = storageNamespace().open();
    const { drafts } = draftsOn(storage);
    await hydrated(drafts);
    const key = pageImageKey(drafts.addNote(scope, note)!);
    await drafts.setSendAttempt(scope);
    const web = openReviewImageStorage()!;
    const imageBeforeFailure = vi.fn();
    vi.spyOn(storage, "transaction").mockImplementationOnce(async () => {
      const open = indexedDB.open("paseo-doc-viewer-review", 1);
      const staged = await new Promise<unknown[]>((resolve, reject) => {
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const rows = open.result.transaction("images").objectStore("images").getAll();
          rows.onerror = () => { open.result.close(); reject(rows.error); };
          rows.onsuccess = () => { open.result.close(); resolve(rows.result); };
        };
      });
      imageBeforeFailure(staged);
      throw Object.assign(new Error("quota"), { name: "PluginStorageError", code: "quota" });
    });
    expect(drafts.attachImage(scope, key, largeImage)).toBe(true);
    await vi.waitFor(() => expect(drafts.persistError(scope)).toBe("quota"));
    const staged = imageBeforeFailure.mock.calls[0]?.[0];
    expect(staged).toEqual([expect.objectContaining({ scope, image: largeImage })]);
    const id = staged[0].imageKey;
    expect(await web.loadImages(scope, [id])).toEqual({});
    expect((await storage.get(reviewKey))?.value).toMatchObject({ imageRefs: {} });

    await drafts.setSendAttempt(scope);
    expect(drafts.persistError(scope)).toBeNull();
    expect(await web.loadImages(scope, [id])).toEqual({ [id]: largeImage });
  });

  it("sweeps crash leftovers in IDB on bind while keeping live draft and frozen-send images", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const namespace = storageNamespace();
    const storage = namespace.open();
    const { drafts, stop } = draftsOn(storage);
    await hydrated(drafts);
    const key = pageImageKey(drafts.addNote(scope, note)!);
    drafts.attachImage(scope, key, largeImage);
    await drafts.setSendAttempt(scope, prepareReviewSend("agent", formatReview(drafts.get(scope), () => "r1")));
    stop();

    const web = openReviewImageStorage()!;
    const saved = (await storage.get(reviewKey))!.value as { imageRefs: Record<string, string> };
    const send = (await storage.get(attemptKey))!.value as { imageKeys: string[] };
    const liveKeys = [...Object.values(saved.imageRefs), ...send.imageKeys];
    expect(liveKeys).toHaveLength(2);
    const owner = { hostId: "host", workspaceId: "workspace" };
    await web.updateImages(scope, owner, { put: { crash: largeImage }, remove: [] });
    const orphanScope = reviewScope("host", "never-saved");
    await web.updateImages(orphanScope, { ...owner, workspaceId: "never-saved" }, { put: { crash: largeImage }, remove: [] });
    const { stop: cleanup } = draftsOn(namespace.open());
    try {
      await vi.waitFor(async () => {
        expect(Object.keys(await web.loadImages(scope, ["crash"]))).toEqual([]);
        expect(Object.keys(await web.loadImages(orphanScope, ["crash"]))).toEqual([]);
      });
      expect(Object.keys(await web.loadImages(scope, liveKeys))).toEqual(liveKeys);
    } finally {
      cleanup();
    }
  });

  it("blocks sending before persistence or agent RPCs when the host is offline", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { host, set } = hostConnection("offline");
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
    const { host, set } = hostConnection("offline");
    const first = createViewerStateOutbox();
    const stop = first.bind(storage, host);
    const position = { kind: "position", workspaceId: opened.workspaceId, path: opened.path,
      position: { type: "page", index: 3, zoom: 1, text: false }, updatedAt: 90 } as const;
    first.enqueue(position, 10_000);
    first.enqueue(opened);
    await vi.waitFor(async () => expect((await storage.get("outbox/v1"))?.value).toMatchObject([position, opened]));
    stop();

    const reloaded = createViewerStateOutbox();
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
    const first = createViewerStateOutbox();
    first.bind(namespace.open(), hostConnection().host);
    const second = createViewerStateOutbox();
    second.bind(namespace.open(), hostConnection().host);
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
});
