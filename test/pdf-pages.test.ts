import zlib from "node:zlib";
import { PDFDocument, StandardFonts, concatTransformationMatrix, degrees, drawObject, popGraphicsState, pushGraphicsState, rgb } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { openDocument, renderPage, renderPdfFrame, renderReviewPage, renderThumbnail } from "../server/documents";
import { createPageEncoder } from "../server/page-encode";
import { pdfium, pdfiumStats } from "../server/pdfium";
import { ERROR_MESSAGES } from "../shared/errors";
import { MAX_RESPONSE_BYTES } from "../shared/limits";
import { decodePageFrame } from "../shared/page-frame";
import { inkRatio, pdfPage, workspace } from "./helpers";

// A photo-like JPEG: smooth color with noise, which no lossless format packs well.
function photoJpeg(width: number, height: number): Uint8Array {
  const rgbx = new Uint8Array(width * height * 4);
  let seed = 7;
  for (let i = 0; i < width * height; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const noise = seed % 48;
    rgbx.set([((i % width) / width) * 200 + noise, ((i / width) / height) * 200 + noise, 120 + noise, 255], i * 4);
  }
  return createPageEncoder(zlib).jpeg(rgbx, width, height);
}

// Pages: 0 text, 1 a photo over the whole page, 2 text with a small logo, 3 a one-bit scan over the
// whole page, 4 text in color, 5 a wide page turned on its side.
async function makePdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const photo = await pdf.embedJpg(photoJpeg(640, 800));
  const text = pdf.addPage([612, 792]);
  for (let line = 0; line < 30; line++) text.drawText(`Line ${line} of plain black text on a white page`, { font, x: 50, y: 740 - line * 22, size: 12 });
  pdf.addPage([612, 792]).drawImage(photo, { x: 0, y: 0, width: 612, height: 792 });
  const logo = pdf.addPage([612, 792]);
  logo.drawImage(photo, { x: 50, y: 650, width: 80, height: 100 });
  logo.drawText("A report with a small logo", { font, x: 50, y: 600, size: 14 });
  const scan = pdf.addPage([612, 792]);
  const bits = pdf.context.register(pdf.context.stream(Uint8Array.from({ length: 8 * 64 }, (_, i) => (i % 3 === 0 ? 0x0f : 0xff)), {
    Type: "XObject", Subtype: "Image", Width: 64, Height: 64, ColorSpace: "DeviceGray", BitsPerComponent: 1,
  }));
  scan.pushOperators(pushGraphicsState(), concatTransformationMatrix(612, 0, 0, 792, 0, 0), drawObject(scan.node.newXObject("Scan", bits)), popGraphicsState());
  pdf.addPage([612, 792]).drawText("Red text makes this page a color page", { font, x: 50, y: 700, size: 18, color: rgb(0.8, 0.1, 0.1) });
  const turned = pdf.addPage([400, 200]);
  turned.setRotation(degrees(90));
  turned.drawText("Turned", { font, x: 20, y: 100, size: 24 });
  return Buffer.from(await pdf.save());
}

const pngColorType = (png: Uint8Array) => png[25];

