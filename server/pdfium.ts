import { Worker } from "node:worker_threads";
import { PDFiumLibrary, PDFiumModule } from "@hyzyla/pdfium/inline";
import { ERROR_MESSAGES } from "../shared/errors";
import { RPC_DEADLINE_MS } from "../shared/limits";
import { createPageEncoder } from "./page-encode";
import { pdfiumWorkerMain, type PdfiumRequest, type PdfiumResponse, type PdfiumResults, type PdfiumWorkerInit, type WasmApi } from "./pdfium-worker";

// PDFium runs in worker threads. Rendering is synchronous WASM, so on the plugin's own thread a
// heavy page froze every other request, and an Emscripten abort poisoned the module for every PDF.
// Here a call that runs past its deadline or is aborted terminates its worker, an abort replaces
// it, and the next call starts a fresh one.
//
// There are two workers, each with its own documents. The reader serves what is on screen: opening,
// visible pages, text and search. The background worker serves prefetched pages and thumbnails, so
// neither delays a visible page, and a thumbnail stopped at its deadline restarts a worker that
// holds nothing the reader shows. Each worker runs one call at a time; calls marked `low` wait
// behind the others.
export type PdfiumLane = "reader" | "background";

export const PDFIUM_IDLE_MS = 60_000;

export class PdfiumLoadError extends Error {
  constructor(
    readonly code: number,
    readonly certificate: boolean,
  ) {
    super(`PDFium could not load the document (error ${code})`);
  }
}

export interface PdfiumCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  lane?: PdfiumLane;
  low?: boolean;
}

interface Job {
  id: number;
  request: PdfiumRequest;
  timeoutMs: number;
  low: boolean;
  signal?: AbortSignal;
  resolve(value: unknown): void;
  reject(error: Error): void;
  abort(): void;
  timer?: ReturnType<typeof setTimeout>;
}

let init: Promise<PdfiumWorkerInit> | undefined;
let nextId = 1;
// Where each call given up through its signal was: running, so its worker was restarted to stop it,
// or still queued behind other calls.
const abandoned = new WeakMap<AbortSignal, "running" | "queued">();

// @hyzyla/pdfium/inline decodes its embedded wasm inside init() and hands the bytes to initBase;
// capture them there instead of instantiating PDFium on this thread.
async function wasmBytes(): Promise<ArrayBuffer> {
  const library = PDFiumLibrary as unknown as { initBase?: (options: { wasmBinary: ArrayBuffer }) => Promise<unknown> };
  library.initBase = async (options) => options.wasmBinary;
  try {
    return (await PDFiumLibrary.init({ disableBase64Warning: true })) as unknown as ArrayBuffer;
  } finally {
    delete library.initBase;
  }
}

