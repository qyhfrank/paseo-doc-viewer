import type { ComposingNote, PageImage, ReviewNote, SendAttempt } from "./review-draft";

export interface PersistedReviewScope {
  readonly version: 1;
  readonly hostId: string;
  readonly workspaceId: string;
  readonly notes: readonly ReviewNote[];
  readonly imageKeys: readonly string[];
  readonly composing: Readonly<Record<string, ComposingNote>>;
  readonly sendAttempt?: Omit<SendAttempt, "images"> & { readonly imageKeys: readonly string[] };
  readonly updatedAt: string;
}

interface ImageChanges {
  readonly put: Readonly<Record<string, PageImage>>;
  readonly remove: readonly string[];
}

type SdkImageReferences = {
  hostId: string;
  read(scope: PersistedReviewScope): Promise<readonly string[] | null>;
};

export function hasReviewContent({ notes, composing, sendAttempt }: Pick<PersistedReviewScope, "notes" | "composing" | "sendAttempt">) {
  return notes.length > 0 || Object.keys(composing).length > 0 || Boolean(sendAttempt);
}

export interface ReviewPersistence {
  load(scope: string): Promise<{ scope: PersistedReviewScope; images: Record<string, PageImage>; missingImageCount?: number } | null>;
  saveScope(scope: string, value: PersistedReviewScope): Promise<void>;
  // Commit the scope and its image changes together so a reload or orphan sweep sees both.
  saveScopeAndImages?(scope: string, value: PersistedReviewScope, images: ImageChanges): Promise<void>;
  putImage(scope: string, key: string, image: PageImage): Promise<void>;
  deleteImages(scope: string, keys: readonly string[]): Promise<void>;
  collectOrphans(sdk?: SdkImageReferences): Promise<number>;
  deleteScope(scope: string): Promise<void>;
}

interface ReviewImageStorage {
  withImageLock<T>(work: () => Promise<T>): Promise<T>;
  loadImages(scope: string, keys: readonly string[]): Promise<Record<string, PageImage>>;
  updateImages(scope: string, owner: Pick<PersistedReviewScope, "hostId" | "workspaceId" | "updatedAt">, changes: ImageChanges): Promise<void>;
  discardMigratedText(scope: string, updatedAt: string): Promise<void>;
}

// The client has no DOM lib. Use only the IndexedDB operations needed by this adapter.
type Key = string | string[];
interface Request<T> {
  readonly result: T;
  readonly error: Error | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}
interface Store {
  get(key: Key): Request<unknown>;
  getAll(): Request<PersistedReviewScope[]>;
  getAllKeys(): Request<[string, string][]>;
  put(value: unknown, key: Key): void;
  delete(key: Key): void;
  createIndex(name: string, path: string): void;
  index(name: string): { getAllKeys(key: string): Request<[string, string][]> };
}
interface Transaction {
  readonly error: Error | null;
  oncomplete: (() => void) | null;
  onabort: (() => void) | null;
  objectStore(name: string): Store;
  abort(): void;
}
interface Database {
  createObjectStore(name: string): Store;
  transaction(names: string[], mode: "readonly" | "readwrite"): Transaction;
  onversionchange: (() => void) | null;
  close(): void;
}
interface OpenRequest extends Request<Database> {
  onupgradeneeded: (() => void) | null;
}
type IndexedDbGlobal = { indexedDB?: { open(name: string, version: number): OpenRequest } };

interface ImageRecord {
  readonly scope: string;
  readonly imageKey: string;
  readonly image: PageImage;
  readonly savedAt: string;
}

const SCOPES = "scopes";
const IMAGES = "images";
const BY_SCOPE = "byScope";
const IMAGE_LOCK = "paseo-doc-viewer-review-images";
const localLock = Symbol.for(IMAGE_LOCK);

function withImageLock<T>(work: () => Promise<T>): Promise<T> {
  const { navigator } = globalThis as unknown as { navigator?: { locks?: { request(name: string, work: () => Promise<T>): Promise<T> } } };
  if (navigator?.locks) return navigator.locks.request(IMAGE_LOCK, work);
  const shared = globalThis as { [localLock]?: Promise<void> };
  const running = (shared[localLock] ?? Promise.resolve()).then(work);
  shared[localLock] = running.then(() => {}, () => {});
  return running;
}