describe("PDF pages", () => {
  it("opens with every page's size, as runs, as the pages display", async () => {
    const root = workspace({ "mixed.pdf": await makePdf() });
    const opened = await openDocument({ root, path: "mixed.pdf" });
    expect(opened).toMatchObject({
      kind: "pdf",
      pageCount: 6,
      // The turned page is 400 x 200 in the file and shows 200 wide.
      pageSizes: [{ count: 5, width: 612, height: 792 }, { count: 1, width: 200, height: 400 }],
    });
    const page = await pdfPage({ root, path: "mixed.pdf" }, { index: 5, maxWidth: 300 });
    expect([page.width, page.height]).toEqual([300, 600]);
  });

  it("encodes a text page as a one-channel PNG and a color text page as an RGB PNG", async () => {
    const root = workspace({ "mixed.pdf": await makePdf() });
    const text = await pdfPage({ root, path: "mixed.pdf" }, { index: 0, maxWidth: 1024 });
    expect(text).toMatchObject({ format: "png", width: 1024, height: 1325, index: 0, pageCount: 6 });
    expect(pngColorType(text.image)).toBe(0);
    expect(inkRatio(text.pixels())).toBeGreaterThan(0.005);
    const color = await pdfPage({ root, path: "mixed.pdf" }, { index: 4, maxWidth: 1024 });
    expect(color.format).toBe("png");
    expect(pngColorType(color.image)).toBe(2);
    const pixels = color.pixels().data;
    let red = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 150 && pixels[i + 1] < 80 && pixels[i + 2] < 80) red++;
    expect(red).toBeGreaterThan(100);
  });

  it("encodes a page that is mostly a photo as JPEG, and far smaller than PNG would be", async () => {
    const root = workspace({ "mixed.pdf": await makePdf() });
    const photo = await pdfPage({ root, path: "mixed.pdf" }, { index: 1, maxWidth: 1024 });
    expect(photo).toMatchObject({ format: "jpeg", width: 1024, height: 1325 });
    const pixels = photo.pixels();
    expect([pixels.width, pixels.height]).toEqual([1024, 1325]);
    expect(inkRatio(pixels)).toBeGreaterThan(0.5);
    expect(photo.image.length).toBeLessThan(createPageEncoder(zlib).png(pixels.data, pixels.width, pixels.height).length / 3);
    // The review image of the same page stays PNG.
    const review = await renderReviewPage({ root, path: "mixed.pdf" }, { index: 1, revision: photo.revision });
    expect(review.image.mimeType).toBe("image/png");
  });

  it("keeps PNG for a page with a small picture and for a one-bit scan", async () => {
    const root = workspace({ "mixed.pdf": await makePdf() });
    expect((await pdfPage({ root, path: "mixed.pdf" }, { index: 2, maxWidth: 800 })).format).toBe("png");
    const scan = await pdfPage({ root, path: "mixed.pdf" }, { index: 3, maxWidth: 800 });
    expect(scan.format).toBe("png");
    expect(inkRatio(scan.pixels())).toBeGreaterThan(0.1);
  });

  it("answers pdf.page with a frame and caches it by its bytes", async () => {
    const root = workspace({ "mixed.pdf": await makePdf() });
    const opened = await openDocument({ root, path: "mixed.pdf" });
    const first = await renderPdfFrame({ root, path: "mixed.pdf" }, { index: 0, maxWidth: 640 });
    expect(first).toBeInstanceOf(Uint8Array);
    expect(first.byteLength).toBeLessThan(MAX_RESPONSE_BYTES);
    expect(decodePageFrame(first)).toMatchObject({ revision: opened.revision, index: 0, pageCount: 6, width: 640 });
    // The same frame, not a second render.
    expect(await renderPdfFrame({ root, path: "mixed.pdf" }, { index: 0, maxWidth: 640 })).toBe(first);
    expect(await renderPdfFrame({ root, path: "mixed.pdf" }, { index: 0, maxWidth: 640, prefetch: true })).toBe(first);
    await expect(renderPdfFrame({ root, path: "mixed.pdf" }, { index: 6 })).rejects.toThrow(ERROR_MESSAGES.outOfRange("Page", 6, 6));
  });

  it("serves PDFs through pdf.page only", async () => {
    const root = workspace({ "mixed.pdf": await makePdf(), "pixel.png": createPageEncoder(zlib).png(new Uint8Array(4).fill(255), 1, 1) });
    await expect(renderPage({ root, path: "mixed.pdf" }, { index: 0 })).rejects.toThrow(ERROR_MESSAGES.unavailable("doc.page", "pdf"));
    await expect(renderPdfFrame({ root, path: "pixel.png" }, { index: 0 })).rejects.toThrow(ERROR_MESSAGES.unavailable("pdf.page", "image-raster"));
  });

  it("renders a prefetched page on the background worker and hands it to the next request", async () => {
    const root = workspace({ "mixed.pdf": await makePdf() });
    await pdfPage({ root, path: "mixed.pdf" }, { index: 0, maxWidth: 512 });
    const before = { reader: pdfiumStats("reader").opens, background: pdfiumStats("background").opens };
    const ahead = await renderPdfFrame({ root, path: "mixed.pdf" }, { index: 1, maxWidth: 512, prefetch: true });
    expect(pdfiumStats("background").opens).toBe(before.background + 1);
    expect(pdfiumStats("reader").opens).toBe(before.reader);
    expect(await renderPdfFrame({ root, path: "mixed.pdf" }, { index: 1, maxWidth: 512 })).toBe(ahead);
  });

  it("draws thumbnails on the background worker, leaving the reader's document open", async () => {
    const root = workspace({ "mixed.pdf": await makePdf() });
    await pdfPage({ root, path: "mixed.pdf" }, { index: 0, maxWidth: 512 });
    const reader = pdfiumStats("reader");
    const thumbnail = await renderThumbnail({ root, path: "mixed.pdf" }, { index: 1, width: 160 });
    expect(thumbnail).toMatchObject({ kind: "pdf", index: 1, pageCount: 6, image: { mimeType: "image/jpeg", width: 160 } });
    expect(pdfiumStats("reader")).toEqual(reader);
    await pdfPage({ root, path: "mixed.pdf" }, { index: 2, maxWidth: 512 });
    expect(pdfiumStats("reader").opens).toBe(reader.opens);
  });
});

