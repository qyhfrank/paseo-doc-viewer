import { readFile } from "node:fs/promises";
import { PdfiumLoadError, pdfium, pdfiumGeneration, type PdfiumLane } from "./pdfium";
import type { RenderedPage } from "./pdfium-worker";
import { ERROR_MESSAGES } from "../shared/errors";
import { MAX_RENDER_EDGE_PX, PDF_MAX_TEXT_CHARS } from "../shared/limits";
import type { PageSizeRun } from "../shared/rpc";
import { literalPattern, type SearchBox } from "../shared/search";

export { PDFIUM_IDLE_MS } from "./pdfium";

export interface PdfFile {
  path: string;
  revision: string;
  size: number;
  password?: string;
  passwordKey: string;
}

export interface PageFit {
  maxWidth: number;
  maxBytes: number;
  maxEdge?: number;
}

interface Held {
  lane: PdfiumLane;
  handle: string;
  path: string;
  revision: string;
  bytes: number;
  opened: Promise<{ pageCount: number; generation: number }>;
  // The worker generation that holds the document, once the open succeeded.
  settled?: number;
  users: number;
  evicted: boolean;
}

// Each worker holds its own documents. The background worker holds fewer: only the files whose page
// map is open or whose pages are being prefetched.
const MAX_HELD: Record<PdfiumLane, { documents: number; bytes: number }> = {
  reader: { documents: 4, bytes: 256 * 1024 * 1024 },
  background: { documents: 2, bytes: 128 * 1024 * 1024 },
};
const FPDF_ERR_PASSWORD = 4;
const FPDF_ERR_SECURITY = 5;

const held = new Map<string, Held>();
let serial = 0;

function loadError(error: unknown, withPassword: boolean): unknown {
  if (!(error instanceof PdfiumLoadError)) return error;
  if (error.certificate) return new Error(ERROR_MESSAGES.pdfCertificateSecurity());
  if (error.code === FPDF_ERR_PASSWORD) return new Error(withPassword ? ERROR_MESSAGES.pdfPasswordIncorrect() : ERROR_MESSAGES.pdfPasswordRequired());
  if (error.code === FPDF_ERR_SECURITY) return new Error(ERROR_MESSAGES.pdfUnsupportedSecurity());
  console.error("[doc-viewer] PDF load failed:", error.message);
  return new Error(ERROR_MESSAGES.pdfDamaged());
}

async function load(file: PdfFile, handle: string, lane: PdfiumLane, signal: AbortSignal | undefined): Promise<{ pageCount: number; generation: number }> {
  const bytes = await readFile(file.path);
  try {
    return await pdfium({ op: "open", key: handle, bytes, password: file.password }, { signal, lane });
  } catch (error) {
    throw loadError(error, Boolean(file.password));
  }
}

function release(entry: Held): void {
  if (!entry.evicted || entry.users > 0) return;
  entry.opened
    .then(({ generation }) => (generation === pdfiumGeneration(entry.lane) ? pdfium({ op: "close", key: entry.handle }, { lane: entry.lane }) : null), () => {})
    .catch(() => {});
}

// A restarted or recycled worker no longer holds the documents it opened. Opens still pending
// fail with their worker, which evicts the entry.
const stale = (entry: Held) => entry.settled !== undefined && entry.settled !== pdfiumGeneration(entry.lane);

function evict(key: string, entry: Held): void {
  if (held.get(key) !== entry) return;
  held.delete(key);
  entry.evicted = true;
  release(entry);
}

function trim(keep: string, lane: PdfiumLane): void {
  const mine = [...held].filter(([, entry]) => entry.lane === lane);
  let documents = mine.length;
  let total = mine.reduce((sum, [, entry]) => sum + entry.bytes, 0);
  for (const [key, entry] of mine) {
    if (total <= MAX_HELD[lane].bytes && documents <= MAX_HELD[lane].documents) return;
    if (key === keep) continue;
    total -= entry.bytes;
    documents--;
    evict(key, entry);
  }
}

interface DocumentUse {
  // False for a file nobody is reading: the document is opened for this call and closed after it.
  hold?: boolean;
  lane?: PdfiumLane;
}

async function withTransientDocument<T>(file: PdfFile, lane: PdfiumLane, signal: AbortSignal | undefined, use: (handle: string, pageCount: number) => Promise<T>): Promise<T> {
  const handle = String(++serial);
  const { pageCount, generation } = await load(file, handle, lane, signal);
  try {
    return await use(handle, pageCount);
  } finally {
    if (generation === pdfiumGeneration(lane)) pdfium({ op: "close", key: handle }, { lane }).catch(() => {});
  }
}

