import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { markOpened, markReviewed, openedRevisions, readViewerState, stateDirectory, ViewerStateStore } from "../server/viewer-state";
import { revisionOf } from "../server/revision";
import { zoomFor } from "../shared/viewer-state";
import { workspace } from "./helpers";

const position = { type: "page" as const, index: 4, zoom: 2, text: true };
const posix = process.platform !== "win32";
describe("zoom per layout class", () => {
  it("keeps a wide zoom off the phone while page and text mode stay shared", async () => {
    const store = new ViewerStateStore(workspace());
    await store.write("doc", { type: "page", index: 3, zoom: 1.5, text: false, zooms: { wide: 1.5 } });
    const desktop = (await store.read("doc"))!.position!;
    expect(desktop).toMatchObject({ index: 3 });
    expect(zoomFor(desktop as never, "compact")).toBe(1);
    expect(zoomFor(desktop as never, "wide")).toBe(1.5);
    await store.write("doc", { type: "page", index: 5, zoom: 2, text: true, zooms: { compact: 2 } });
    const merged = (await store.read("doc"))!.position!;
    expect(merged).toEqual({ type: "page", index: 5, zoom: 2, text: true, zooms: { wide: 1.5, compact: 2 } });
  });

  it("treats a zoom saved before layouts were tracked as a wide zoom", async () => {
    const legacy = { type: "page" as const, index: 0, zoom: 2, text: false };
    expect(zoomFor(legacy, "wide")).toBe(2);
    expect(zoomFor(legacy, "compact")).toBe(1);
    const store = new ViewerStateStore(workspace());
    await store.write("doc", legacy);
    await store.write("doc", { ...legacy, zoom: 1, zooms: { compact: 1 } });
    expect((await store.read("doc"))!.position).toMatchObject({ zooms: { wide: 2, compact: 1 } });
  });
});