// The worker evaluates the Emscripten factory from its source. Bundled, it refers to two
// module-level helpers whose names the bundler may suffix; unbundled it reads import.meta.
async function workerInit(): Promise<PdfiumWorkerInit> {
  const glue = PDFiumModule.toString().replace(/\bimport\.meta\b/g, "import_meta");
  const importMeta = /\b(import_meta\d*)\.url\b/.exec(glue)?.[1];
  const defineProperty = /\b(_defineProperty\d*)\(this,/.exec(glue)?.[1];
  if (!importMeta || !defineProperty) throw new Error("Unexpected PDFium build: the worker cannot load it");
  const wasm = (globalThis as unknown as { WebAssembly: WasmApi }).WebAssembly;
  return { glue, importMeta, defineProperty, wasm: await wasm.compile(await wasmBytes()) };
}

const WORKER_SOURCE = `const { parentPort, workerData } = require("node:worker_threads");
(${pdfiumWorkerMain.toString()})(parentPort, workerData, (${createPageEncoder.toString()})(require("node:zlib")));`;

function settle(job: Job, outcome: { value: unknown } | { error: Error }): void {
  clearTimeout(job.timer);
  job.signal?.removeEventListener("abort", job.abort);
  if ("error" in outcome) job.reject(outcome.error);
  else job.resolve(outcome.value);
}

function createLane() {
  const queue: Job[] = [];
  let running: Job | undefined;
  let worker: Worker | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  // Documents sent to the current worker; they die with it.
  const opened = new Set<string>();
  const stats = { spawns: 0, opens: 0 };

  async function ensureWorker(): Promise<Worker> {
    const data = await (init ??= workerInit().catch((error: unknown) => {
      init = undefined;
      throw error;
    }));
    if (worker) return worker;
    const created = new Worker(WORKER_SOURCE, { eval: true, workerData: data, execArgv: [] });
    created.unref();
    created.on("message", (response: PdfiumResponse) => respond(created, response));
    created.on("error", (error) => crashed(created, error));
    created.on("exit", (code) => crashed(created, new Error(`PDFium worker exited with code ${code}`)));
    worker = created;
    stats.spawns++;
    return created;
  }

  // Ends the current worker. The running job fails, and so do queued calls on documents the worker
  // held; other queued calls, such as opens that never reached it, run on the next worker.
  function restart(culprit?: { job: Job; error: Error }): void {
    const dead = worker;
    worker = undefined;
    generation++;
    void dead?.terminate();
    const lost = (job: Job) => job.request.op !== "open" && opened.has(job.request.key);
    const victims = [...(running ? [running] : []), ...queue.filter(lost)];
    queue.splice(0, queue.length, ...queue.filter((job) => !lost(job)));
    opened.clear();
    running = undefined;
    for (const job of victims) settle(job, { error: job === culprit?.job ? culprit.error : new Error(ERROR_MESSAGES.busy()) });
    void pump();
  }

  function crashed(source: Worker, error: Error): void {
    if (source !== worker) return;
    console.error("[doc-viewer] PDFium worker stopped:", error.message);
    restart(running && { job: running, error: new Error(ERROR_MESSAGES.pdfRenderFailed()) });
  }

  function respond(source: Worker, response: PdfiumResponse): void {
    const job = running;
    if (source !== worker || !job || job.id !== response.id) return;
    if (!response.ok && response.failure.kind === "fatal") {
      console.error("[doc-viewer] PDFium aborted; starting a new worker:", response.failure.message);
      return restart({ job, error: new Error(ERROR_MESSAGES.pdfRenderFailed()) });
    }
    running = undefined;
    // An open reports the worker generation that holds the document.
    if (response.ok) settle(job, { value: job.request.op === "open" ? { ...(response.value as object), generation } : response.value });
    else if (response.failure.kind === "load") settle(job, { error: new PdfiumLoadError(response.failure.code, response.failure.certificate) });
    else if (response.failure.kind === "missing") settle(job, { error: new Error(ERROR_MESSAGES.busy()) });
    else if (response.failure.kind === "budget") settle(job, { error: new Error(ERROR_MESSAGES.tooLargeForBudget("Page")) });
    else {
      console.error("[doc-viewer] PDFium:", response.failure.message);
      settle(job, { error: new Error(ERROR_MESSAGES.pdfDamaged()) });
    }
    void pump();
  }

  function idle(): void {
    clearTimeout(idleTimer);
    if (running || queue.length > 0) return;
    idleTimer = setTimeout(() => {
      if (running || queue.length > 0 || !worker) return;
      void worker.terminate();
      worker = undefined;
      generation++;
      opened.clear();
    }, PDFIUM_IDLE_MS);
    // React Native's global typings shadow Node's, so setTimeout is typed as returning a number.
    (idleTimer as unknown as NodeJS.Timeout).unref();
  }

  async function pump(): Promise<void> {
    if (running) return;
    const job = queue.shift();
    if (!job) return idle();
    running = job;
    clearTimeout(idleTimer);
    let target: Worker;
    try {
      target = await ensureWorker();
    } catch (error) {
      console.error("[doc-viewer] PDFium worker could not start:", error);
      running = undefined;
      settle(job, { error: new Error(ERROR_MESSAGES.pdfRenderFailed()) });
      return pump();
    }
    if (running !== job) return;
    job.timer = setTimeout(() => restart({ job, error: new Error(ERROR_MESSAGES.tooSlow()) }), job.timeoutMs);
    if (job.request.op === "open") {
      stats.opens++;
      opened.add(job.request.key);
    } else if (job.request.op === "close") {
      opened.delete(job.request.key);
    }
    const transfer = job.request.op === "open" ? [job.request.bytes.buffer as ArrayBuffer] : [];
    target.postMessage({ id: job.id, request: job.request }, transfer);
  }

  // A queued call is dropped where it waits; only a running one costs the worker.
  function abandon(job: Job): void {
    if (job.signal) abandoned.set(job.signal, job === running ? "running" : "queued");
    if (job === running) return restart({ job, error: new Error(ERROR_MESSAGES.tooSlow()) });
    const at = queue.indexOf(job);
    if (at >= 0) queue.splice(at, 1);
    settle(job, { error: new Error(ERROR_MESSAGES.tooSlow()) });
  }

  function enqueue(job: Job): void {
    const firstLow = job.low ? -1 : queue.findIndex((queued) => queued.low);
    queue.splice(firstLow < 0 ? queue.length : firstLow, 0, job);
    void pump();
  }

  return {
    enqueue,
    abandon,
    generation: () => generation,
    stats: () => ({ ...stats, alive: worker !== undefined, documents: opened.size, queued: queue.length }),
  };
}

const lanes: Record<PdfiumLane, ReturnType<typeof createLane>> = { reader: createLane(), background: createLane() };

type HostResults = Omit<PdfiumResults, "open"> & { open: PdfiumResults["open"] & { generation: number } };

export function pdfium<Op extends PdfiumRequest["op"]>(
  request: Extract<PdfiumRequest, { op: Op }>,
  { signal, timeoutMs = RPC_DEADLINE_MS, lane = "reader", low = false }: PdfiumCallOptions = {},
): Promise<HostResults[Op]> {
  return new Promise<HostResults[Op]>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(ERROR_MESSAGES.tooSlow()));
    // The bytes are transferred to the worker, so they must own their whole buffer.
    const plain: PdfiumRequest = request;
    const owned: PdfiumRequest =
      plain.op === "open" && (plain.bytes.byteOffset !== 0 || plain.bytes.byteLength !== plain.bytes.buffer.byteLength)
        ? { ...plain, bytes: new Uint8Array(plain.bytes) }
        : plain;
    const job: Job = {
      id: nextId++,
      request: owned,
      timeoutMs,
      low,
      signal,
      resolve: resolve as (value: unknown) => void,
      reject,
      abort: () => lanes[lane].abandon(job),
    };
    signal?.addEventListener("abort", job.abort, { once: true });
    lanes[lane].enqueue(job);
  });
}

// Each worker is a generation; documents opened in an earlier one are gone with it.
export function pdfiumGeneration(lane: PdfiumLane = "reader"): number {
  return lanes[lane].generation();
}

export function pdfiumAbandoned(signal: AbortSignal): "running" | "queued" | undefined {
  return abandoned.get(signal);
}

export interface PdfiumStats {
  spawns: number;
  opens: number;
  alive: boolean;
  documents: number;
  queued: number;
}

// One lane's counts, or both lanes' together.
export function pdfiumStats(lane?: PdfiumLane): PdfiumStats {
  if (lane) return lanes[lane].stats();
  const reader = lanes.reader.stats();
  const background = lanes.background.stats();
  return {
    spawns: reader.spawns + background.spawns,
    opens: reader.opens + background.opens,
    alive: reader.alive || background.alive,
    documents: reader.documents + background.documents,
    queued: reader.queued + background.queued,
  };
}
