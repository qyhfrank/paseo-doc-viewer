import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createReviewDrafts, emptyNotePage, pageImageKey, reviewScope, sharedReviewDrafts, type PageImage } from "../client/review-draft";
import { openReviewPersistence, type PersistedReviewScope, type ReviewPersistence } from "../client/review-persistence";
import { REVIEW_IMAGE_MAX_BASE64_CHARS, REVIEW_IMAGE_MAX_EDGE_PX, REVIEW_MAX_IMAGES, REVIEW_MAX_NOTE_CHARS, REVIEW_MAX_NOTES } from "../shared/limits";

const note = (page: number, text = `note ${page}`) => ({ path: "out/report.pdf", revision: "r1", page, text });
const image = { mimeType: "image/png" as const, width: 10, height: 10, data: "AAAA" };

describe("review draft store", () => {
  it("keeps notes per workspace and notifies subscribers", () => {
    const drafts = createReviewDrafts();
    const listener = vi.fn();
    drafts.subscribe(listener);
    drafts.addNote("ws-1", note(3));
    drafts.addNote("ws-1", note(6));
    drafts.addNote("ws-2", note(0));
    expect(drafts.get("ws-1").notes.map((entry) => [entry.page, entry.text])).toEqual([[3, "note 3"], [6, "note 6"]]);
    expect(drafts.get("ws-2").notes).toHaveLength(1);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("returns the same snapshot until the workspace's draft changes", () => {
    const drafts = createReviewDrafts();
    expect(drafts.get("ws-1")).toBe(drafts.get("ws-1"));
    drafts.addNote("ws-1", note(1));
    const before = drafts.get("ws-1");
    drafts.addNote("ws-2", note(1));
    expect(drafts.get("ws-1")).toBe(before);
  });

  it("edits and removes notes, ignoring blank text", () => {
    const drafts = createReviewDrafts();
    const first = drafts.addNote("ws-1", note(1))!;
    drafts.addNote("ws-1", note(2));
    expect(drafts.addNote("ws-1", note(3, "   "))).toBeNull();
    drafts.editNote("ws-1", first.id, "  Legend overlaps the axis  ");
    expect(drafts.get("ws-1").notes[0]!.text).toBe("Legend overlaps the axis");
    drafts.editNote("ws-1", first.id, " ");
    expect(drafts.get("ws-1").notes[0]!.text).toBe("Legend overlaps the axis");
    drafts.removeNote("ws-1", first.id);
    expect(drafts.get("ws-1").notes.map((entry) => entry.page)).toEqual([2]);
  });

  it("bounds the number of notes and the note length", () => {
    const drafts = createReviewDrafts();
    for (let page = 0; page < REVIEW_MAX_NOTES; page++) expect(drafts.addNote("ws-1", note(page))).not.toBeNull();
    expect(drafts.addNote("ws-1", note(99))).toBeNull();
    expect(drafts.get("ws-1").notes).toHaveLength(REVIEW_MAX_NOTES);
    const long = createReviewDrafts().addNote("ws-1", note(1, "x".repeat(REVIEW_MAX_NOTE_CHARS + 50)))!;
    expect(long.text).toHaveLength(REVIEW_MAX_NOTE_CHARS);
  });

  it("attaches one image per page revision, bounded in count, dropped with its last note", () => {
    const drafts = createReviewDrafts();
    const a = drafts.addNote("ws-1", note(1))!;
    const b = drafts.addNote("ws-1", note(1, "second note on the same page"))!;
    const key = pageImageKey(a);
    expect(pageImageKey(b)).toBe(key);
    expect(drafts.attachImage("ws-1", key, image)).toBe(true);
    drafts.removeNote("ws-1", a.id);
    expect(drafts.get("ws-1").images[key]).toEqual(image);
    drafts.removeNote("ws-1", b.id);
    expect(drafts.get("ws-1").images[key]).toBeUndefined();
    for (let page = 0; page <= REVIEW_MAX_IMAGES; page++) drafts.addNote("ws-1", note(page));
    const keys = drafts.get("ws-1").notes.map(pageImageKey);
    keys.slice(0, REVIEW_MAX_IMAGES).forEach((each) => expect(drafts.attachImage("ws-1", each, image)).toBe(true));
    expect(drafts.attachImage("ws-1", keys[REVIEW_MAX_IMAGES]!, image)).toBe(false);
    drafts.detachImage("ws-1", keys[0]!);
    expect(drafts.attachImage("ws-1", keys[REVIEW_MAX_IMAGES]!, image)).toBe(true);
  });

  it("refuses an image for a page no note refers to", () => {
    const drafts = createReviewDrafts();
    expect(drafts.attachImage("ws-1", pageImageKey(note(4)), image)).toBe(false);
  });

  it("clears a workspace's draft", () => {
    const drafts = createReviewDrafts();
    const added = drafts.addNote("ws-1", note(1))!;
    drafts.attachImage("ws-1", pageImageKey(added), image);
    drafts.clear("ws-1");
    expect(drafts.get("ws-1")).toEqual({ notes: [], images: {} });
  });

  it("removes only the notes that were sent, keeping notes added meanwhile", () => {
    const drafts = createReviewDrafts();
    const sent = drafts.addNote("ws-1", note(1))!;
    drafts.attachImage("ws-1", pageImageKey(sent), image);
    const later = drafts.addNote("ws-1", note(2))!;
    drafts.removeNotes("ws-1", [sent.id]);
    expect(drafts.get("ws-1").notes).toEqual([later]);
    expect(drafts.get("ws-1").images).toEqual({});
  });

  it("refuses page images over the edge or size bound", () => {
    const drafts = createReviewDrafts();
    const key = pageImageKey(drafts.addNote("ws-1", note(1))!);
    expect(drafts.attachImage("ws-1", key, { ...image, width: REVIEW_IMAGE_MAX_EDGE_PX + 1 })).toBe(false);
    expect(drafts.attachImage("ws-1", key, { ...image, height: REVIEW_IMAGE_MAX_EDGE_PX + 1 })).toBe(false);
    expect(drafts.attachImage("ws-1", key, { ...image, data: "A".repeat(REVIEW_IMAGE_MAX_BASE64_CHARS + 4) })).toBe(false);
    expect(drafts.attachImage("ws-1", key, { ...image, width: REVIEW_IMAGE_MAX_EDGE_PX, height: REVIEW_IMAGE_MAX_EDGE_PX })).toBe(true);
  });

  it("shares one store across evaluations of the plugin bundle in the same app", () => {
    const global = {};
    const first = sharedReviewDrafts(global);
    first.addNote(reviewScope("host-a", "ws-1"), note(1));
    expect(sharedReviewDrafts(global)).toBe(first);
    expect(sharedReviewDrafts(global).get(reviewScope("host-a", "ws-1")).notes).toHaveLength(1);
    expect(sharedReviewDrafts(global).get(reviewScope("host-b", "ws-1")).notes).toHaveLength(0);
    expect(sharedReviewDrafts({})).not.toBe(first);
  });
});

describe("note being typed", () => {
  it("is kept per document until it is cleared, and an empty one is not kept", () => {
    const drafts = createReviewDrafts();
    drafts.setComposing("ws", "a.pdf", { revision: "r1", page: 2, text: "Half typed" });
    expect(drafts.composing("ws", "a.pdf")).toEqual({ revision: "r1", page: 2, text: "Half typed" });
    expect(drafts.composing("ws", "b.pdf")).toBeUndefined();
    expect(drafts.composing("other", "a.pdf")).toBeUndefined();
    expect(drafts.get("ws").notes).toEqual([]);
    drafts.setComposing("ws", "a.pdf", { revision: "r1", page: 2, text: "   " });
    expect(drafts.composing("ws", "a.pdf")).toBeUndefined();
    drafts.setComposing("ws", "a.pdf", { revision: "r1", page: 2, text: "x" });
    drafts.setComposing("ws", "a.pdf", null);
    expect(drafts.composing("ws", "a.pdf")).toBeUndefined();
  });

  it("keeps at most 50 documents' notes, dropping the oldest", () => {
    const drafts = createReviewDrafts();
    for (let index = 0; index <= 50; index++) drafts.setComposing("ws", `${index}.pdf`, { revision: "r", page: 0, text: "t" });
    expect(drafts.composing("ws", "0.pdf")).toBeUndefined();
    expect(drafts.composing("ws", "50.pdf")).toBeDefined();
  });

  it("moves an empty editor to the last page a rewrite left, or closes it when none is left", () => {
    expect(emptyNotePage(1, 3)).toBe(1);
    expect(emptyNotePage(2, 1)).toBe(0);
    expect(emptyNotePage(4, 3)).toBe(2);
    expect(emptyNotePage(0, 0)).toBeNull();
  });
});

function memoryPersistence(): ReviewPersistence {
  const scopes = new Map<string, PersistedReviewScope>();
  const images = new Map<string, Record<string, PageImage>>();
  return {
    load: vi.fn(async (scope) => {
      const value = scopes.get(scope);
      return value ? structuredClone({ scope: value, images: images.get(scope) ?? {} }) : null;
    }),
    saveScope: vi.fn(async (scope, value) => { scopes.set(scope, structuredClone(value)); }),
    putImage: vi.fn(async (scope, key, image) => {
      images.set(scope, { ...images.get(scope), [key]: structuredClone(image) });
    }),
    deleteImages: vi.fn(async (scope, keys) => {
      const saved = images.get(scope);
      if (saved) for (const key of keys) delete saved[key];
    }),
    collectOrphans: vi.fn(async () => 0),
    deleteScope: vi.fn(async (scope) => { scopes.delete(scope); images.delete(scope); }),
  };
}

const scope = reviewScope("host-a", "ws-1");
const composing = { revision: "r1", page: 2, text: "Half typed" };

describe("review draft persistence", () => {
  it("writes to and restores from a host and workspace partition, with independent random note IDs", async () => {
    const persistence = memoryPersistence();
    const drafts = createReviewDrafts({ persistence });
    const first = drafts.addNote(scope, note(1))!;
    const key = pageImageKey(first);
    drafts.attachImage(scope, key, image);
    drafts.setComposing(scope, first.path, composing);
    await drafts.setSendAttempt(scope);
    const restored = createReviewDrafts({ persistence });
    expect(restored.get(scope).notes).toEqual([]);
    expect(restored.hydrated(scope)).toBe(false);
    await vi.waitFor(() => expect(restored.hydrated(scope)).toBe(true));
    expect(restored.get(scope)).toEqual({ notes: [first], images: { [key]: image } });
    expect(restored.composing(scope, first.path)).toEqual(composing);
    expect(restored.wasComposingRestored(scope, first.path)).toBe(true);
    expect(restored.takeRestoredNotes(scope)).toBe(1);
    expect(restored.takeRestoredNotes(scope)).toBe(0);
    const later = restored.addNote(scope, note(2))!;
    expect(first.id).toMatch(/^note-[0-9a-f]{16}$/);
    expect(later.id).toMatch(/^note-[0-9a-f]{16}$/);
    expect(later.id).not.toBe(first.id);
    for (const other of [reviewScope("host-b", "ws-1"), reviewScope("host-a", "ws-2")]) {
      restored.get(other);
      await vi.waitFor(() => expect(restored.hydrated(other)).toBe(true));
      expect(restored.get(other).notes).toEqual([]);
    }
  });

  it("merges notes, images and composing edits made during hydration before writing", async () => {
    const persistence = memoryPersistence();
    const prior = createReviewDrafts({ persistence });
    const first = prior.addNote(scope, note(1))!;
    const firstKey = pageImageKey(first);
    prior.attachImage(scope, firstKey, image);
    prior.setComposing(scope, first.path, composing);
    prior.setComposing(scope, "keep.pdf", composing);
    prior.setComposing(scope, "discard.pdf", composing);
    await prior.setSendAttempt(scope);

    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const saveScope = vi.fn<ReviewPersistence["saveScope"]>((...args) => persistence.saveScope(...args));
    const drafts = createReviewDrafts({ persistence: { ...persistence, saveScope, load: async (key) => {
      await gate;
      return persistence.load(key);
    } } });
    const second = drafts.addNote(scope, note(2))!;
    const secondKey = pageImageKey(second);
    drafts.attachImage(scope, secondKey, image);
    const replacement = { ...composing, text: "New text" };
    drafts.setComposing(scope, first.path, replacement);
    drafts.setComposing(scope, "discard.pdf", null);
    expect(drafts.get(scope).notes).toEqual([second]);
    expect(saveScope).not.toHaveBeenCalled();
    resume();
    await drafts.setSendAttempt(scope);
    expect(saveScope).toHaveBeenCalledTimes(1);
    expect(drafts.get(scope)).toEqual({ notes: [first, second], images: { [firstKey]: image, [secondKey]: image } });
    expect(drafts.composing(scope, first.path)).toEqual(replacement);
    expect(drafts.composing(scope, "keep.pdf")).toEqual(composing);
    expect(drafts.composing(scope, "discard.pdf")).toBeUndefined();
    expect(await persistence.load(scope)).toMatchObject({ scope: { notes: [first, second], composing: { [first.path]: replacement, "keep.pdf": composing } } });
  });

  it("leaves a scope without a host in memory", async () => {
    const persistence = memoryPersistence();
    const drafts = createReviewDrafts({ persistence });
    const temporary = reviewScope(undefined, "ws-1");
    drafts.addNote(temporary, note(1));
    drafts.setComposing(temporary, "a.pdf", composing);
    await drafts.setSendAttempt(temporary);
    expect(drafts.hydrated(temporary)).toBe(true);
    expect(persistence.load).not.toHaveBeenCalled();
    expect(persistence.saveScope).not.toHaveBeenCalled();
    expect(persistence.deleteScope).not.toHaveBeenCalled();
  });

  it("keeps edits after a failed write, then clears the error on a successful write", async () => {
    const persistence = memoryPersistence();
    const saveScope = vi.fn<ReviewPersistence["saveScope"]>((...args) => persistence.saveScope(...args)).mockRejectedValueOnce(new Error("Quota exceeded"));
    const drafts = createReviewDrafts({ persistence: { ...persistence, saveScope } });
    const added = drafts.addNote(scope, note(1))!;
    await vi.waitFor(() => expect(drafts.persistError(scope)).toBe("Quota exceeded"));
    expect(drafts.get(scope).notes).toEqual([added]);
    drafts.editNote(scope, added.id, "Edited");
    await vi.waitFor(() => expect(drafts.persistError(scope)).toBeNull());
    expect((await persistence.load(scope))?.scope.notes[0]?.text).toBe("Edited");
  });

  it("asks the adapter to delete an image when its last note is removed", async () => {
    const persistence = memoryPersistence();
    const drafts = createReviewDrafts({ persistence });
    const first = drafts.addNote(scope, note(1))!;
    drafts.addNote(scope, note(2));
    const key = pageImageKey(first);
    drafts.attachImage(scope, key, image);
    await drafts.setSendAttempt(scope);
    expect(persistence.putImage).toHaveBeenCalledWith(scope, key, image);
    drafts.removeNote(scope, first.id);
    await drafts.setSendAttempt(scope);
    expect(persistence.deleteImages).toHaveBeenCalledWith(scope, [key]);
  });

  it("saves the image still held by a tab when another tab has removed it", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const storage = openReviewPersistence()!;
    const firstTab = createReviewDrafts({ persistence: storage });
    const added = firstTab.addNote(scope, note(1))!;
    const key = pageImageKey(added);
    firstTab.attachImage(scope, key, image);
    await firstTab.setSendAttempt(scope);

    const secondTab = createReviewDrafts({ persistence: openReviewPersistence() });
    await vi.waitFor(() => expect(secondTab.hydrated(scope)).toBe(true));
    expect(secondTab.get(scope).images).toEqual({ [key]: image });
    firstTab.detachImage(scope, key);
    await firstTab.setSendAttempt(scope);
    expect(await storage.load(scope)).toMatchObject({ scope: { imageKeys: [] }, images: {} });

    secondTab.editNote(scope, added.id, "Edited in the second tab");
    await secondTab.setSendAttempt(scope);
    expect(await storage.load(scope)).toMatchObject({
      scope: { notes: [{ ...added, text: "Edited in the second tab" }], imageKeys: [key] },
      images: { [key]: image },
    });
  });

  it("queues only the latest snapshot behind an active write", async () => {
    const persistence = memoryPersistence();
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const saveScope = vi.fn<ReviewPersistence["saveScope"]>((...args) => persistence.saveScope(...args)).mockImplementationOnce(async (...args) => {
      await gate;
      await persistence.saveScope(...args);
    });
    const drafts = createReviewDrafts({ persistence: { ...persistence, saveScope } });
    const added = drafts.addNote(scope, note(1))!;
    await vi.waitFor(() => expect(saveScope).toHaveBeenCalledTimes(1));
    drafts.editNote(scope, added.id, "Interim");
    drafts.editNote(scope, added.id, "Last");
    const saved = drafts.setSendAttempt(scope);
    expect(saveScope).toHaveBeenCalledTimes(1);
    resume();
    await saved;
    expect(saveScope).toHaveBeenCalledTimes(2);
    expect((await persistence.load(scope))?.scope.notes[0]?.text).toBe("Last");
  });

  it("uses the v2 global key", () => {
    const global = {};
    const drafts = sharedReviewDrafts(global);
    expect(Object.getOwnPropertySymbols(global)).toEqual([Symbol.for("paseo-doc-viewer/review-drafts/v2")]);
    expect(sharedReviewDrafts(global)).toBe(drafts);
  });
});
