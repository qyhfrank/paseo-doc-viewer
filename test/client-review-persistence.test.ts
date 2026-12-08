import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReviewDrafts, pageImageKey, reviewScope } from "../client/review-draft";
import { formatReview } from "../client/review-message";
import { openReviewPersistence, type PersistedReviewScope } from "../client/review-persistence";
import { prepareReviewSend, sendReview, submitReview, type ReviewAgents } from "../client/review-send";

const note = { id: "note-123", path: "report.pdf", page: 1, revision: "r1", text: "Check legend" };
const imageKey = pageImageKey(note);
const image = { data: "AAAA", mimeType: "image/png" as const, width: 30, height: 40 };
const scope = reviewScope("host", "workspace");
const other = reviewScope("other", "workspace");
const updatedAt = "2026-12-09T04:00:00.000Z";
const record: PersistedReviewScope = {
  version: 1, hostId: "host", workspaceId: "workspace", notes: [note],
  imageKeys: [imageKey], composing: { [note.path]: { page: 2, revision: "r1", text: "Pending" } }, updatedAt,
};

describe("IndexedDB review persistence", () => {
  beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
  afterEach(() => vi.unstubAllGlobals());

  it("round-trips scopes and image bytes across independent connections", async () => {
    const writer = openReviewPersistence()!;
    await writer.putImage(scope, imageKey, image);
    await writer.saveScope(scope, record);
    const reader = openReviewPersistence()!;
    expect(await reader.load(scope)).toEqual({ scope: record, images: { [imageKey]: image } });
    expect(await reader.load(other)).toBeNull();
  });

  it("restores notes, composing text and remaining images when image rows go missing", async () => {
    const storage = openReviewPersistence()!;
    const second = { ...note, id: "note-456", page: 2, text: "Check the scale" };
    const secondKey = pageImageKey(second);
    const secondImage = { ...image, data: "AAAB" };
    const draft = { notes: [note, second], images: { [imageKey]: image, [secondKey]: secondImage } };
    const { images: _frozen, ...attempt } = prepareReviewSend("agent", draft, formatReview(draft, () => "r1"));
    const missingFrozen = `\0${attempt.messageId}\0${0}`;
    const keptFrozen = `\0${attempt.messageId}\0${1}`;
    await storage.putImage(scope, imageKey, image);
    await storage.putImage(scope, secondKey, secondImage);
    await storage.putImage(scope, missingFrozen, image);
    await storage.putImage(scope, keptFrozen, secondImage);
    await storage.saveScope(scope, {
      ...record, notes: draft.notes, imageKeys: [imageKey, secondKey, missingFrozen, keptFrozen],
      sendAttempt: { ...attempt, imageKeys: [missingFrozen, keptFrozen] },
    });
    await storage.deleteImages(scope, [imageKey, missingFrozen]);

    expect(await storage.load(scope)).toEqual({
      scope: {
        ...record, notes: draft.notes, imageKeys: [secondKey, keptFrozen],
        sendAttempt: { ...attempt, imageKeys: [keptFrozen] },
      },
      images: { [secondKey]: secondImage, [keptFrozen]: secondImage },
      missingImageCount: 2,
    });
    const reloaded = createReviewDrafts({ persistence: storage });
    await vi.waitFor(() => expect(reloaded.hydrated(scope)).toBe(true));
    expect(reloaded.view(scope)).toMatchObject({
      draft: { notes: draft.notes, images: { [secondKey]: secondImage } },
      sendAttempt: { ...attempt, images: [secondImage] },
      persistError: null, missingImageCount: 2,
    });
    expect(reloaded.composing(scope, note.path)).toEqual(record.composing[note.path]);
    const agents = { ref: vi.fn() };
    await expect(submitReview(reloaded, scope, agents, "agent", formatReview(reloaded.get(scope), () => "r1")))
      .rejects.toThrow("Some images from the original send are unavailable");
    expect(agents.ref).not.toHaveBeenCalled();
    expect(reloaded.view(scope).sendAttempt?.messageId).toBe(attempt.messageId);
    await reloaded.setSendAttempt(scope);
    expect(await storage.load(scope)).toEqual({
      scope: { ...record, updatedAt: expect.any(String), notes: draft.notes, imageKeys: [secondKey], sendAttempt: undefined },
      images: { [secondKey]: secondImage },
    });
  });

  it("deletes both unlisted images and images without a scope, leaving listed images", async () => {
    const storage = openReviewPersistence()!;
    await storage.putImage(scope, imageKey, image);
    await storage.saveScope(scope, record);
    await storage.putImage(scope, "unlisted", image);
    await storage.putImage(other, imageKey, image);
    expect(await storage.collectOrphans()).toBe(2);
    expect(await storage.collectOrphans()).toBe(0);
    expect((await storage.load(scope))?.images).toEqual({ [imageKey]: image });
  });

  it("deletes a scope and all its images, including unlisted ones, without touching another scope", async () => {
    const storage = openReviewPersistence()!;
    await storage.putImage(scope, imageKey, image);
    await storage.putImage(scope, "unlisted", image);
    await storage.saveScope(scope, record);
    await storage.putImage(other, imageKey, image);
    await storage.saveScope(other, { ...record, hostId: "other" });
    await storage.deleteScope(scope);
    expect(await storage.load(scope)).toBeNull();
    expect((await storage.load(other))?.images).toEqual({ [imageKey]: image });
    expect(await storage.collectOrphans()).toBe(0);
  });

  it("is unavailable when indexedDB is absent", () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(openReviewPersistence()).toBeNull();
  });

  it("removes an image only after its last note is removed, even when the scope stays", async () => {
    const storage = openReviewPersistence()!;
    const drafts = createReviewDrafts({ persistence: storage, now: () => updatedAt });
    const first = drafts.addNote(scope, note)!;
    const second = drafts.addNote(scope, { ...note, text: "Same page" })!;
    const remaining = drafts.addNote(scope, { ...note, page: 2 })!;
    drafts.attachImage(scope, imageKey, image);
    await drafts.setSendAttempt(scope);
    drafts.removeNote(scope, first.id);
    await drafts.setSendAttempt(scope);
    expect((await storage.load(scope))?.images).toEqual({ [imageKey]: image });
    drafts.removeNote(scope, second.id);
    await drafts.setSendAttempt(scope);
    expect(await storage.load(scope)).toMatchObject({ scope: { notes: [remaining], imageKeys: [], updatedAt }, images: {} });
    expect(await storage.collectOrphans()).toBe(0);
  });

  it("debounces typing, then restores the saved composing revision without a completed note", async () => {
    const storage = openReviewPersistence()!;
    const saveScope = vi.fn(storage.saveScope);
    const drafts = createReviewDrafts({ persistence: { ...storage, saveScope } });
    drafts.setComposing(scope, note.path, { page: 0, revision: "r1", text: "First" });
    drafts.setComposing(scope, note.path, { page: 0, revision: "r1", text: "Second" });
    expect(saveScope).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(saveScope).toHaveBeenCalledTimes(1));
    const reloaded = createReviewDrafts();
    reloaded.get(scope);
    await vi.waitFor(() => expect(reloaded.hydrated(scope)).toBe(true));
    expect(reloaded.get(scope).notes).toHaveLength(0);
    expect(reloaded.composing(scope, note.path)).toEqual({ page: 0, revision: "r1", text: "Second" });
  });

  it("recovers an uncertain send, replays the original payload and drops only sent notes", async () => {
    const storage = openReviewPersistence()!;
    const drafts = createReviewDrafts({ persistence: storage });
    const sent = drafts.addNote(scope, note)!;
    drafts.attachImage(scope, imageKey, image);
    const firstDraft = drafts.get(scope);
    const original = formatReview(firstDraft, () => "r1", () => "Original pin");
    const attempt = prepareReviewSend("agent", firstDraft, original);
    await drafts.setSendAttempt(scope, attempt);

    const deliveries = new Map<string, string>();
    const send = vi.fn<ReturnType<ReviewAgents["ref"]>["send"]>(async (text, options) => {
      const payload = JSON.stringify({ text, options });
      const prior = deliveries.get(options.messageId);
      if (prior !== undefined) {
        expect(payload).toBe(prior);
        return;
      }
      deliveries.set(options.messageId, payload);
      throw new Error("Connection lost after delivery");
    });
    const agents: ReviewAgents = { ref: () => ({
      refresh: async () => ({ agent: { id: "agent", provider: "codex", title: null, status: "idle", updatedAt, pendingPermissions: [] } }), send,
    }) };
    await expect(sendReview(agents, attempt.agentId, attempt, attempt.messageId)).rejects.toThrow("Connection lost");
    const later = drafts.addNote(scope, { ...note, page: 2, text: "Added later" })!;
    drafts.detachImage(scope, imageKey);
    await drafts.setSendAttempt(scope, attempt);
    expect(await storage.collectOrphans()).toBe(0);

    const reloaded = createReviewDrafts();
    reloaded.get(scope);
    await vi.waitFor(() => expect(reloaded.hydrated(scope)).toBe(true));
    const restored = reloaded.view(scope);
    expect(restored.restoredSend).toBe(true);
    expect(restored.sendAttempt).toEqual(attempt);
    expect(restored.draft).toEqual({ notes: [sent, later], images: {} });
    const retry = restored.sendAttempt!;
    expect(formatReview(restored.draft, () => "r2").text).not.toBe(retry.text);
    await expect(sendReview(agents, retry.agentId, retry, retry.messageId)).resolves.toEqual({ status: "sent" });
    expect(deliveries.size).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    await reloaded.finishSend(scope, retry.noteIds);
    expect((await storage.load(scope))?.scope).toMatchObject({ notes: [later], imageKeys: [], sendAttempt: undefined });
    expect(await storage.collectOrphans()).toBe(0);
  });
});
