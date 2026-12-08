import { createHash, createHmac, randomBytes } from "node:crypto";
import { link, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { ERROR_MESSAGES } from "../shared/errors";
import { PINS_MAX_PER_FILE } from "../shared/limits";
import { documentRevision, mergeZooms, pagePins, reviewMark, viewerPosition, type PagePin, type ViewerPosition } from "../shared/viewer-state";
import { withFileLock } from "./file-lock";
import { resolveInside } from "./paths";
import { revisionOf } from "./revision";

// `opened` is the revision the viewer last showed when the file was opened: Documents does not call
// the file New again until it has a different revision.
const record = z.object({
  position: viewerPosition.optional(),
  positionUpdatedAt: z.number().nonnegative().optional(),
  pins: pagePins.optional(),
  review: reviewMark.optional(),
  opened: z.object({ revision: documentRevision, at: z.number() }).optional(),
  touched: z.number(),
});
type Entry = Omit<z.infer<typeof record>, "touched">;
export type DocumentMarks = { reviewed?: string; opened?: string };
type Stored = { version: 1; entries: Record<string, z.infer<typeof record>> };
const MAX_ENTRIES = 500;
const MAX_BYTES = 1024 * 1024;
// A larger file is still read so its most recent entries survive the next write.
const MAX_READ_BYTES = 16 * MAX_BYTES;
const SECRET_BYTES = 32;
const STALE_TEMPORARY_MS = 60_000;

// Daemons with their own Paseo home (PASEO_HOME other than ~/.paseo) get their own folder, so an
// isolated daemon never shares saved state with the user's daemon.
export function stateDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const configured = env.PASEO_DOC_VIEWER_STATE_DIR;
  if (configured && isAbsolute(configured)) return configured;
  const xdg = env.XDG_STATE_HOME;
  const base = join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "state"), "paseo-doc-viewer");
  const paseoHome = env.PASEO_HOME?.replace(/^~(?=$|[\\/])/, home);
  if (!paseoHome || !isAbsolute(paseoHome) || resolve(paseoHome) === resolve(home, ".paseo")) return base;
  return join(base, "homes", createHash("sha256").update(resolve(paseoHome)).digest("hex").slice(0, 16));
}

// Keeps the entries that still parse, so one bad record does not discard the rest.
function parseStored(text: string): Stored {
  const data = JSON.parse(text) as { version?: unknown; entries?: unknown };
  const entries: Stored["entries"] = {};
  if (data?.version !== 1 || typeof data.entries !== "object" || data.entries === null) return { version: 1, entries };
  for (const [key, value] of Object.entries(data.entries)) {
    const parsed = record.safeParse(value);
    if (parsed.success) entries[key] = parsed.data;
  }
  return { version: 1, entries };
}

// One store per daemon process; all reads and writes pass through the same queue, and writes also
// take a lock file, so stores in other processes sharing the folder merge instead of overwriting.
export class ViewerStateStore {
  private tail: Promise<unknown> = Promise.resolve();
  private secret: Promise<Buffer> | null = null;
  private prepared: Promise<void> | null = null;
  private cachedMarks: { file: string; marks: Map<string, DocumentMarks> } | null = null;
  constructor(private directory: string) {}

  // Keys are salted with a per-install secret, so the file does not reveal which paths were opened.
  async key(root: string, path: string): Promise<string> {
    const [target, realRoot] = await Promise.all([resolveInside(root, path), realpath(root)]);
    return (await this.scannedKeys(root))(relative(realRoot, target).split(sep).join("/"));
  }

  // For paths the workspace scan found: already canonical, inside the root and not symbolic links.
  async scannedKeys(root: string): Promise<(path: string) => string> {
    this.secret ??= this.loadSecret();
    this.secret.catch(() => (this.secret = null));
    const secret = await this.secret;
    return (path) => createHmac("sha256", secret).update(root).update("\0").update(path.split("/").join(sep)).digest("hex");
  }

  read(key: string) {
    return this.queue(async () => (await this.load()).entries[key] ?? null);
  }

