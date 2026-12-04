import type { PageRange } from "./page-layout";
import { retryPage } from "./paging";

// What the continuous reader wants at one moment: the pages on screen (most wanted first) at the
// width to draw them, pages to fetch ahead, and the range of pages whose images are worth keeping.
export interface PageWant {
  width: number;
  visible: readonly number[];
  prefetch: readonly number[];
  keep: PageRange;
}

export interface PageState<T> {
  // The newest image of the page. It stays while a replacement loads: a sharper one, or one of the
  // file as it is after a reload.
  image: { width: number; value: T } | null;
  // The image `image` replaced, kept until the reader has drawn the new one over it.
  previous: T | null;
  error: unknown;
}

export interface PageLoader<T> {
  want(next: PageWant): void;
  get(index: number): PageState<T>;
  // The reader has drawn the page's newest image.
  shown(index: number): void;
  retry(index: number): void;
  // The file changed: every page is fetched again, and keeps its image until the new one arrives.
  reload(): void;
  busy(): boolean;
  dispose(): void;
}

const MAX_VISIBLE_REQUESTS = 3;
const RETRY_STEP_MS = 400;

// Decides which page requests go out. Visible pages go first, a few at a time, so a page scrolled
// past before its turn is never asked for. One page is prefetched at a time, and only once every
// visible page has arrived. A page that left the kept range has its image released and its late
// answer dropped, as is an answer asked for before a reload.
export function createPageLoader<T>({
  fetch,
  release,
  onChange,
  retry = retryPage,
  schedule = (run: () => void, ms: number) => setTimeout(run, ms),
  cancel = (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: {
  fetch(index: number, width: number, prefetch: boolean): Promise<T>;
  release(value: T): void;
  onChange(): void;
  retry?(failures: number, error: unknown): boolean;
  schedule?(run: () => void, ms: number): unknown;
  cancel?(timer: unknown): void;
}): PageLoader<T> {
  const images = new Map<number, { width: number; value: T; stale?: true }>();
  const retired = new Map<number, T>();
  const failures = new Map<number, { count: number; error: unknown; final: boolean; timer?: unknown }>();
  const inflight = new Map<string, { prefetch: boolean }>();
  // Prefetches that failed for the current want; they are not asked for again until it changes.
  const skipped = new Set<number>();
  let wanted: PageWant | null = null;
  let reloads = 0;
  let disposed = false;

  const id = (index: number, width: number, prefetch: boolean) => `${reloads}:${index}:${width}:${prefetch}`;
  const kept = (index: number) => wanted !== null && index >= wanted.keep.first && index <= wanted.keep.last;
  const fresh = (index: number, width: number) => {
    const image = images.get(index);
    return image !== undefined && image.width === width && !image.stale;
  };
  const current = (index: number) => wanted !== null && fresh(index, wanted.width);

  const clearFailure = (index: number) => {
    cancel(failures.get(index)?.timer);
    failures.delete(index);
  };

  const retire = (index: number) => {
    const old = retired.get(index);
    if (old === undefined) return false;
    retired.delete(index);
    release(old);
    return true;
  };

  const forget = (index: number) => {
    const image = images.get(index);
    if (image) release(image.value);
    images.delete(index);
    retire(index);
    clearFailure(index);
  };

  const install = (index: number, width: number, value: T) => {
    const existing = images.get(index);
    // An image at another width is better than a blank page, but never replaces one already there.
    if (!kept(index) || (existing && (fresh(index, width) || width !== wanted?.width))) return release(value);
    if (existing) {
      retire(index);
      retired.set(index, existing.value);
    }
    images.set(index, { width, value });
    clearFailure(index);
  };

  const failed = (index: number, width: number, error: unknown) => {
    if (!kept(index) || width !== wanted?.width || current(index)) return;
    const count = (failures.get(index)?.count ?? 0) + 1;
    if (!retry(count, error)) return void failures.set(index, { count, error, final: true });
    const timer = schedule(() => {
      const failure = failures.get(index);
      if (failure) failure.timer = undefined;
      pump();
    }, RETRY_STEP_MS * count);
    failures.set(index, { count, error, final: false, timer });
  };

  const start = (index: number, width: number, prefetch: boolean) => {
    const request = id(index, width, prefetch);
    const asked = reloads;
    inflight.set(request, { prefetch });
    fetch(index, width, prefetch)
      .then(
        (value) => {
          inflight.delete(request);
          if (disposed || asked !== reloads) release(value);
          else install(index, width, value);
        },
        (error: unknown) => {
          inflight.delete(request);
          if (disposed || asked !== reloads) return;
          if (prefetch) skipped.add(index);
          else failed(index, width, error);
        },
      )
      .then(() => {
        if (disposed) return;
        pump();
        onChange();
      });
  };

  function pump(): boolean {
    if (!wanted || disposed) return false;
    const { width } = wanted;
    let visibleRequests = 0;
    for (const request of inflight.values()) if (!request.prefetch) visibleRequests++;
    let started = false;
    let settled = true;
    for (const index of wanted.visible) {
      const failure = failures.get(index);
      if (current(index) || failure?.final) continue;
      settled = false;
      if (failure?.timer !== undefined || inflight.has(id(index, width, false))) continue;
      if (visibleRequests >= MAX_VISIBLE_REQUESTS) break;
      start(index, width, false);
      visibleRequests++;
      started = true;
    }
    if (!settled || inflight.size > 0) return started;
    const next = wanted.prefetch.find((index) => !current(index) && !skipped.has(index));
    if (next === undefined) return false;
    start(next, width, true);
    return true;
  }

  return {
    want(next) {
      if (disposed) return;
      wanted = next;
      skipped.clear();
      let changed = false;
      for (const index of new Set([...images.keys(), ...failures.keys()])) {
        if (kept(index)) continue;
        forget(index);
        changed = true;
      }
      if (pump() || changed) onChange();
    },
    get: (index) => ({ image: images.get(index) ?? null, previous: retired.get(index) ?? null, error: failures.get(index)?.final ? failures.get(index)!.error : null }),
    shown(index) {
      if (retire(index)) onChange();
    },
    retry(index) {
      clearFailure(index);
      pump();
      onChange();
    },
    reload() {
      if (disposed) return;
      reloads++;
      for (const image of images.values()) image.stale = true;
      for (const index of [...failures.keys()]) clearFailure(index);
      skipped.clear();
      pump();
      onChange();
    },
    busy() {
      for (const request of inflight.values()) if (!request.prefetch) return true;
      for (const failure of failures.values()) if (!failure.final) return true;
      return false;
    },
    dispose() {
      disposed = true;
      for (const index of new Set([...images.keys(), ...failures.keys()])) forget(index);
    },
  };
}