async function withDocument<T>(file: PdfFile, signal: AbortSignal | undefined, use: (handle: string, pageCount: number) => Promise<T>, { hold = true, lane = "reader" }: DocumentUse = {}): Promise<T> {
  const key = `${lane}\0${file.path}\0${file.revision}\0${file.passwordKey}`;
  let entry = held.get(key);
  if (entry && stale(entry)) {
    held.delete(key);
    entry = undefined;
  }
  if (!entry && !hold) return withTransientDocument(file, lane, signal, use);
  if (entry) {
    if (hold) {
      held.delete(key);
      held.set(key, entry);
    }
  } else {
    for (const [other, candidate] of held) {
      if (candidate.lane === lane && candidate.path === file.path && candidate.revision !== file.revision) evict(other, candidate);
    }
    const handle = String(++serial);
    const created: Held = {
      lane,
      handle,
      path: file.path,
      revision: file.revision,
      bytes: file.size,
      opened: load(file, handle, lane, signal),
      users: 0,
      evicted: false,
    };
    created.opened.then(
      ({ generation }) => (created.settled = generation),
      () => evict(key, created),
    );
    held.set(key, created);
    trim(key, lane);
    entry = created;
  }
  entry.users++;
  try {
    return await use(entry.handle, (await entry.opened).pageCount);
  } finally {
    entry.users--;
    release(entry);
  }
}

export function openPdf(file: PdfFile, signal?: AbortSignal): Promise<{ pageCount: number; pageSizes: PageSizeRun[] }> {
  return withDocument(file, signal, async (key, pageCount) => ({ pageCount, pageSizes: (await pdfium({ op: "sizes", key }, { signal })).sizes }));
}

function withPage<T>(file: PdfFile, index: number, signal: AbortSignal | undefined, use: (handle: string, pageCount: number) => Promise<T>, options?: DocumentUse): Promise<T> {
  return withDocument(file, signal, async (handle, pageCount) => {
    if (index >= pageCount) throw new Error(ERROR_MESSAGES.outOfRange("Page", index, pageCount));
    return use(handle, pageCount);
  }, options);
}

// `format: "auto"` lets a page deflate cannot pack, such as a photo, come back as JPEG.
export function renderPdfPage(
  file: PdfFile,
  index: number,
  fit: PageFit,
  signal?: AbortSignal,
  { format = "auto", ...use }: DocumentUse & { format?: "auto" | "png" } = {},
): Promise<{ pageCount: number; page: RenderedPage }> {
  return withPage(file, index, signal, async (key, pageCount) => {
    const request = { op: "page", key, index, maxWidth: fit.maxWidth, maxEdge: fit.maxEdge ?? MAX_RENDER_EDGE_PX, maxBytes: fit.maxBytes, format } as const;
    return { pageCount, page: await pdfium(request, { signal, lane: use.lane }) };
  }, use);
}

function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= PDF_MAX_TEXT_CHARS) return { text, truncated: false };
  const end = /[\uD800-\uDBFF]/.test(text[PDF_MAX_TEXT_CHARS - 1]!) ? PDF_MAX_TEXT_CHARS - 1 : PDF_MAX_TEXT_CHARS;
  return { text: text.slice(0, end), truncated: true };
}

function normalizeBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function readPdfPageText(file: PdfFile, index: number, signal?: AbortSignal): Promise<{ pageCount: number; text: string; truncated: boolean }> {
  return withPage(file, index, signal, async (key, pageCount) => {
    const { text } = await pdfium({ op: "text", key, index }, { signal });
    return { pageCount, ...capText(normalizeBreaks(text)) };
  });
}

// Normalizes line breaks like readPdfPageText and keeps the raw index of every normalized
// character, so a match found in normalized text maps back to PDFium character indices.
function normalizeWithMap(raw: string): { text: string; rawIndex: number[] } {
  let text = "";
  const rawIndex: number[] = [];
  let index = 0;
  while (index < raw.length) {
    const code = raw.charCodeAt(index);
    if (code === 13 && raw.charCodeAt(index + 1) === 10) {
      index++;
      continue;
    }
    rawIndex.push(index);
    text += code === 13 ? "\n" : raw[index];
    index++;
  }
  return { text, rawIndex };
}

export interface PdfPageMatch {
  start: number;
  count: number;
  snippet: string;
  boxes: SearchBox[];
}

// Searches one page with the same pattern as the other kinds, then locates each match on the page.
// Match start/count use the normalized text the text RPC shows; boxes use raw character indices.
export function searchPdfPage(
  file: PdfFile,
  index: number,
  query: string,
  signal?: AbortSignal,
): Promise<{ pageCount: number; truncated: boolean; matches: PdfPageMatch[] }> {
  return withPage(file, index, signal, async (key, pageCount) => {
    const capped = capText((await pdfium({ op: "text", key, index }, { signal, low: true })).text);
    const { text, rawIndex } = normalizeWithMap(capped.text);
    const pattern = literalPattern(query);
    const matches: PdfPageMatch[] = [];
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      matches.push({
        start: match.index,
        count: match[0].length,
        snippet: text.slice(Math.max(0, match.index - 45), match.index + match[0].length + 65),
        boxes: [],
      });
    }
    if (matches.length === 0) return { pageCount, truncated: capped.truncated, matches };
    const ranges = matches.map((match): [number, number] => {
      const rawStart = rawIndex[match.start]!;
      const rawEnd = match.start + match.count < rawIndex.length ? rawIndex[match.start + match.count]! : capped.text.length;
      return [rawStart, rawEnd - rawStart];
    });
    const { boxes } = await pdfium({ op: "boxes", key, index, ranges }, { signal, low: true });
    matches.forEach((match, i) => (match.boxes = boxes[i] ?? []));
    return { pageCount, truncated: capped.truncated, matches };
  });
}