describe("PDFium scheduling", () => {
  const open = async (lane: "reader" | "background" = "reader") => {
    const key = `scheduling-${Math.random()}`;
    await pdfium({ op: "open", key, bytes: new Uint8Array(await makePdf()) }, { lane });
    return key;
  };
  const page = (key: string, index: number, maxWidth = 400) => ({ op: "page", key, index, maxWidth, maxEdge: 3072, maxBytes: MAX_RESPONSE_BYTES, format: "auto" }) as const;

  it("draws a page smaller until it fits its byte budget, and says so when no size does", async () => {
    const key = await open();
    const whole = await pdfium(page(key, 1, 1024));
    const maxBytes = Math.floor(whole.data.length / 4);
    const fitted = await pdfium({ ...page(key, 1, 1024), maxBytes });
    expect(fitted.data.length).toBeLessThanOrEqual(maxBytes);
    expect(fitted.width).toBeLessThan(whole.width);
    expect(fitted.width / fitted.height).toBeCloseTo(whole.width / whole.height, 1);
    await expect(pdfium({ ...page(key, 1, 1024), maxBytes: 16 })).rejects.toThrow(ERROR_MESSAGES.tooLargeForBudget("Page"));
    await pdfium({ op: "close", key });
  });

  it("runs calls waiting at normal priority before low ones, each in the order it came", async () => {
    const key = await open();
    const order: string[] = [];
    const note = (name: string) => () => void order.push(name);
    // The first call occupies the worker while the rest queue.
    const calls = [
      pdfium(page(key, 1, 2000)).then(note("running")),
      pdfium({ op: "text", key, index: 0 }, { low: true }).then(note("low-1")),
      pdfium({ op: "text", key, index: 1 }, { low: true }).then(note("low-2")),
      pdfium(page(key, 0)).then(note("normal-1")),
      pdfium(page(key, 2)).then(note("normal-2")),
    ];
    await Promise.all(calls);
    expect(order).toEqual(["running", "normal-1", "normal-2", "low-1", "low-2"]);
    await pdfium({ op: "close", key });
  });

  it("drops a queued call that is given up without restarting the worker", async () => {
    const key = await open();
    const spawns = pdfiumStats("reader").spawns;
    const controller = new AbortController();
    const running = pdfium(page(key, 1, 2000));
    const queued = pdfium(page(key, 0), { signal: controller.signal });
    const after = pdfium(page(key, 2));
    expect(pdfiumStats("reader").queued).toBe(2);
    controller.abort();
    expect(pdfiumStats("reader").queued).toBe(1);
    await expect(queued).rejects.toThrow(ERROR_MESSAGES.tooSlow());
    expect((await running).width).toBe(2000);
    expect((await after).format).toBe("png");
    expect(pdfiumStats("reader").spawns).toBe(spawns);
    await pdfium({ op: "close", key });
  });

  it("stops a running background call without touching the reader's worker or documents", async () => {
    const reader = await open("reader");
    const background = await open("background");
    const before = pdfiumStats("reader");
    const controller = new AbortController();
    const running = pdfium(page(background, 1, 3000), { lane: "background", signal: controller.signal });
    const queued = pdfium(page(background, 0), { lane: "background" });
    controller.abort();
    await expect(running).rejects.toThrow(ERROR_MESSAGES.tooSlow());
    // Calls queued on the restarted worker's documents fail with it; the reader's worker never noticed.
    await expect(queued).rejects.toThrow(ERROR_MESSAGES.busy());
    expect(pdfiumStats("reader")).toEqual(before);
    expect((await pdfium(page(reader, 0))).format).toBe("png");
    await pdfium({ op: "close", key: reader });
  });

  it("runs a visible page on the reader while the background worker is busy", async () => {
    const reader = await open("reader");
    const background = await open("background");
    const order: string[] = [];
    const slow = pdfium(page(background, 1, 3000), { lane: "background" }).then(() => void order.push("background"));
    const visible = pdfium(page(reader, 0, 200)).then(() => void order.push("reader"));
    await Promise.all([slow, visible]);
    expect(order).toEqual(["reader", "background"]);
    await Promise.all([pdfium({ op: "close", key: reader }), pdfium({ op: "close", key: background }, { lane: "background" })]);
  });
});