function result<T>(request: Request<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function openReviewPersistence(): (ReviewPersistence & ReviewImageStorage) | null {
  const factory = (globalThis as unknown as IndexedDbGlobal).indexedDB;
  if (!factory) return null;

  let connection: Promise<Database> | undefined;
  const open = () => (connection ??= Promise.resolve().then(async () => {
    const request = factory.open("paseo-doc-viewer-review", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(SCOPES);
      request.result.createObjectStore(IMAGES).createIndex(BY_SCOPE, "scope");
    };
    const db = await result(request);
    db.onversionchange = () => { db.close(); connection = undefined; };
    return db;
  }).catch((error) => {
    connection = undefined;
    throw error;
  }));

  async function transact<T>(names: string[], mode: "readonly" | "readwrite", work: (tx: Transaction) => T | Promise<T>): Promise<T> {
    const tx = (await open()).transaction(names, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Review storage transaction aborted"));
    });
    const operation = Promise.resolve().then(() => {
      try { return work(tx); }
      catch (failure) { tx.abort(); throw failure; }
    });
    const [value] = await Promise.all([operation, done]);
    return value;
  }

  const putImage = (store: Store, scope: string, imageKey: string, image: PageImage, savedAt: string) => {
    const record: ImageRecord = { scope, imageKey, image, savedAt };
    store.put(record, [scope, imageKey]);
  };

  async function loadImages(store: Store, scope: string, keys: readonly string[]) {
    const records = await Promise.all(keys.map((key) =>
      result(store.get([scope, key])) as Promise<ImageRecord | undefined>));
    return Object.fromEntries(records.flatMap((record) => record ? [[record.imageKey, record.image] as const] : []));
  }

  return {
    withImageLock,
    load(scope) {
      return transact([SCOPES, IMAGES], "readonly", async (tx) => {
        const value = await result(tx.objectStore(SCOPES).get(scope)) as PersistedReviewScope | undefined;
        if (!value) return null;
        const images = await loadImages(tx.objectStore(IMAGES), scope, value.imageKeys);
        const imageKeys = value.imageKeys.filter((key) => Object.hasOwn(images, key));
        const missingImageCount = value.imageKeys.length - imageKeys.length;
        if (missingImageCount === 0) return { scope: value, images };
        const { sendAttempt } = value;
        return {
          scope: {
            ...value, imageKeys,
            sendAttempt: sendAttempt && { ...sendAttempt, imageKeys: sendAttempt.imageKeys.filter((key) => Object.hasOwn(images, key)) },
          },
          images, missingImageCount,
        };
      });
    },
    loadImages(scope, keys) {
      return transact([IMAGES], "readonly", (tx) => loadImages(tx.objectStore(IMAGES), scope, keys));
    },
    updateImages(scope, owner, changes) {
      return transact([SCOPES, IMAGES], "readwrite", async (tx) => {
        const scopes = tx.objectStore(SCOPES);
        const images = tx.objectStore(IMAGES);
        const previous = await result(scopes.get(scope)) as PersistedReviewScope | undefined;
        const keys = new Set(previous?.imageKeys);
        for (const [key, image] of Object.entries(changes.put)) {
          putImage(images, scope, key, image, owner.updatedAt);
          keys.add(key);
        }
        for (const key of changes.remove) {
          images.delete([scope, key]);
          keys.delete(key);
        }
        if (keys.size > 0 || (previous && hasReviewContent(previous))) {
          scopes.put({ version: 1, notes: [], composing: {}, ...previous, ...owner, imageKeys: [...keys] }, scope);
        } else scopes.delete(scope);
      });
    },
    discardMigratedText(scope, updatedAt) {
      return transact([SCOPES], "readwrite", async (tx) => {
        const store = tx.objectStore(SCOPES);
        const record = await result(store.get(scope)) as PersistedReviewScope | undefined;
        if (record?.updatedAt !== updatedAt) return;
        if (record.imageKeys.length) store.put({ ...record, notes: [], composing: {}, sendAttempt: undefined }, scope);
        else store.delete(scope);
      });
    },
    saveScope(scope, value) {
      return transact([SCOPES], "readwrite", (tx) => tx.objectStore(SCOPES).put(value, scope));
    },
    saveScopeAndImages(scope, value, changes) {
      return transact([SCOPES, IMAGES], "readwrite", (tx) => {
        const images = tx.objectStore(IMAGES);
        for (const [key, image] of Object.entries(changes.put)) putImage(images, scope, key, image, value.updatedAt);
        for (const key of changes.remove) images.delete([scope, key]);
        tx.objectStore(SCOPES).put(value, scope);
      });
    },
    putImage(scope, key, image) {
      return transact([IMAGES], "readwrite", (tx) => putImage(tx.objectStore(IMAGES), scope, key, image, new Date().toISOString()));
    },
    deleteImages(scope, keys) {
      return transact([IMAGES], "readwrite", (tx) => {
        const images = tx.objectStore(IMAGES);
        for (const key of keys) images.delete([scope, key]);
      });
    },
    collectOrphans(sdk) {
      return withImageLock(async () => {
        const refs = new Map<string, { keys: readonly string[]; updatedAt: string }>();
        if (sdk) {
          const scopes = await transact([SCOPES], "readonly", (tx) => result(tx.objectStore(SCOPES).getAll()));
          for (const scope of scopes) {
            if (scope.hostId !== sdk.hostId || !scope.imageKeys.length) continue;
            const keys = await sdk.read(scope);
            if (keys) refs.set(`${scope.hostId}\0${scope.workspaceId}`, { keys, updatedAt: scope.updatedAt });
          }
        }
        return transact([SCOPES, IMAGES], "readwrite", async (tx) => {
          const images = tx.objectStore(IMAGES);
          const store = tx.objectStore(SCOPES);
          const [scopes, keys] = await Promise.all([result(store.getAll()), result(images.getAllKeys())]);
          const kept = new Map(scopes.map((value) => {
            const scope = `${value.hostId}\0${value.workspaceId}`;
            const live = refs.get(scope);
            if (!live || live.updatedAt !== value.updatedAt) return [scope, new Set(value.imageKeys)] as const;
            const keep = new Set(live.keys);
            const imageKeys = value.imageKeys.filter((key) => keep.has(key));
            if (imageKeys.length !== value.imageKeys.length) {
              if (imageKeys.length || hasReviewContent(value)) store.put({ ...value, imageKeys }, scope);
              else store.delete(scope);
            }
            return [scope, keep] as const;
          }));
          const orphans = keys.filter(([scope, key]) => !kept.get(scope)?.has(key));
          for (const key of orphans) images.delete(key);
          return orphans.length;
        });
      });
    },
    deleteScope(scope) {
      return transact([SCOPES, IMAGES], "readwrite", async (tx) => {
        const images = tx.objectStore(IMAGES);
        const keys = await result(images.index(BY_SCOPE).getAllKeys(scope));
        for (const key of keys) images.delete(key);
        tx.objectStore(SCOPES).delete(scope);
      });
    },
  };
}
