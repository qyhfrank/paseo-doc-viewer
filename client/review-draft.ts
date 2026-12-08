import { useSyncExternalStore } from "react";
import { errorText } from "../shared/errors";
import type { PluginStorageLike } from "./host-client";
import { openReviewPersistence, type PersistedReviewScope, type ReviewPersistence } from "./review-persistence";
import { reviewSdkStorage, type ReviewWrite } from "./review-sdk-storage";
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
  readonly imagesInMemory?: boolean;
}

interface ScopeState {
  view: DraftView;
  readonly storage: ReviewPersistence | null;
  readonly hostId: string;
  readonly workspaceId: string;
  sdk?: ReturnType<typeof reviewSdkStorage>;
  sdkRevision?: string | null;
  rebind?: { writes: ReviewWrite[]; composing: Map<string, ComposingNote | null> };
  readonly writes: ReviewWrite[];
  composingChanges: Map<string, ComposingNote | null>;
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

function withComposing(current: Iterable<readonly [string, ComposingNote]>, changes: Iterable<readonly [string, ComposingNote | null]>) {
  const composing = new Map(current);
  for (const [path, note] of changes) {
    composing.delete(path);
    if (note) composing.set(path, note);
  }
  return new Map([...composing].slice(-MAX_COMPOSING));
}

export function createReviewDrafts(options: { persistence?: ReviewPersistence | null; now?: () => string } = {}) {
  const states = new Map<string, ScopeState>();
  const storages = new Map<string, { storage: PluginStorageLike }>();
  const listeners = new Set<() => void>();
  const now = options.now ?? (() => new Date().toISOString());
  let persistence = options.persistence;
  let web: ReturnType<typeof openReviewPersistence> | undefined;
  function webPersistence() {
    if (web === undefined) web = openReviewPersistence();
    return web;
  }
  const publish = (state: ScopeState, patch: Partial<DraftView>) => {
    state.view = { ...state.view, ...patch };
    for (const listener of listeners) listener();
  };

  function syncSdk(state: ScopeState, refresh = false): Promise<void> {
    const sdk = state.sdk;
    if (!sdk) return Promise.resolve();
    state.dirty ||= refresh;
    return (state.writing ??= Promise.resolve().then(async () => {
      try {
        while (state.sdk === sdk && (state.dirty || state.writes.length || state.rebind)) {
          state.dirty = false;
          let writes = state.writes.slice();
          try {
            let initial = !state.view.hydrated;
            let saved: Awaited<ReturnType<typeof sdk.read>> | undefined;
            if (state.rebind) {
              const { writes: suspended, composing } = state.rebind;
              saved = await sdk.read();
              if (state.sdk !== sdk) return;
              state.rebind = undefined;
              if (saved.revision !== null && saved.revision === state.sdkRevision) {
                state.writes.unshift(...suspended);
                for (const [path, note] of state.composingChanges) {
                  composing.delete(path);
                  composing.set(path, note);
                }
                state.composingChanges = composing;
              } else {
                state.restoredNotes = 0;
                state.restoredPaths.clear();
                state.view = { ...state.view, draft: EMPTY, sendAttempt: undefined, restoredSend: false };
                initial = true;
              }
              if (state.timer === undefined) saveComposing(state);
              writes = state.writes.slice();
            }
            saved = writes.length ? await sdk.write(writes) : saved ?? await sdk.read();
            if (state.sdk !== sdk) return;
            state.sdkRevision = saved.revision;
            state.writes.splice(0, writes.length);
            if (state.writes.length || state.dirty) continue;
            const updated = await sdk.project(saved.review);
            if (state.sdk !== sdk) return;
            if (state.writes.length || state.dirty) continue;
            const { draft, sendAttempt, restoredSend } = state.view;
            if (initial) {
              state.restoredNotes = updated.notes.filter((note) => !draft.notes.some((local) => local.id === note.id)).length;
              for (const path of Object.keys(updated.composing)) {
                if (!state.composingChanges.has(path)) state.restoredPaths.add(path);
              }
            }
            state.composing = withComposing(Object.entries(updated.composing), state.composingChanges);
            const sameAttempt = updated.sendAttempt?.messageId === sendAttempt?.messageId;
            const attempt = updated.sendAttempt && {
              ...updated.sendAttempt,
              images: !sdk.hasImages && sameAttempt ? sendAttempt!.images : updated.sendAttempt.images,
            };
            publish(state, {
              draft: withNotes({ notes: updated.notes, images: sdk.hasImages ? updated.images : draft.images }, updated.notes),
              hydrated: true, persistError: null, missingImageCount: updated.missingImageCount,
              sendAttempt: attempt, restoredSend: Boolean(attempt) && (!sameAttempt || restoredSend),
            });
          } catch (failure) {
            if (state.writes.length > writes.length) continue;
            if (state.sdk === sdk) publish(state, { hydrated: true, persistError: errorText(failure) || "could not save the draft" });
            return;
          }
        }
      } finally {
        state.writing = undefined;
        if (state.sdk !== sdk && state.sdk) void syncSdk(state, true);
      }
    }));
  }

  function sdkFor(state: ScopeState, storage: PluginStorageLike) {
    if (state.sdkRevision !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
      state.rebind = { writes: state.writes.splice(0), composing: state.composingChanges };
      state.composingChanges = new Map();
    }
    state.sdk = reviewSdkStorage(storage, webPersistence(), state.hostId, state.workspaceId);
    state.view = { ...state.view, imagesInMemory: !state.sdk.hasImages };
    if (state.sdkRevision === undefined) state.sdkRevision = null;
    void syncSdk(state, true);
  }

  function saveComposing(state: ScopeState) {
    clearTimeout(state.timer);
    state.timer = undefined;
    if (!state.sdk || state.rebind || !state.composingChanges.size) return;
    const changes = [...state.composingChanges];
    state.composingChanges.clear();
    state.writes.push({ apply: (current) => ({
      ...current, composing: Object.fromEntries(withComposing(Object.entries(current.composing), changes)),
    }) });
    void syncSdk(state);
  }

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
    const sdk = storages.get(hostId)?.storage;
    if (hostId && !sdk && persistence === undefined) {
      const legacy = webPersistence();
      persistence = legacy;
      void legacy?.collectOrphans().catch((failure) => console.warn("Could not clean up review images", failure));
    }
    const storage = hostId && !sdk ? persistence ?? null : null;
    state = {
      view: { draft: EMPTY, hydrated: !storage && !sdk, persistError: null, restoredSend: false, imagesInMemory: !storage },
      storage, hostId, workspaceId: scope.slice(separator + 1),
      composing: new Map(), touchedPaths: new Set(), restoredPaths: new Set(), cleared: false, restoredNotes: 0, savedImageKeys: [], dirty: false,
      writes: [], composingChanges: new Map(),
    };
    states.set(scope, state);
    if (sdk) sdkFor(state, sdk);
    else if (storage) state.loading = hydrate(scope, state, storage);
    return state;
  }