describe("durable viewer positions", () => {
  it("survives reopening the store, serializes concurrent writes, and resets one file only", async () => {
    const directory = workspace();
    const store = new ViewerStateStore(directory);
    await Promise.all([store.write("one", position), store.write("two", { ...position, index: 9 })]);
    const reopened = new ViewerStateStore(directory);
    expect(await reopened.read("one")).toMatchObject({ position });
    await reopened.write("one", null);
    expect(await reopened.read("one")).toEqual({ positionUpdatedAt: expect.any(Number), touched: expect.any(Number) });
    expect(await reopened.read("two")).toMatchObject({ position: { index: 9 } });
    expect(JSON.parse(readFileSync(join(directory, "positions.json"), "utf8")).entries.two).toEqual({ position: { ...position, index: 9 }, positionUpdatedAt: expect.any(Number), touched: expect.any(Number) });
    if (posix) expect(statSync(join(directory, "positions.json")).mode & 0o777).toBe(0o600);
  });
  it("keeps a reset timestamp and accepts an old client writing without a timestamp", async () => {
    const directory = workspace();
    const store = new ViewerStateStore(directory);
    expect(await store.write("doc", position, 90)).toEqual({ saved: true });
    expect(await store.write("doc", null, 100)).toEqual({ saved: true });
    const reopened = new ViewerStateStore(directory);
    expect(await reopened.write("doc", position, 95)).toEqual({ saved: false });
    expect(await reopened.read("doc")).toEqual({ positionUpdatedAt: 100, touched: expect.any(Number) });
    expect(await reopened.write("doc", position)).toEqual({ saved: true });
    expect(await reopened.read("doc")).toMatchObject({ position, positionUpdatedAt: expect.any(Number) });
    expect((await reopened.read("doc"))!.positionUpdatedAt).toBeGreaterThan(100);
  });
  it("recovers from corrupt state, rejects invalid positions, and caps retention", async () => {
    const directory = workspace({ "positions.json": "broken" });
    const store = new ViewerStateStore(directory);
    expect(await store.read("one")).toBeNull();
    await expect(store.write("one", { ...position, zoom: 50 })).rejects.toThrow();
    const entries = Object.fromEntries(Array.from({ length: 505 }, (_, index) => [`key${index}`, { position, touched: index }]));
    writeFileSync(join(directory, "positions.json"), JSON.stringify({ version: 1, entries }));
    await store.write("newest", position);
    const saved = JSON.parse(readFileSync(join(directory, "positions.json"), "utf8"));
    expect(Object.keys(saved.entries)).toHaveLength(500);
    expect(saved.entries.key0).toBeUndefined();
    expect(saved.entries.newest.position).toEqual(position);
  });
  it("keeps state below the read budget instead of writing unreadable history", async () => {
    const directory = workspace();
    const entries = Object.fromEntries(Array.from({ length: 499 }, (_, index) => [`key${index}`.padEnd(2_100, "x"), { position, touched: index }]));
    while (Buffer.byteLength(JSON.stringify({ version: 1, entries })) > 1024 * 1024 - 100) delete entries[Object.keys(entries)[0]];
    writeFileSync(join(directory, "positions.json"), JSON.stringify({ version: 1, entries }));
    const store = new ViewerStateStore(directory);
    await store.write("newest".padEnd(2_100, "y"), position);
    expect(statSync(join(directory, "positions.json")).size).toBeLessThanOrEqual(1024 * 1024);
    expect(await new ViewerStateStore(directory).read("newest".padEnd(2_100, "y"))).not.toBeNull();
  });
  it("stores spreadsheet positions by sheet index, never sheet names", async () => {
    const directory = workspace();
    const grid = { type: "grid" as const, sheet: 2, rowOffset: 200, columnOffset: 50 };
    await new ViewerStateStore(directory).write("book", { ...grid, sheetName: "Salaries 2026" } as never);
    const text = readFileSync(join(directory, "positions.json"), "utf8");
    expect(text).not.toContain("Salaries");
    expect(await new ViewerStateStore(directory).read("book")).toMatchObject({ position: grid });
  });
  it("canonicalizes file aliases and confines state keys to workspace paths", async () => {
    const root = workspace({ "file.pdf": "content" });
    const store = new ViewerStateStore(workspace());
    expect(await store.key(root, "./file.pdf")).toBe(await store.key(root, "file.pdf"));
    expect(await store.key(root, "file.pdf")).not.toContain("file.pdf");
    await expect(store.key(root, "../elsewhere")).rejects.toThrow(/outside/);
  });
  it("salts keys with a private per-install secret kept beside the state", async () => {
    const root = workspace({ "file.pdf": "content" });
    const directory = join(workspace(), "state");
    const store = new ViewerStateStore(directory);
    const key = await store.key(root, "file.pdf");
    expect(key).toBe(await new ViewerStateStore(directory).key(root, "file.pdf"));
    expect(key).not.toBe(await new ViewerStateStore(join(workspace(), "state")).key(root, "file.pdf"));
    expect(key).not.toBe(createHash("sha256").update(root).update("\0").update("file.pdf").digest("hex"));
    expect(readFileSync(join(directory, "secret"))).toHaveLength(32);
    if (posix) {
      expect(statSync(join(directory, "secret")).mode & 0o777).toBe(0o600);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
    }
  });
  it.skipIf(!posix)("creates missing parent folders with ordinary permissions", async () => {
    const base = workspace();
    const store = new ViewerStateStore(join(base, "local", "state", "paseo-doc-viewer"));
    await store.write("one", position);
    mkdirSync(join(base, "reference"));
    expect(statSync(join(base, "local")).mode & 0o777).toBe(statSync(join(base, "reference")).mode & 0o777);
    expect(statSync(join(base, "local", "state", "paseo-doc-viewer")).mode & 0o777).toBe(0o700);
  });
  it("removes temporary files left by an interrupted write", async () => {
    const directory = workspace({ "positions-0123456789abcdef.tmp": "{}", "positions-fedcba9876543210.tmp": "{}", "notes.tmp": "" });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(join(directory, "positions-0123456789abcdef.tmp"), old, old);
    utimesSync(join(directory, "notes.tmp"), old, old);
    await new ViewerStateStore(directory).read("one");
    expect(existsSync(join(directory, "positions-0123456789abcdef.tmp"))).toBe(false);
    expect(existsSync(join(directory, "positions-fedcba9876543210.tmp"))).toBe(true);
    expect(existsSync(join(directory, "notes.tmp"))).toBe(true);
  });
  it("follows PASEO_DOC_VIEWER_STATE_DIR, then XDG_STATE_HOME, then ~/.local/state", () => {
    expect(stateDirectory({ PASEO_DOC_VIEWER_STATE_DIR: "/custom", XDG_STATE_HOME: "/xdg" }, "/home/me")).toBe("/custom");
    expect(stateDirectory({ XDG_STATE_HOME: "/xdg" }, "/home/me")).toBe(join("/xdg", "paseo-doc-viewer"));
    expect(stateDirectory({ XDG_STATE_HOME: "relative", PASEO_DOC_VIEWER_STATE_DIR: "relative" }, "/home/me")).toBe(join("/home/me", ".local", "state", "paseo-doc-viewer"));
  });
});