  // The reviewed and last opened revision of every document that has either, for the Documents list
  // and turn cards. Kept until a write here, or until positions.json changes: another daemon's write
  // renames a new file into place.
  marks(): Promise<ReadonlyMap<string, DocumentMarks>> {
    return this.queue(async () => {
      const file = await stat(join(this.directory, "positions.json")).then(
        (info) => `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`,
        () => null,
      );
      if (file !== null && this.cachedMarks?.file === file) return this.cachedMarks.marks;
      const marks = new Map<string, DocumentMarks>();
      for (const [key, { review, opened }] of Object.entries((await this.load()).entries)) {
        if (review || opened) marks.set(key, { reviewed: review?.revision, opened: opened?.revision });
      }
      this.cachedMarks = file === null ? null : { file, marks };
      return marks;
    });
  }

  write(key: string, position: ViewerPosition | null, updatedAt?: number): Promise<{ saved: boolean }> {
    return this.update(key, (current) => {
      if (updatedAt !== undefined && current?.positionUpdatedAt !== undefined && updatedAt < current.positionUpdatedAt) return undefined;
      return { ...current, position: position ? mergeZooms(current?.position, position) : undefined, positionUpdatedAt: updatedAt ?? Date.now() };
    }).then((entry) => ({ saved: entry !== undefined }));
  }

