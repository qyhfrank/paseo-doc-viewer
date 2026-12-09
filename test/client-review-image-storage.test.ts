import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReviewDrafts, pageImageKey, reviewScope } from "../client/review-draft";
import { openReviewImageStorage } from "../client/review-image-storage";
import { formatReview } from "../client/review-message";
import { prepareReviewSend, sendReview, submitReview, type ReviewAgents } from "../client/review-send";
import { storageNamespace } from "./fake-plugin-client";

const note = { path: "report.pdf", page: 1, revision: "r1", text: "Check legend" };
const imageKey = pageImageKey(note);
const image = { data: "AAAA", mimeType: "image/png" as const, width: 30, height: 40 };
const owner = { hostId: "host", workspaceId: "workspace" };
const scope = reviewScope(owner.hostId, owner.workspaceId);
const updatedAt = "2026-12-09T04:00:00.000Z";

function draftsOn(namespace: ReturnType<typeof storageNamespace>) {
  const drafts = createReviewDrafts();
  drafts.bindStorage(owner.hostId, namespace.open());
  return drafts;
}

describe("IndexedDB review images", () => {
  beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
  afterEach(() => vi.unstubAllGlobals());

  it("round-trips image bytes across connections and keeps other hosts' images during a sweep", async () => {
    const writer = openReviewImageStorage()!;
    const other = { ...owner, hostId: "other" };
    const otherScope = reviewScope(other.hostId, other.workspaceId);
    await writer.updateImages(scope, owner, { put: { [imageKey]: image }, remove: [] });
    await writer.updateImages(otherScope, other, { put: { [imageKey]: image }, remove: [] });
    const reader = openReviewImageStorage()!;
    expect(await reader.loadImages(scope, [imageKey])).toEqual({ [imageKey]: image });
    expect(await reader.collectOrphans({ hostId: owner.hostId, read: async () => [] })).toBe(1);
    expect(await reader.loadImages(scope, [imageKey])).toEqual({});
    expect(await reader.loadImages(otherScope, [imageKey])).toEqual({ [imageKey]: image });
  });

  it("is unavailable when IndexedDB is absent", () => {
    vi.stubGlobal("indexedDB", undefined);
    expect(openReviewImageStorage()).toBeNull();
  });

  it("restores the review while blocking a retry whose frozen screenshot is missing", async () => {
    const namespace = storageNamespace();
    const drafts = draftsOn(namespace);
    const saved = drafts.addNote(scope, note)!;
    drafts.attachImage(scope, imageKey, image);
    const attempt = prepareReviewSend("agent", formatReview(drafts.get(scope), () => "r1"));
    await drafts.setSendAttempt(scope, attempt);
    const stored = (await namespace.open().get("review/v1/send/workspace"))!.value as { imageKeys: string[] };
    await openReviewImageStorage()!.updateImages(scope, owner, { put: {}, remove: stored.imageKeys });

    const reloaded = draftsOn(namespace);
    await vi.waitFor(() => expect(reloaded.hydrated(scope)).toBe(true));
    expect(reloaded.view(scope)).toMatchObject({
      draft: { notes: [saved], images: { [imageKey]: image } },
      sendAttempt: { ...attempt, images: [] },
      persistError: null, missingImageCount: 1,
    });
    const agents = { ref: vi.fn() };
    await expect(submitReview(reloaded, scope, agents, "agent", formatReview(reloaded.get(scope), () => "r1")))
      .rejects.toThrow("Some images from the original send are unavailable");
    expect(agents.ref).not.toHaveBeenCalled();
    expect(reloaded.view(scope).sendAttempt?.messageId).toBe(attempt.messageId);
  });

  it("recovers an uncertain send, replays the original payload and drops only sent notes", async () => {
    const namespace = storageNamespace();
    const drafts = draftsOn(namespace);
    const sent = drafts.addNote(scope, note)!;
    drafts.attachImage(scope, imageKey, image);
    const original = formatReview(drafts.get(scope), () => "r1", () => "Original pin");
    const attempt = prepareReviewSend("agent", original);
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

    const reloaded = draftsOn(namespace);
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
    const storage = namespace.open();
    expect((await storage.get("review/v1/workspace"))?.value).toMatchObject({ notes: [later], imageRefs: {} });
    expect(await storage.get("review/v1/send/workspace")).toBeNull();
  });
});
