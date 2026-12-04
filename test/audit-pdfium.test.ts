import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pluginRoot from "@getpaseo/plugin";
import * as pluginServer from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import * as zod from "zod";
import { renderPdfPage } from "../server/pdf";
import { decodePngBytes } from "../server/raster";
import { ERROR_MESSAGES } from "../shared/errors";
import { decodePageFrame } from "../shared/page-frame";
import { textPdf } from "./fixtures/generators.ts";
import { nestedFormPdf } from "./fixtures/hostile";
import { longestBlockMs, workspace } from "./helpers";
import { compileLikePaseo, evaluateBundle } from "./paseo-compile";

// Audit (post 0.4.0): PDFium rendered synchronously inside the plugin's only event loop, so heavy()'s
// 20 s deadline could not preempt it and every other RPC waited. A 3.5 KB PDF with Form XObjects
// nested 10 deep (4 draws per level) makes the WASM module abort, and the aborted library kept
// failing every PDF until the idle recycle. PDFium now runs in a worker thread that is replaced
// after an abort.

const fit = { maxWidth: 800, maxBytes: 6_000_000 };

function file(root: string, name: string, revision = "1") {
  return { path: join(root, name), revision, size: 4096, passwordKey: "" };
}

describe("audit: PDFium isolation", () => {
  it("keeps the event loop responsive while rendering a 3 KB nested-form PDF", async () => {
    const root = workspace({ "nested.pdf": nestedFormPdf(9), "ok.pdf": await textPdf(["hello"]) });
    // The first render loads PDFium, decoding its WASM on this thread; done here, that stays out of the
    // window measured below, which holds only the nested render.
    await renderPdfPage(file(root, "ok.pdf"), 0, fit);
    // On a loaded machine the nested render can run past PDFium's 20 s deadline. The worker renders until
    // then either way, so the window holds the same work.
    const nested = () =>
      renderPdfPage(file(root, "nested.pdf"), 0, fit).catch((error: Error) => {
        if (error.message !== ERROR_MESSAGES.tooSlow()) throw error;
      });
    expect(await longestBlockMs(nested)).toBeLessThan(500);
  }, 60_000);

  it("renders an ordinary PDF right after another PDF aborted the WASM module", async () => {
    const root = workspace({ "bomb.pdf": nestedFormPdf(10), "ok.pdf": await textPdf(["hello"]) });
    await expect(renderPdfPage(file(root, "bomb.pdf"), 0, fit)).rejects.toThrow(/could not be rendered/);
    const rendered = await renderPdfPage(file(root, "ok.pdf", "after"), 0, fit);
    expect(rendered.page.width).toBe(800);
  }, 60_000);

  it("runs the PDFium worker from a server bundle compiled and evaluated like Paseo", async () => {
    const bundle = await compileLikePaseo("server");
    const outside = createRequire(join(tmpdir(), "outside-plugin.cjs"));
    const host: Record<string, unknown> = { "@getpaseo/plugin": pluginRoot, "@getpaseo/plugin/server": pluginServer, zod };
    const contribute = evaluateBundle<(server: unknown) => () => void>(bundle, (name) => host[name] ?? outside(name));
    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
    contribute({ registerSettings: () => ({ read: async () => ({ status: "ready", revision: "", values: { turnCards: true } }), subscribe: () => () => {} }), on: () => () => {}, handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never);
    const root = workspace({ "bomb.pdf": nestedFormPdf(10), "ok.pdf": await textPdf(["hello"]) });
    const paseo = {
      workspaces: {
        list: async () => ({
          entries: [{ id: "ws-1", workspaceDirectory: root, projectRootPath: root }],
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        }),
      },
    };
    const page = (path: string) => handlers.get("pdf.page")!({ workspaceId: "ws-1", path, index: 0, maxWidth: 400 }, { paseo });
    await expect(page("bomb.pdf")).rejects.toThrow(/could not be rendered/);
    const frame = decodePageFrame((await page("ok.pdf")) as Uint8Array);
    expect(frame).toMatchObject({ format: "png", width: 400, index: 0, pageCount: 1 });
    expect(decodePngBytes(frame.image).width).toBe(400);
  }, 60_000);
});