  // Applies one change to a document's record inside the queue; a record left empty is removed.
  update(key: string, change: (current: Entry | null) => Entry | undefined | Promise<Entry | undefined>): Promise<Entry | null | undefined> {
    return this.queue(() => this.locked(async () => {
      const data = await this.load();
      const existing = data.entries[key];
      const { touched: _touched, ...current } = existing ?? { touched: 0 };
      const changed = await change(existing ? current : null);
      if (changed === undefined) return undefined;
      const next = record.parse({ ...changed, touched: Date.now() });
      // A cleared position still needs its timestamp to reject an older offline write.
      const empty = next.position === undefined && next.positionUpdatedAt === undefined && !next.pins?.length && next.review === undefined && next.opened === undefined;
      if (empty) delete data.entries[key];
      else data.entries[key] = next;
      const entries = Object.entries(data.entries).sort((a, b) => b[1].touched - a[1].touched).slice(0, MAX_ENTRIES);
      data.entries = Object.fromEntries(entries);
      let serialized = JSON.stringify(data);
      while (Buffer.byteLength(serialized, "utf8") > MAX_BYTES && entries.length > 0) {
        const oldest = entries.pop()!;
        delete data.entries[oldest[0]];
        serialized = JSON.stringify(data);
      }
      await this.ensureDirectory();
      const temporary = join(this.directory, `positions-${randomBytes(8).toString("hex")}.tmp`);
      try {
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(serialized); } finally { await file.close(); }
        await rename(temporary, join(this.directory, "positions.json"));
        this.cachedMarks = null;
      } finally {
        await rm(temporary, { force: true });
      }
      if (empty) return null;
      const { touched: _saved, ...saved } = next;
      return saved;
    }));
  }

  private async locked<T>(run: () => Promise<T>): Promise<T> {
    await this.ensureDirectory();
    return withFileLock(join(this.directory, "positions.lock"), run);
  }

  private queue<T>(run: () => Promise<T>): Promise<T> {
    this.prepared ??= this.removeStaleTemporaries();
    const prepared = this.prepared;
    const next = this.tail.then(() => prepared).then(run, run);
    this.tail = next.catch(() => {});
    return next;
  }

  // A file too large or too damaged to read is kept aside as positions.json.bad, not overwritten.
  private async load(): Promise<Stored> {
    const path = join(this.directory, "positions.json");
    try {
      if ((await stat(path)).size > MAX_READ_BYTES) throw new SyntaxError("positions.json is too large");
      return parseStored(await readFile(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: {} };
      if (!(error instanceof SyntaxError)) throw error;
      console.error("[doc-viewer] saved viewer state could not be read; keeping it as positions.json.bad:", error.message);
      await rename(path, `${path}.bad`).catch(() => {});
      return { version: 1, entries: {} };
    }
  }

  // Only the state directory itself is private; missing parents get ordinary permissions.
  private async ensureDirectory(): Promise<void> {
    await mkdir(dirname(this.directory), { recursive: true });
    await mkdir(this.directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }

  private async loadSecret(): Promise<Buffer> {
    const path = join(this.directory, "secret");
    let damaged = false;
    try {
      const secret = await readFile(path);
      if (secret.length === SECRET_BYTES) return secret;
      damaged = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await this.ensureDirectory();
    const secret = randomBytes(SECRET_BYTES);
    const temporary = join(this.directory, `secret-${randomBytes(8).toString("hex")}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(secret); } finally { await file.close(); }
      // link fails if another process created the secret first; then its secret is the one to use.
      if (damaged) await rename(temporary, path);
      else await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readFile(path);
      if (existing.length !== SECRET_BYTES) throw new Error("The viewer state secret is damaged; delete it to start over");
      return existing;
    } finally {
      await rm(temporary, { force: true });
    }
    return secret;
  }

  // A crash between writing and renaming leaves a temporary file behind.
  private async removeStaleTemporaries(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch {
      return;
    }
    const cutoff = Date.now() - STALE_TEMPORARY_MS;
    for (const name of names) {
      if (!/^(?:positions|secret)-[0-9a-f]{16}\.tmp$/.test(name)) continue;
      const path = join(this.directory, name);
      try {
        if ((await stat(path)).mtimeMs < cutoff) await rm(path, { force: true });
      } catch {}
    }
  }
}

export const viewerStateStore = new ViewerStateStore(stateDirectory());

export async function readViewerState(store: ViewerStateStore, root: string, path: string) {
  const saved = await store.read(await store.key(root, path));
  const updatedAt = saved?.positionUpdatedAt;
  return { saved: saved?.position ? { position: saved.position, ...(updatedAt === undefined ? {} : { updatedAt }) } : null, pins: saved?.pins ?? [], review: saved?.review ?? null };
}

export async function markReviewed(store: ViewerStateStore, root: string, path: string, revision: string | null, expectedRevision?: string) {
  const key = await store.key(root, path);
  let result!: { review: NonNullable<Entry["review"]> | null; revision: string };
  await store.update(key, async (existing) => {
    const current = revisionOf(await stat(await resolveInside(root, path)));
    const stale = revision === null
      ? expectedRevision !== undefined && expectedRevision !== existing?.review?.revision
      : revision !== current;
    if (stale) {
      result = { review: existing?.review ?? null, revision: current };
      return undefined;
    }
    const review = revision === null ? null : { revision, at: Date.now() };
    result = { review, revision: current };
    return { ...existing, review: review ?? undefined };
  });
  return result;
}

// Records the revision the viewer showed on opening, if the file still has it. Returns whether the
// saved mark changed, so the caller knows the Documents list needs a fresh look.
export async function markOpened(store: ViewerStateStore, root: string, path: string, revision: string): Promise<boolean> {
  if (revisionOf(await stat(await resolveInside(root, path))) !== revision) return false;
  const key = await store.key(root, path);
  if ((await store.read(key))?.opened?.revision === revision) return false;
  await store.update(key, (current) => ({ ...current, opened: { revision, at: Date.now() } }));
  return true;
}

export async function openedRevisions(store: ViewerStateStore, root: string, paths: readonly string[]): Promise<Record<string, string>> {
  const keys = await Promise.all(paths.map((path) => store.key(root, path).catch(() => null)));
  const marks = await store.marks();
  return Object.fromEntries(paths.flatMap((path, i) => {
    const opened = keys[i] === null ? undefined : marks.get(keys[i]!)?.opened;
    return opened ? [[path, opened] as const] : [];
  }));
}

// Pinning a page that already has a pin replaces its label and revision: that is how a pin is confirmed.
export async function setPin(store: ViewerStateStore, root: string, path: string, index: number, pin: { label?: string; revision: string } | null) {
  const saved = await store.update(await store.key(root, path), (current) => {
    const others = (current?.pins ?? []).filter((existing) => existing.index !== index);
    if (pin === null) return { ...current, pins: others };
    if (others.length >= PINS_MAX_PER_FILE) throw new Error(ERROR_MESSAGES.tooManyPins(PINS_MAX_PER_FILE));
    const label = pin.label?.trim();
    const added: PagePin = { index, ...(label ? { label } : {}), revision: pin.revision };
    return { ...current, pins: [...others, added].sort((a, b) => a.index - b.index) };
  });
  return { pins: saved?.pins ?? [] };
}
