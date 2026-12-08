import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { openDocument } from "../server/documents";
import { workspacePath } from "../server/paths";
import { docLocateRpc, docOpenRpc, viewerStateWriteRpc } from "../shared/rpc";
import { workspace, workspaceWithFixtures } from "./helpers";

// The handlers read saved viewer state: keep it out of the user's own state folder.
vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  process.env.PASEO_DOC_VIEWER_STATE_DIR = mkdtempSync(join(tmpdir(), "viewer-state-"));
});

const OUTSIDE = /outside the workspace/i;

describe("doc.locate: a file tab's absolute path as a workspace path", () => {
  it("maps a file inside the workspace, named through the root as configured or resolved", async () => {
    // The daemon resolves the root; Paseo names the file through the folder as configured, which on
    // macOS is a link when it is under the temporary folder (/var to /private/var).
    const configured = workspace({ "reports/q1.pdf": "%PDF-1.4" });
    const root = realpathSync(configured);
    await expect(workspacePath(root, join(configured, "reports/q1.pdf"))).resolves.toBe("reports/q1.pdf");
    await expect(workspacePath(root, join(root, "reports/q1.pdf"))).resolves.toBe("reports/q1.pdf");
    await expect(workspacePath(root, `${configured}/reports/../reports/q1.pdf`)).resolves.toBe("reports/q1.pdf");
  });

  it("maps a link from outside to a file inside to the file's own path", async () => {
    const root = workspace({ "reports/q1.pdf": "%PDF-1.4" });
    const elsewhere = workspace();
    symlinkSync(root, join(elsewhere, "checkout"));
    await expect(workspacePath(root, join(elsewhere, "checkout/reports/q1.pdf"))).resolves.toBe("reports/q1.pdf");
  });

  it("rejects a file outside the workspace, and a missing one there without saying whether it exists", async () => {
    const root = workspace({ "inside.pdf": "%PDF-1.4" });
    const outside = workspace({ "secret.pdf": "%PDF-1.4" });
    await expect(workspacePath(root, join(outside, "secret.pdf"))).rejects.toThrow(OUTSIDE);
    await expect(workspacePath(root, join(outside, "missing.pdf"))).rejects.toThrow(OUTSIDE);
  });

  it("rejects `..` segments that leave the workspace", async () => {
    const root = workspace({ "reports/q1.pdf": "%PDF-1.4" });
    const outside = workspace({ "secret.pdf": "%PDF-1.4" });
    await expect(workspacePath(root, `${root}/../${basename(outside)}/secret.pdf`)).rejects.toThrow(OUTSIDE);
    await expect(workspacePath(root, `${root}/reports/../../${basename(outside)}/secret.pdf`)).rejects.toThrow(OUTSIDE);
  });

  it("rejects links inside the workspace that lead out, to a file or through a folder", async () => {
    const root = workspace({ "inside.pdf": "%PDF-1.4" });
    const outside = workspace({ "secret.pdf": "%PDF-1.4" });
    mkdirSync(join(root, "links"));
    symlinkSync(join(outside, "secret.pdf"), join(root, "links/secret.pdf"));
    symlinkSync(outside, join(root, "links/folder"));
    await expect(workspacePath(root, join(root, "links/secret.pdf"))).rejects.toThrow(OUTSIDE);
    await expect(workspacePath(root, join(root, "links/folder/secret.pdf"))).rejects.toThrow(OUTSIDE);
  });

  it("says a missing file inside the workspace is not found, and refuses paths that are not absolute", async () => {
    const root = realpathSync(workspace({ "inside.pdf": "%PDF-1.4" }));
    await expect(workspacePath(root, join(root, "gone/missing.pdf"))).rejects.toThrow("File not found: gone/missing.pdf");
    await expect(workspacePath(root, "inside.pdf")).rejects.toThrow(/invalid path/i);
    await expect(workspacePath(root, `${join(root, "inside.pdf")}\0.png`)).rejects.toThrow(/invalid path/i);
  });

  it("recognizes missing files through a symlinked workspace root or an internal folder alias", async () => {
    const root = workspace({ "reports/q1.pdf": "%PDF-1.4" });
    const aliases = workspace();
    symlinkSync(root, join(aliases, "checkout"));
    symlinkSync(join(root, "reports"), join(root, "current"));
    await expect(workspacePath(realpathSync(root), join(aliases, "checkout/gone/missing.pdf"))).rejects.toThrow("File not found: gone/missing.pdf");
    await expect(workspacePath(root, join(root, "current/missing.pdf"))).rejects.toThrow("File not found: reports/missing.pdf");
  });

  it("refuses missing files reached through external folder links and dangling file links", async () => {
    const root = workspace();
    const outside = workspace();
    symlinkSync(outside, join(root, "external"));
    symlinkSync(join(outside, "missing.pdf"), join(root, "dangling.pdf"));
    await expect(workspacePath(root, join(root, "external/deep/missing.pdf"))).rejects.toThrow(OUTSIDE);
    await expect(workspacePath(root, join(root, "dangling.pdf"))).rejects.toThrow(OUTSIDE);
  });

  it("answers through the daemon handler with a path the reader opens", async () => {
    const root = workspaceWithFixtures("statement.pdf");
    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
    contribute({ registerSettings: () => ({ read: async () => null, subscribe: () => () => {} }), on: () => () => {}, handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never);
    const paseo = { workspaces: { list: async () => ({ entries: [{ id: "ws", workspaceDirectory: root }], pageInfo: { hasMore: false } }) } };
    const located = docLocateRpc.output.parse(await handlers.get("doc.locate")!(docLocateRpc.input.parse({ workspaceId: "ws", absolutePath: join(root, "statement.pdf") }), { paseo }));
    expect(located).toEqual({ path: "statement.pdf" });
    await expect(openDocument({ root, path: located.path })).resolves.toMatchObject({ kind: "pdf" });
    await expect(handlers.get("doc.locate")!({ workspaceId: "ws", absolutePath: "/etc/hosts" }, { paseo })).rejects.toThrow(OUTSIDE);
  });
});

describe("doc.open: a file tab opens by its absolute path in one call", () => {
  function daemon(root: string) {
    const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
    contribute({ registerSettings: () => ({ read: async () => null, subscribe: () => () => {} }), on: () => () => {}, handle: (contract: { name: string }, handler: never) => handlers.set(contract.name, handler) } as never);
    const list = vi.fn(async () => ({ entries: [{ id: "ws", workspaceDirectory: root }], pageInfo: { hasMore: false } }));
    const call = (name: string, input: unknown) => handlers.get(name)!(input, { paseo: { workspaces: { list } } });
    const open = async (input: object) => docOpenRpc.output.parse(await call("doc.open", docOpenRpc.input.parse({ workspaceId: "ws", ...input })));
    return { call, open, list };
  }

  it("answers with the workspace path, every page's size and the saved position", async () => {
    const root = workspaceWithFixtures("statement.pdf");
    const { call, open, list } = daemon(root);
    const first = await open({ absolutePath: join(root, "statement.pdf") });
    expect(first).toMatchObject({ kind: "pdf", path: "statement.pdf", pageCount: 3, saved: null });
    if (first.kind !== "pdf") throw new Error("expected a PDF");
    expect(first.pageSizes).toEqual([{ count: 3, width: 595.2, height: 841.92 }]);

    const position = { type: "page", index: 2, zoom: 1.5, text: false };
    expect(await call("viewer-state.write", viewerStateWriteRpc.input.parse({ workspaceId: "ws", path: "statement.pdf", position, updatedAt: 200 }))).toEqual({ saved: true });
    expect(await call("viewer-state.write", viewerStateWriteRpc.input.parse({ workspaceId: "ws", path: "statement.pdf", position: null, updatedAt: 199 }))).toEqual({ saved: false });
    expect((await open({ absolutePath: join(root, "statement.pdf") })).saved).toEqual({ position, updatedAt: 200 });
    // By workspace path, as every other screen opens it, the answer is the same.
    expect(await open({ path: "statement.pdf" })).toMatchObject({ path: "statement.pdf", revision: first.revision, saved: { position } });
    // The calls above came within seconds of each other, so they shared one lookup of the workspace.
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("refuses an absolute path outside the workspace, through a link or not", async () => {
    const root = workspaceWithFixtures("statement.pdf");
    const outside = workspaceWithFixtures("statement.pdf");
    symlinkSync(join(outside, "statement.pdf"), join(root, "linked.pdf"));
    const { open } = daemon(root);
    await expect(open({ absolutePath: join(outside, "statement.pdf") })).rejects.toThrow(OUTSIDE);
    await expect(open({ absolutePath: join(root, "linked.pdf") })).rejects.toThrow(OUTSIDE);
    await expect(open({ absolutePath: `${root}/../${basename(outside)}/statement.pdf` })).rejects.toThrow(OUTSIDE);
    await expect(open({ absolutePath: join(root, "missing.pdf") })).rejects.toThrow("File not found: missing.pdf");
    expect(() => docOpenRpc.input.parse({ workspaceId: "ws" })).toThrow();
  });
});
