import type { PageImage } from "./review-draft";

interface ImageScope {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly imageKeys: readonly string[];
  readonly updatedAt: string;
}

type ImageOwner = Pick<ImageScope, "hostId" | "workspaceId">;

interface ImageChanges {
  readonly put: Readonly<Record<string, PageImage>>;
  readonly remove: readonly string[];
}

type SdkImageReferences = {
  hostId: string;
  read(scope: ImageOwner): Promise<readonly string[]>;
};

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
  getAll(): Request<ImageScope[]>;
  getAllKeys(): Request<[string, string][]>;
  put(value: unknown, key: Key): void;
  delete(key: Key): void;
  createIndex(name: string, path: string): void;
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

export function openReviewImageStorage() {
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

  return {
    withImageLock,
    loadImages(scope: string, keys: readonly string[]) {
      return transact([IMAGES], "readonly", async (tx) => {
        const images = tx.objectStore(IMAGES);
        const records = await Promise.all(keys.map((key) =>
          result(images.get([scope, key])) as Promise<ImageRecord | undefined>));
        return Object.fromEntries(records.flatMap((record) => record ? [[record.imageKey, record.image] as const] : []));
      });
    },
    updateImages(scope: string, owner: ImageOwner, changes: ImageChanges) {
      return transact([SCOPES, IMAGES], "readwrite", async (tx) => {
        const scopes = tx.objectStore(SCOPES);
        const images = tx.objectStore(IMAGES);
        const previous = await result(scopes.get(scope)) as ImageScope | undefined;
        const keys = new Set(previous?.imageKeys);
        const updatedAt = new Date().toISOString();
        for (const [imageKey, image] of Object.entries(changes.put)) {
          const record: ImageRecord = { scope, imageKey, image, savedAt: updatedAt };
          images.put(record, [scope, imageKey]);
          keys.add(imageKey);
        }
        for (const key of changes.remove) {
          images.delete([scope, key]);
          keys.delete(key);
        }
        if (keys.size) scopes.put({ ...owner, updatedAt, imageKeys: [...keys] }, scope);
        else scopes.delete(scope);
      });
    },
    collectOrphans(sdk: SdkImageReferences) {
      return withImageLock(async () => {
        const refs = new Map<string, { keys: readonly string[]; updatedAt: string }>();
        const scopes = await transact([SCOPES], "readonly", (tx) => result(tx.objectStore(SCOPES).getAll()));
        for (const scope of scopes) {
          if (scope.hostId !== sdk.hostId || !scope.imageKeys.length) continue;
          const keys = await sdk.read(scope);
          refs.set(`${scope.hostId}\0${scope.workspaceId}`, { keys, updatedAt: scope.updatedAt });
        }
        return transact([SCOPES, IMAGES], "readwrite", async (tx) => {
          const images = tx.objectStore(IMAGES);
          const store = tx.objectStore(SCOPES);
          const [scopes, keys] = await Promise.all([result(store.getAll()), result(images.getAllKeys())]);
          const kept = new Map(scopes.map(({ hostId, workspaceId, updatedAt, imageKeys }) => {
            const scope = `${hostId}\0${workspaceId}`;
            const live = refs.get(scope);
            if (!live || live.updatedAt !== updatedAt) return [scope, new Set(imageKeys)] as const;
            const keep = new Set(live.keys);
            const remaining = imageKeys.filter((key) => keep.has(key));
            if (remaining.length !== imageKeys.length) {
              if (remaining.length) store.put({ hostId, workspaceId, updatedAt, imageKeys: remaining }, scope);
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
  };
}