describe("opened and review marks", () => {
  it("reports a revision change when an older review request reaches the lock after another store reviews the edit", async () => {
    const directory = workspace();
    const path = "report.pdf";
    const root = workspace({ [path]: "original" });
    const file = join(root, path);
    const oldRevision = revisionOf(statSync(file));
    const older = new ViewerStateStore(directory);
    const newer = new ViewerStateStore(directory);
    await markReviewed(older, root, path, oldRevision);

    const update = older.update.bind(older);
    let enterLock!: () => void;
    const paused = new Promise<void>((resolve) => { enterLock = resolve; });
    const waiting = vi.spyOn(older, "update").mockImplementationOnce(async (key, change) => {
      await paused;
      return update(key, change);
    });
    const stale = markReviewed(older, root, path, oldRevision);
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      writeFileSync(file, "edited report");
      const newRevision = revisionOf(statSync(file));
      const reviewed = await markReviewed(newer, root, path, newRevision);
      expect(reviewed.review?.revision).toBe(newRevision);
      enterLock();
      expect(await stale).toEqual(reviewed);
      expect((await readViewerState(new ViewerStateStore(directory), root, path)).review).toEqual(reviewed.review);
    } finally {
      enterLock();
      await stale;
    }
  });

  it("reads positions.json again only after a write, by this daemon or another", async () => {
    const directory = workspace();
    const root = workspace({ "a.pdf": "a", "b.pdf": "b" });
    const revision = (path: string) => revisionOf(statSync(join(root, path)));
    const store = new ViewerStateStore(directory);
    const other = new ViewerStateStore(directory);
    await markOpened(store, root, "a.pdf", revision("a.pdf"));
    const first = await store.marks();
    expect(await store.marks()).toBe(first);
    expect(await openedRevisions(store, root, ["a.pdf", "b.pdf"])).toEqual({ "a.pdf": revision("a.pdf") });
    await markOpened(other, root, "b.pdf", revision("b.pdf"));
    expect(await store.marks()).not.toBe(first);
    expect(await openedRevisions(store, root, ["a.pdf", "b.pdf"])).toEqual({ "a.pdf": revision("a.pdf"), "b.pdf": revision("b.pdf") });
    const second = await store.marks();
    writeFileSync(join(root, "a.pdf"), "a, rewritten");
    await markOpened(store, root, "a.pdf", revision("a.pdf"));
    expect(await store.marks()).not.toBe(second);
    expect(await openedRevisions(store, root, ["a.pdf"])).toEqual({ "a.pdf": revision("a.pdf") });
  });

  it("reads marks again after its own write, even where positions.json keeps the same inode, size and times", async () => {
    vi.resetModules();
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const fs = await importOriginal<typeof import("node:fs/promises")>();
      const stat = (async (...args: Parameters<typeof fs.stat>) => {
        const info = await fs.stat(...args);
        return String(args[0]).endsWith("positions.json") ? Object.assign(info, { ino: 1, size: 1, mtimeMs: 1, ctimeMs: 1 }) : info;
      }) as typeof fs.stat;
      return { ...fs, stat, default: { ...fs, stat } };
    });
    try {
      const fresh = await import("../server/viewer-state");
      const root = workspace({ "a.pdf": "a", "b.pdf": "b" });
      const revision = (path: string) => revisionOf(statSync(join(root, path)));
      const store = new fresh.ViewerStateStore(workspace());
      await fresh.markOpened(store, root, "a.pdf", revision("a.pdf"));
      expect(await fresh.openedRevisions(store, root, ["a.pdf", "b.pdf"])).toEqual({ "a.pdf": revision("a.pdf") });
      await fresh.markOpened(store, root, "b.pdf", revision("b.pdf"));
      expect(await fresh.openedRevisions(store, root, ["a.pdf", "b.pdf"])).toEqual({ "a.pdf": revision("a.pdf"), "b.pdf": revision("b.pdf") });
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }
  });
});