  async function writeLegacy(scope: string, state: ScopeState, storage: ReviewPersistence) {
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

  function save(scope: string, state: ScopeState, write?: ReviewWrite): Promise<void> {
    if (state.sdk) {
      if (write) state.writes.push(write);
      return syncSdk(state);
    }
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
            await writeLegacy(scope, state, storage);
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

  const setDraft = (scope: string, state: ScopeState, draft: ReviewDraft, write: ReviewWrite) => {
    publish(state, { draft });
    void save(scope, state, write);
  };

  function removeNotes(scope: string, ids: readonly string[], sent?: SendAttempt) {
    const state = stateFor(scope);
    const { draft, sendAttempt } = state.view;
    const removed = new Set(ids);
    const keep = (note: ReviewNote) => !removed.has(note.id) ||
      (sent && note.text !== sent.noteTexts[sent.noteIds.indexOf(note.id)]);
    const notes = draft.notes.filter(keep);
    const clearAttempt = sent && sendAttempt?.messageId === sent.messageId;
    publish(state, { draft: withNotes(draft, notes), ...(clearAttempt ? { sendAttempt: undefined, restoredSend: false } : {}) });
    return save(scope, state, { apply(current) {
      const notes = current.notes.filter(keep);
      const pages = new Set(notes.map(pageImageKey));
      const imageRefs = Object.fromEntries(Object.entries(current.imageRefs).filter(([page]) => pages.has(page)));
      return {
        ...current, notes, imageRefs,
        sendAttempt: sent && current.sendAttempt?.messageId === sent.messageId ? undefined : current.sendAttempt,
      };
    } });
  }

  return {
    bindStorage(hostId: string, storage: PluginStorageLike) {
      const binding = { storage };
      storages.set(hostId, binding);
      const images = webPersistence();
      void images?.collectOrphans({
        hostId,
        read: (scope) => reviewSdkStorage(storage, images, hostId, scope.workspaceId).referencedImageKeys(scope),
      }).catch((failure) => console.warn("Could not clean up review images", failure));
      for (const state of states.values()) if (state.hostId === hostId) sdkFor(state, storage);
      const unsubscribe = storage.subscribe(({ origin, keys }) => {
        if (origin !== "external" || storages.get(hostId) !== binding) return;
        for (const state of states.values()) {
          if (state.hostId === hostId && state.sdk?.keys.some((key) => keys.includes(key))) void syncSdk(state, true);
        }
      });
      return () => {
        unsubscribe();
        if (storages.get(hostId) !== binding) return;
        storages.delete(hostId);
        for (const state of states.values()) {
          if (state.hostId !== hostId) continue;
          clearTimeout(state.timer);
          state.timer = undefined;
          state.sdk = undefined;
        }
      };
    },
    get: (scope: string) => stateFor(scope).view.draft,
    view: (scope: string) => stateFor(scope).view,
    canPersist: (scope: string) => {
      const state = stateFor(scope);
      return Boolean(state.sdk || state.storage);
    },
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
      const value = note?.text.trim() ? { ...note, text: note.text.slice(0, REVIEW_MAX_NOTE_CHARS) } : null;
      if (!value) state.restoredPaths.delete(path);
      state.composing = withComposing(state.composing, [[path, value]]);
      if (state.sdk) {
        state.composingChanges.delete(path);
        state.composingChanges.set(path, value);
        clearTimeout(state.timer);
        if (note === null) saveComposing(state);
        else state.timer = setTimeout(() => saveComposing(state), 300);
      } else if (state.storage && !state.loadFailed) {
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
      setDraft(scope, state, { ...draft, notes: [...draft.notes, note] }, { apply(current) {
        if (current.notes.some((item) => item.id === note.id)) return current;
        return { ...current, notes: [...current.notes, note] };
      } });
      return note;
    },
    editNote(scope: string, id: string, value: string) {
      const state = stateFor(scope);
      const { draft } = state.view;
      const text = clean(value);
      if (!text) return;
      const edit = (notes: readonly ReviewNote[]) => notes.map((note) => note.id === id ? { ...note, text } : note);
      setDraft(scope, state, { ...draft, notes: edit(draft.notes) }, { apply: (current) => ({ ...current, notes: edit(current.notes) }) });
    },
    removeNote(scope: string, id: string) {
      void removeNotes(scope, [id]);
    },
    removeNotes(scope: string, ids: readonly string[]) {
      void removeNotes(scope, ids);
    },
    finishSend(scope: string, ids: readonly string[], attempt = stateFor(scope).view.sendAttempt) {
      if (!attempt) return Promise.resolve();
      return removeNotes(scope, ids, attempt);
    },
    setSendAttempt(scope: string, sendAttempt?: SendAttempt) {
      const state = stateFor(scope);
      const previousId = state.view.sendAttempt?.messageId;
      publish(state, { sendAttempt, restoredSend: false });
      if (!state.sdk) return save(scope, state);
      const images: Record<string, PageImage> = {};
      let attempt: PersistedReviewScope["sendAttempt"];
      if (sendAttempt) {
        const { images: frozen, ...fields } = sendAttempt;
        const imageKeys = state.sdk.hasImages ? frozen.map((image) => {
          const key = `\0${randomHex(12)}`;
          images[key] = image;
          return key;
        }) : [];
        attempt = { ...fields, imageKeys };
      }
      return save(scope, state, { images, apply: (current) => current.sendAttempt?.messageId === previousId
        ? { ...current, sendAttempt: attempt } : current });
    },
    async persistSendAttempt(scope: string, attempt: SendAttempt) {
      const state = stateFor(scope);
      if (state.view.sendAttempt?.messageId !== attempt.messageId) await this.setSendAttempt(scope, attempt);
      else if (state.sdk) await syncSdk(state);
      if (state.sdk && state.view.persistError) throw new Error(state.view.persistError);
      if (state.view.sendAttempt?.messageId !== attempt.messageId) throw new Error("A review send is already pending in another window");
    },
    attachImage(scope: string, key: string, image: PageImage): boolean {
      const state = stateFor(scope);
      const { draft } = state.view;
      if (!withinBounds(image) || !draft.notes.some((note) => reviewUnit(note) === "page" && pageImageKey(note) === key)) return false;
      if (!(key in draft.images) && Object.keys(draft.images).length >= REVIEW_MAX_IMAGES) return false;
      const id = state.sdk?.hasImages ? `image-${randomHex(12)}` : undefined;
      setDraft(scope, state, { ...draft, images: { ...draft.images, [key]: image } }, {
        images: id ? { [id]: image } : undefined,
        apply(current) {
          if (!id || !current.notes.some((note) => pageImageKey(note) === key)) return current;
          return { ...current, imageRefs: { ...current.imageRefs, [key]: id } };
        },
      });
      return true;
    },
    detachImage(scope: string, key: string) {
      const state = stateFor(scope);
      const { draft } = state.view;
      if (!(key in draft.images)) return;
      const { [key]: _removed, ...images } = draft.images;
      setDraft(scope, state, { ...draft, images }, { apply(current) {
        const { [key]: _removed, ...imageRefs } = current.imageRefs;
        return { ...current, imageRefs };
      } });
    },
    clear(scope: string) {
      const state = stateFor(scope);
      state.cleared = true;
      state.composing.clear();
      state.composingChanges.clear();
      state.rebind?.composing.clear();
      clearTimeout(state.timer);
      state.timer = undefined;
      state.restoredPaths.clear();
      publish(state, { draft: EMPTY, sendAttempt: undefined, restoredSend: false, missingImageCount: undefined });
      void save(scope, state, { apply: () => ({ notes: [], composing: {}, imageRefs: {} }) });
    },
  };
}

export type ReviewDrafts = ReturnType<typeof createReviewDrafts>;

const STORE_KEY = Symbol.for("paseo-doc-viewer/review-drafts/v3");

// A reconnect can evaluate the bundle again in the same app.
export function sharedReviewDrafts(global: object): ReviewDrafts {
  const holder = global as { [STORE_KEY]?: ReviewDrafts };
  return (holder[STORE_KEY] ??= createReviewDrafts());
}

export const reviewDrafts = sharedReviewDrafts(globalThis);

export function useReviewDraft(scope: string): DraftView {
  return useSyncExternalStore(reviewDrafts.subscribe, () => reviewDrafts.view(scope), () => reviewDrafts.view(scope));
}
