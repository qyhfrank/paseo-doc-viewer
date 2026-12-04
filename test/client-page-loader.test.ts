import { describe, expect, it } from "vitest";
import { createPageLoader, type PageWant } from "../client/page-loader.ts";

interface Request {
  index: number;
  width: number;
  prefetch: boolean;
  resolve(value: string): void;
  reject(error: unknown): void;
}

function harness(retry?: (failures: number, error: unknown) => boolean) {
  const requests: Request[] = [];
  const released: string[] = [];
  const timers: (() => void)[] = [];
  let changes = 0;
  const loader = createPageLoader<string>({
    fetch: (index, width, prefetch) => new Promise((resolve, reject) => requests.push({ index, width, prefetch, resolve, reject })),
    release: (value) => released.push(value),
    onChange: () => changes++,
    retry,
    schedule: (run) => timers.push(run),
    cancel: () => {},
  });
  const sent = () => requests.map(({ index, width, prefetch }) => `${index}@${width}${prefetch ? "p" : ""}`);
  // Answers the first unanswered request for the page, then lets the loader react.
  const answer = async (index: number, outcome: { value: string } | { error: unknown }) => {
    const at = requests.findIndex((request) => request.index === index);
    const [request] = requests.splice(at, 1);
    if ("value" in outcome) request.resolve(outcome.value);
    else request.reject(outcome.error);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { loader, requests, released, timers, sent, answer, changes: () => changes };
}

const want = (overrides: Partial<PageWant> = {}): PageWant => ({ width: 1024, visible: [4, 5], prefetch: [6, 3, 7], keep: { first: 0, last: 9 }, ...overrides });

describe("page loader", () => {
  it("asks for visible pages first and prefetches only once they have all arrived", async () => {
    const { loader, sent, answer } = harness();
    loader.want(want());
    expect(sent()).toEqual(["4@1024", "5@1024"]);
    await answer(4, { value: "four" });
    expect(sent()).toEqual(["5@1024"]);
    expect(loader.busy()).toBe(true);
    await answer(5, { value: "five" });
    expect(loader.busy()).toBe(false);
    // One page ahead at a time.
    expect(sent()).toEqual(["6@1024p"]);
    await answer(6, { value: "six" });
    expect(sent()).toEqual(["3@1024p"]);
    expect(loader.get(4).image).toEqual({ width: 1024, value: "four" });
    expect(loader.get(6).image).toEqual({ width: 1024, value: "six" });
  });

  it("sends a few visible requests at a time, so pages scrolled past are never asked for", async () => {
    const { loader, sent, answer } = harness();
    loader.want(want({ visible: [10, 11, 12, 13, 14], prefetch: [], keep: { first: 6, last: 18 } }));
    expect(sent()).toEqual(["10@1024", "11@1024", "12@1024"]);
    // The reader moves on before 13 and 14 had their turn.
    loader.want(want({ visible: [40, 41], prefetch: [], keep: { first: 36, last: 45 } }));
    expect(sent()).toEqual(["10@1024", "11@1024", "12@1024"]);
    await answer(10, { value: "ten" });
    expect(sent()).toEqual(["11@1024", "12@1024", "40@1024"]);
    await answer(11, { value: "eleven" });
    await answer(12, { value: "twelve" });
    expect(sent()).toEqual(["40@1024", "41@1024"]);
  });

  it("drops answers for pages scrolled away and releases what it stops keeping", async () => {
    const { loader, released, answer } = harness();
    loader.want(want());
    await answer(4, { value: "four" });
    loader.want(want({ visible: [20], prefetch: [], keep: { first: 16, last: 24 } }));
    expect(released).toEqual(["four"]);
    expect(loader.get(4).image).toBeNull();
    await answer(5, { value: "five" });
    expect(released).toEqual(["four", "five"]);
    expect(loader.get(5).image).toBeNull();
  });

  it("keeps the old image under a sharper one until the reader has drawn it", async () => {
    const { loader, released, sent, answer } = harness();
    loader.want(want({ visible: [4], prefetch: [] }));
    await answer(4, { value: "soft" });
    loader.want(want({ width: 2048, visible: [4], prefetch: [] }));
    expect(sent()).toEqual(["4@2048"]);
    expect(loader.get(4).image).toEqual({ width: 1024, value: "soft" });
    await answer(4, { value: "sharp" });
    expect(loader.get(4)).toMatchObject({ image: { width: 2048, value: "sharp" }, previous: "soft" });
    expect(released).toEqual([]);
    loader.shown(4);
    expect(loader.get(4).previous).toBeNull();
    expect(released).toEqual(["soft"]);
  });

  it("drops an answer at a width no longer wanted when the page already has an image", async () => {
    const { loader, released, answer } = harness();
    loader.want(want({ visible: [4, 5], prefetch: [] }));
    await answer(4, { value: "four" });
    loader.want(want({ width: 2048, visible: [4, 5], prefetch: [] }));
    // Page 5 had no image: the stale width is better than a blank page.
    await answer(5, { value: "five-soft" });
    expect(loader.get(5).image).toEqual({ width: 1024, value: "five-soft" });
    loader.want(want({ visible: [4, 5], prefetch: [] }));
    await answer(4, { value: "four-sharp-late" });
    expect(loader.get(4).image).toEqual({ width: 1024, value: "four" });
    expect(released).toEqual(["four-sharp-late"]);
  });

  it("asks again for a visible page whose prefetch has not answered", async () => {
    const { loader, sent, answer } = harness();
    loader.want(want({ visible: [4], prefetch: [5] }));
    await answer(4, { value: "four" });
    expect(sent()).toEqual(["5@1024p"]);
    loader.want(want({ visible: [5], prefetch: [6] }));
    expect(sent()).toEqual(["5@1024p", "5@1024"]);
  });

  it("retries a visible page after a transient failure and reports a lasting one", async () => {
    const { loader, sent, timers, answer } = harness((failures) => failures < 2);
    loader.want(want({ visible: [4], prefetch: [5] }));
    await answer(4, { error: new Error("timeout") });
    expect(sent()).toEqual([]);
    expect(loader.busy()).toBe(true);
    expect(loader.get(4).error).toBeNull();
    timers.shift()!();
    expect(sent()).toEqual(["4@1024"]);
    await answer(4, { error: new Error("damaged") });
    expect(loader.get(4).error).toEqual(new Error("damaged"));
    expect(loader.busy()).toBe(false);
    // A page that failed for good does not hold up the pages after it.
    expect(sent()).toEqual(["5@1024p"]);
    loader.retry(4);
    expect(loader.get(4).error).toBeNull();
    expect(sent()).toEqual(["5@1024p", "4@1024"]);
  });

  it("does not ask again for a prefetch that failed until what is wanted changes", async () => {
    const { loader, sent, answer } = harness();
    loader.want(want({ visible: [4], prefetch: [5, 3] }));
    await answer(4, { value: "four" });
    await answer(5, { error: new Error("busy") });
    expect(sent()).toEqual(["3@1024p"]);
    await answer(3, { value: "three" });
    expect(sent()).toEqual([]);
    loader.want(want({ visible: [4], prefetch: [5, 3] }));
    expect(sent()).toEqual(["5@1024p"]);
  });

  it("keeps each image on a reload until the page's new one arrives, and drops answers asked for before it", async () => {
    const { loader, released, sent, answer } = harness();
    loader.want(want({ visible: [4, 5], prefetch: [] }));
    await answer(4, { value: "four" });
    loader.reload();
    expect(sent()).toEqual(["5@1024", "4@1024", "5@1024"]);
    expect(loader.get(4).image).toMatchObject({ value: "four" });
    await answer(5, { value: "five-before" });
    expect(loader.get(5).image).toBeNull();
    expect(released).toEqual(["five-before"]);
    await answer(4, { value: "four-after" });
    expect(loader.get(4)).toMatchObject({ image: { width: 1024, value: "four-after" }, previous: "four" });
    loader.shown(4);
    expect(released).toEqual(["five-before", "four"]);
    await answer(5, { value: "five-after" });
    expect(loader.get(5).image).toMatchObject({ value: "five-after" });
    expect(sent()).toEqual([]);
  });

  it("asks again on a reload for a page that had failed for good", async () => {
    const { loader, sent, answer } = harness(() => false);
    loader.want(want({ visible: [4], prefetch: [] }));
    await answer(4, { error: new Error("gone") });
    expect(loader.get(4).error).toBeInstanceOf(Error);
    loader.reload();
    expect(loader.get(4).error).toBeNull();
    expect(sent()).toEqual(["4@1024"]);
  });

  it("releases everything on dispose and ignores late answers", async () => {
    const { loader, released, sent, answer } = harness();
    loader.want(want());
    await answer(4, { value: "four" });
    loader.dispose();
    expect(released).toEqual(["four"]);
    await answer(5, { value: "five" });
    expect(released).toEqual(["four", "five"]);
    expect(sent()).toEqual([]);
  });
});
