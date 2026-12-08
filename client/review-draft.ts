import { useSyncExternalStore } from "react";
import { errorText } from "../shared/errors";
import { openReviewPersistence, type PersistedReviewScope, type ReviewPersistence } from "./review-persistence";
import { REVIEW_IMAGE_MAX_BASE64_CHARS, REVIEW_IMAGE_MAX_EDGE_PX, REVIEW_MAX_IMAGES, REVIEW_MAX_NOTE_CHARS, REVIEW_MAX_NOTES } from "../shared/limits";

export type ReviewUnit = "page" | "slide";

export interface ReviewNote {
  readonly id: string;
  readonly path: string;
  readonly revision: string;
  readonly page: number;
  /** Omitted on PDF drafts created by an older client bundle in this app session. */
  readonly unit?: ReviewUnit;
  readonly text: string;
}

export interface PageImage {
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly data: string;
}

export interface ReviewDraft {
  readonly notes: readonly ReviewNote[];
  readonly images: Readonly<Record<string, PageImage>>;
}

const EMPTY: ReviewDraft = { notes: [], images: {} };

export function reviewUnit(note: { readonly unit?: ReviewUnit }): ReviewUnit {
  return note.unit ?? "page";
}

export function noteLocation(note: Pick<ReviewNote, "page" | "unit">): string {
  return `${reviewUnit(note) === "slide" ? "Slide" : "Page"} ${note.page + 1}`;
}

export function pageImageKey({ path, revision, page, unit }: Pick<ReviewNote, "path" | "revision" | "page" | "unit">): string {
  return `${path}\0${revision}\0${page}${unit === "slide" ? "\0slide" : ""}`;
}

// An editor with no text yet follows the file: it keeps its page while that page exists, else
// moves to the last one, where the viewer lands too. A file with no pages closes it.
export function emptyNotePage(page: number, count: number): number | null {
  return count > 0 ? Math.min(page, count - 1) : null;
}

export function reviewScope(hostId: string | undefined, workspaceId: string): string {
  return `${hostId ?? ""}\0${workspaceId}`;
}

function withinBounds(image: PageImage): boolean {
  return image.width <= REVIEW_IMAGE_MAX_EDGE_PX && image.height <= REVIEW_IMAGE_MAX_EDGE_PX && image.data.length <= REVIEW_IMAGE_MAX_BASE64_CHARS;
}

// Text typed in the note composer but not added yet, one per document. Kept beside the draft so a
// workspace switch, which unmounts the viewer, does not lose it. Not part of the sent review.
export interface ComposingNote {
  readonly revision: string;
  readonly page: number;
  readonly unit?: ReviewUnit;
  readonly text: string;
}

export interface SendAttempt {
  readonly messageId: string;
  readonly noteIds: readonly string[];
  readonly noteTexts: readonly string[];
  readonly agentId: string;
  readonly startedAt: string;
  readonly text: string;
  /** The original image list survives even if some of the corresponding bytes are unavailable. */
  readonly pageKeys: readonly string[];
  readonly images: readonly PageImage[];
}

interface DraftView {
  readonly draft: ReviewDraft;
  readonly hydrated: boolean;
  readonly persistError: string | null;
  readonly missingImageCount?: number;
  readonly sendAttempt?: SendAttempt;
  readonly restoredSend: boolean;
}

interface ScopeState {
  view: DraftView;
  readonly storage: ReviewPersistence | null;
  readonly hostId: string;
  readonly workspaceId: string;
  composing: Map<string, ComposingNote>;
  readonly touchedPaths: Set<string>;
  readonly restoredPaths: Set<string>;
  cleared: boolean;
  restoredNotes: number;
  loading?: Promise<void>;
  loadFailed?: boolean;
  savedImageKeys: readonly string[];
  timer?: ReturnType<typeof setTimeout>;
  dirty: boolean;
  writing?: Promise<void>;
}

const MAX_COMPOSING = 50;
const clean = (text: string) => text.trim().slice(0, REVIEW_MAX_NOTE_CHARS);

export function randomHex(bytes: number): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function withNotes(draft: ReviewDraft, notes: readonly ReviewNote[]): ReviewDraft {
  const kept = new Set(notes.map(pageImageKey));
  const images = Object.fromEntries(Object.entries(draft.images).filter(([key]) => kept.has(key)));
  return { notes, images };
}

