import { z } from "zod";
import { REVIEW_MAX_IMAGES, REVIEW_MAX_NOTES } from "../shared/limits";
import type { PluginStorageLike, PluginStorageTransactionLike as Transaction } from "./host-client";
import type { ComposingNote, PageImage, ReviewNote, SendAttempt } from "./review-draft";
import type { openReviewImageStorage } from "./review-image-storage";

const anchor = { revision: z.string(), page: z.number(), unit: z.enum(["page", "slide"]).optional(), text: z.string() };
const schema = z.object({
  notes: z.array(z.object({ id: z.string(), path: z.string(), ...anchor })),
  composing: z.record(z.string(), z.object(anchor)),
  imageRefs: z.record(z.string(), z.string()),
});
const attemptSchema = z.object({
  messageId: z.string(), agentId: z.string(), startedAt: z.string(), text: z.string(),
  noteIds: z.array(z.string()), noteTexts: z.array(z.string()), pageKeys: z.array(z.string()), imageKeys: z.array(z.string()),
});

export interface StoredReview {
  readonly notes: readonly ReviewNote[];
  readonly composing: Readonly<Record<string, ComposingNote>>;
  readonly imageRefs: Readonly<Record<string, string>>;
  readonly sendAttempt?: Omit<SendAttempt, "images"> & { readonly imageKeys: readonly string[] };
}

export type ReviewChange = (current: StoredReview) => StoredReview;
export type ReviewWrite = { apply: ReviewChange; images?: Readonly<Record<string, PageImage>> };
const EMPTY: StoredReview = { notes: [], composing: {}, imageRefs: {} };
const keysOf = (review: StoredReview) => [...Object.values(review.imageRefs), ...review.sendAttempt?.imageKeys ?? []];

export function reviewSdkStorage(storage: PluginStorageLike, web: ReturnType<typeof openReviewImageStorage>, hostId: string, workspaceId: string) {
  const encoded = encodeURIComponent(workspaceId);
  // Keep the SDK key used by existing drafts, including the workspace named "index".
  const key = `review/v1/${encoded === "index" ? "%69ndex" : encoded}`;
  // A full draft and its frozen send payload can exceed 1 MiB together in UTF-8.
  const attemptKey = `review/v1/send/${encoded}`;
  const keys = [key, attemptKey];
  const scope = `${hostId}\0${workspaceId}`;

  function readDraft(tx: Transaction): StoredReview | null {
    const entry = tx.get(key);
    if (!entry) return null;
    const attempt = tx.get(attemptKey);
    return { ...schema.parse(entry.value), sendAttempt: attempt ? attemptSchema.parse(attempt.value) : undefined };
  }

  function snapshot(tx: Transaction, review: StoredReview) {
    const entry = tx.get(key);
    const revision = entry ? `${entry.revision}\0${tx.get(attemptKey)?.revision ?? ""}` : null;
    return { review, revision };
  }

  function putDraft(tx: Transaction, { sendAttempt, ...draft }: StoredReview, previous?: StoredReview | null) {
    tx.set(key, JSON.parse(JSON.stringify(draft)));
    if (sendAttempt !== previous?.sendAttempt) {
      if (sendAttempt) tx.set(attemptKey, JSON.parse(JSON.stringify(sendAttempt)));
      else tx.remove(attemptKey);
    }
  }

  async function project(review: StoredReview) {
    const keys = keysOf(review);
    const bytes = web && keys.length ? await web.loadImages(scope, keys) : {};
    const images = Object.fromEntries(Object.entries(review.imageRefs).flatMap(([page, id]) => bytes[id] ? [[page, bytes[id]]] : []));
    const sendAttempt = review.sendAttempt && restoreAttempt(review.sendAttempt, bytes);
    return { notes: review.notes, composing: review.composing, images, sendAttempt, missingImageCount: keys.length - Object.keys(bytes).length };
  }

  async function write(writes: readonly ReviewWrite[]) {
    const owner = { hostId, workspaceId };
    const put = Object.assign({}, ...writes.map((write) => write.images));
    const added = Object.keys(put);
    if (web && added.length) await web.updateImages(scope, owner, { put, remove: [] });

    async function removeImages(remove: readonly string[]) {
      if (!web || !remove.length) return;
      try { await web.updateImages(scope, owner, { put: {}, remove }); }
      catch (error) { console.warn("Could not remove unused review images", error); }
    }

    const committed = await storage.transaction(keys, (tx) => {
      const entry = readDraft(tx);
      const previous = entry ?? EMPTY;
      const review = writes.reduce((current, write) => write.apply(current), previous);
      if (review.notes.length > REVIEW_MAX_NOTES) throw new Error("The review draft is full");
      if (Object.keys(review.imageRefs).length > REVIEW_MAX_IMAGES) throw new Error(`At most ${REVIEW_MAX_IMAGES} page images can be attached`);
      const active = review.notes.length > 0 || Object.keys(review.composing).length > 0 || Boolean(review.sendAttempt);
      if (active) {
        if (review !== previous) putDraft(tx, review, entry);
      } else if (entry) {
        tx.remove(key);
        if (entry.sendAttempt) tx.remove(attemptKey);
      }
      const kept = new Set(keysOf(review));
      const removed = [...new Set([...keysOf(previous), ...added])].filter((id) => !kept.has(id));
      return { saved: snapshot(tx, review), removed };
    }).catch(async (failure) => {
      // Each staged image has a fresh ID, and a rejected SDK transaction publishes none of them.
      await removeImages(added);
      throw failure;
    });
    await removeImages(committed.removed);
    return committed.saved;
  }

  return {
    keys: [key, attemptKey],
    hasImages: web !== null,
    read: () => storage.transaction(keys, (tx) => snapshot(tx, readDraft(tx) ?? EMPTY)),
    project,
    referencedImageKeys() {
      return storage.transaction(keys, (tx) => keysOf(readDraft(tx) ?? EMPTY));
    },
    write(writes: readonly ReviewWrite[]) {
      // A sweep must see the SDK references only after the staged IndexedDB writes settle.
      return web ? web.withImageLock(() => write(writes)) : write(writes);
    },
  };
}

function restoreAttempt({ imageKeys, ...attempt }: NonNullable<StoredReview["sendAttempt"]>, bytes: Record<string, PageImage>): SendAttempt {
  return { ...attempt, images: imageKeys.flatMap((id) => bytes[id] ? [bytes[id]] : []) };
}