export function createReviewDrafts(options: { persistence?: ReviewPersistence | null; now?: () => string } = {}) {
  const states = new Map<string, ScopeState>();
  const listeners = new Set<() => void>();
  const now = options.now ?? (() => new Date().toISOString());
  let persistence = options.persistence;
  const publish = (state: ScopeState, patch: Partial<DraftView>) => {
    state.view = { ...state.view, ...patch };
    for (const listener of listeners) listener();
  };

  async function hydrate(scope: string, state: ScopeState, storage: ReviewPersistence) {
    try {
      const saved = await storage.load(scope);
      if (saved) {
        state.savedImageKeys = saved.scope.imageKeys;
        if (!state.cleared) {
          const { draft } = state.view;
          const localIds = new Set(draft.notes.map((note) => note.id));
          const restored = saved.scope.notes.filter((note) => !localIds.has(note.id));
          state.restoredNotes = restored.length;
          let sendAttempt: SendAttempt | undefined;
          let draftImages = saved.images;
          if (saved.scope.sendAttempt) {
            const { imageKeys, ...fields } = saved.scope.sendAttempt;
            const frozenKeys = new Set(imageKeys);
            draftImages = Object.fromEntries(Object.entries(saved.images).filter(([key]) => !frozenKeys.has(key)));
            sendAttempt = { ...fields, images: imageKeys.map((key) => saved.images[key]!) };
          }
          const composing = Object.entries(saved.scope.composing).filter(([path]) => !state.touchedPaths.has(path));
          state.composing = new Map([...composing, ...state.composing].slice(-MAX_COMPOSING));
          for (const [path] of composing) if (state.composing.has(path)) state.restoredPaths.add(path);
          state.view = {
            ...state.view,
            draft: withNotes({ notes: draft.notes, images: { ...draftImages, ...draft.images } }, [...restored, ...draft.notes]),
            missingImageCount: saved.missingImageCount,
            sendAttempt,
            restoredSend: Boolean(sendAttempt),
          };
        }
      }
    } catch (failure) {
      // A failed read leaves the previous saved draft unknown. Keep it intact.
      state.loadFailed = true;
      state.view = { ...state.view, persistError: errorText(failure) || "could not load the saved draft" };
    }
    state.touchedPaths.clear();
    publish(state, { hydrated: true });
  }

  function stateFor(scope: string): ScopeState {
    let state = states.get(scope);
    if (state) return state;
    const separator = scope.indexOf("\0");
    const hostId = separator > 0 ? scope.slice(0, separator) : "";
    if (hostId && persistence === undefined) persistence = openReviewPersistence();
    const storage = hostId ? persistence ?? null : null;
    state = {
      view: { draft: EMPTY, hydrated: !storage, persistError: null, restoredSend: false },
      storage, hostId, workspaceId: scope.slice(separator + 1),
      composing: new Map(), touchedPaths: new Set(), restoredPaths: new Set(), cleared: false, restoredNotes: 0, savedImageKeys: [], dirty: false,
    };
    states.set(scope, state);
    if (storage) state.loading = hydrate(scope, state, storage);
    return state;
  }

  async function write(scope: string, state: ScopeState, storage: ReviewPersistence) {
    const { draft, sendAttempt } = state.view;
    if (draft.notes.length === 0 && state.composing.size === 0 && !sendAttempt) {
      await storage.deleteScope(scope);
      state.savedImageKeys = [];
      return;
    }
    const images = { ...draft.images };
    let attempt: PersistedReviewScope["sendAttempt"];
    if (sendAttempt) {
      const { images: frozen, ...fields } = sendAttempt;
      const imageKeys = frozen.map((image, index) => {
        const key = `\0${fields.messageId}\0${index}`;
        images[key] = image;
        return key;
      });
      attempt = { ...fields, imageKeys };
    }
    const value: PersistedReviewScope = {
      version: 1, hostId: state.hostId, workspaceId: state.workspaceId, notes: draft.notes,
      imageKeys: Object.keys(images), composing: Object.fromEntries(state.composing), sendAttempt: attempt, updatedAt: now(),
    };
    const removed = state.savedImageKeys.filter((key) => !Object.hasOwn(images, key));
    // A different tab can delete any of these images between saves.
    if (storage.saveScopeAndImages && (value.imageKeys.length > 0 || removed.length > 0)) {
      await storage.saveScopeAndImages(scope, value, { put: images, remove: removed });
    } else {
      for (const [key, image] of Object.entries(images)) await storage.putImage(scope, key, image);
      await storage.saveScope(scope, value);
      if (removed.length > 0) await storage.deleteImages(scope, removed);
    }
    state.savedImageKeys = value.imageKeys;
  }

  function save(scope: string, state: ScopeState): Promise<void> {
    const { storage } = state;
    if (!storage || state.loadFailed) return Promise.resolve();
    clearTimeout(state.timer);
    state.timer = undefined;
    state.dirty = true;
    return (state.writing ??= (async () => {
      await state.loading;
      try {
        while (state.dirty && !state.loadFailed) {
          state.dirty = false;
          try {
            await write(scope, state, storage);
            if (state.view.persistError) publish(state, { persistError: null });
          } catch (failure) {
            publish(state, { persistError: errorText(failure) || "could not save the draft" });
          }
        }
      } finally {
        state.writing = undefined;
      }
    })());
  }

  const setDraft = (scope: string, state: ScopeState, draft: ReviewDraft) => {
    publish(state, { draft });
    void save(scope, state);
  };

  function removeNotes(scope: string, ids: readonly string[], sent = false) {
    const state = stateFor(scope);
    const { draft, sendAttempt } = state.view;
    const removed = new Set(ids);
    const notes = draft.notes.filter((note) => !removed.has(note.id) ||
      (sent && note.text !== sendAttempt?.noteTexts[sendAttempt.noteIds.indexOf(note.id)]));
    publish(state, { draft: withNotes(draft, notes), ...(sent ? { sendAttempt: undefined, restoredSend: false } : {}) });
    return save(scope, state);
  }

  return {
    get: (scope: string) => stateFor(scope).view.draft,
    view: (scope: string) => stateFor(scope).view,
    canPersist: (scope: string) => stateFor(scope).storage !== null,
    hydrated: (scope: string) => stateFor(scope).view.hydrated,
    persistError: (scope: string) => stateFor(scope).view.persistError,
    takeRestoredNotes(scope: string) {
      const state = stateFor(scope);
      const count = state.restoredNotes;
      state.restoredNotes = 0;
      return count;
    },
    composing: (scope: string, path: string) => stateFor(scope).composing.get(path),
    wasComposingRestored: (scope: string, path: string) => stateFor(scope).restoredPaths.has(path),
    setComposing(scope: string, path: string, note: ComposingNote | null) {
      const state = stateFor(scope);
      if (!state.view.hydrated) state.touchedPaths.add(path);
      if (!note?.text.trim()) state.restoredPaths.delete(path);
      state.composing.delete(path);
      if (note?.text.trim()) state.composing.set(path, { ...note, text: note.text.slice(0, REVIEW_MAX_NOTE_CHARS) });
      if (state.composing.size > MAX_COMPOSING) state.composing.delete(state.composing.keys().next().value!);
      if (state.storage && !state.loadFailed) {
        clearTimeout(state.timer);
        state.timer = setTimeout(() => void save(scope, state), 300);
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    addNote(scope: string, input: Omit<ReviewNote, "id">): ReviewNote | null {
      const state = stateFor(scope);
      const { draft } = state.view;
      const text = clean(input.text);
      if (!text || draft.notes.length >= REVIEW_MAX_NOTES) return null;
      const note = { ...input, id: `note-${randomHex(8)}`, text };
      setDraft(scope, state, { ...draft, notes: [...draft.notes, note] });
      return note;
    },
    editNote(scope: string, id: string, value: string) {
      const state = stateFor(scope);
      const { draft } = state.view;
      const text = clean(value);
      if (!text) return;
      setDraft(scope, state, { ...draft, notes: draft.notes.map((note) => (note.id === id ? { ...note, text } : note)) });
    },
    removeNote(scope: string, id: string) {
      void removeNotes(scope, [id]);
    },
    removeNotes(scope: string, ids: readonly string[]) {
      void removeNotes(scope, ids);
    },
    finishSend(scope: string, ids: readonly string[]) {
      return removeNotes(scope, ids, true);
    },
    setSendAttempt(scope: string, sendAttempt?: SendAttempt) {
      const state = stateFor(scope);
      publish(state, { sendAttempt, restoredSend: false });
      return save(scope, state);
    },
    attachImage(scope: string, key: string, image: PageImage): boolean {
      const state = stateFor(scope);
      const { draft } = state.view;
      if (!withinBounds(image) || !draft.notes.some((note) => reviewUnit(note) === "page" && pageImageKey(note) === key)) return false;
      if (!(key in draft.images) && Object.keys(draft.images).length >= REVIEW_MAX_IMAGES) return false;
      setDraft(scope, state, { ...draft, images: { ...draft.images, [key]: image } });
      return true;
    },
    detachImage(scope: string, key: string) {
      const state = stateFor(scope);
      const { draft } = state.view;
      if (!(key in draft.images)) return;
      const { [key]: _removed, ...images } = draft.images;
      setDraft(scope, state, { ...draft, images });
    },
    clear(scope: string) {
      const state = stateFor(scope);
      state.cleared = true;
      state.composing.clear();
      state.restoredPaths.clear();
      publish(state, { draft: EMPTY, sendAttempt: undefined, restoredSend: false, missingImageCount: undefined });
      void save(scope, state);
    },
  };
}

export type ReviewDrafts = ReturnType<typeof createReviewDrafts>;

const STORE_KEY = Symbol.for("paseo-doc-viewer/review-drafts/v2");

// A reconnect can evaluate the bundle again in the same app.
export function sharedReviewDrafts(global: object): ReviewDrafts {
  const holder = global as { [STORE_KEY]?: ReviewDrafts };
  if (holder[STORE_KEY]) return holder[STORE_KEY];
  if (global === globalThis) {
    const timer = setTimeout(() => {
      void openReviewPersistence()?.collectOrphans().catch((failure) => console.warn("Could not clean up review images", failure));
    }, 5_000) as ReturnType<typeof setTimeout> & { unref?(): void };
    timer?.unref?.();
  }
  return (holder[STORE_KEY] = createReviewDrafts());
}

export const reviewDrafts = sharedReviewDrafts(globalThis);

export function useReviewDraft(scope: string): DraftView {
  return useSyncExternalStore(reviewDrafts.subscribe, () => reviewDrafts.view(scope), () => reviewDrafts.view(scope));
}
