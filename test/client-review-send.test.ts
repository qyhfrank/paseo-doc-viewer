import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createReviewDrafts, pageImageKey, reviewScope } from "../client/review-draft";
import { formatReview } from "../client/review-message";
import { defaultRecipient, recipientStatusLabel, reviewRecipients, selectedRecipientId, sendReview, submitReview, type RecipientAgent, type ReviewAgents } from "../client/review-send";

import { storageNamespace } from "./fake-plugin-client";

const agent = (id: string, overrides: Partial<RecipientAgent> = {}): RecipientAgent => ({
  id,
  workspaceId: "ws",
  provider: "claude",
  title: `Agent ${id}`,
  status: "idle",
  updatedAt: "2026-10-17T10:00:00.000Z",
  pendingPermissions: [],
  ...overrides,
});

function fakeAgents(snapshot: RecipientAgent | null, send: ReturnType<ReviewAgents["ref"]>["send"] = async () => {}) {
  const refresh = vi.fn(async () => (snapshot ? { agent: snapshot, project: null } : null));
  const sendMessage = vi.fn(send);
  return { agents: { ref: vi.fn((_agentId: string) => ({ refresh, send: sendMessage })) }, refresh, send: sendMessage };
}

const messageId = "review-123";
const message = { text: "Review notes", images: [{ data: "AAAA", mimeType: "image/png" }] };

describe("review recipients", () => {
  it("preselects the most recently active idle agent, never a busy, failed or unloaded one", () => {
    const pick = (agents: RecipientAgent[]) => defaultRecipient(reviewRecipients(agents, "ws"))?.id;
    expect(pick([
      agent("old", { updatedAt: "2026-10-17T09:00:00.000Z" }),
      agent("new", { updatedAt: "2026-10-17T11:00:00.000Z" }),
      agent("busy", { status: "running", updatedAt: "2026-10-17T12:00:00.000Z" }),
    ])).toBe("new");
    expect(pick([agent("failed", { status: "error" }), agent("closed", { status: "closed" }), agent("asking", { pendingPermissions: [{}] })])).toBeUndefined();
    expect(pick([])).toBeUndefined();
  });

  it("keeps the preselected agent selected while it is listed, also once it turns busy", () => {
    const listed = (agents: RecipientAgent[]) => reviewRecipients(agents, "ws");
    const docs = (overrides: Partial<RecipientAgent> = {}) => agent("docs", { updatedAt: "2026-10-17T11:00:00.000Z", ...overrides });
    expect(selectedRecipientId(listed([docs(), agent("other")]), null, null)).toBe("docs");
    const docsBusy = listed([docs({ status: "running" }), agent("other")]);
    expect(selectedRecipientId(docsBusy, null, "docs")).toBe("docs");
    expect(selectedRecipientId(listed([docs({ status: "running" })]), null, "docs")).toBe("docs");
    // The reviewer's pick wins, and an agent that left the list gives way to the default.
    expect(selectedRecipientId(docsBusy, "other", "docs")).toBe("other");
    expect(selectedRecipientId(listed([agent("other")]), null, "docs")).toBe("other");
    expect(selectedRecipientId(listed([docs({ archivedAt: "2026-10-17T12:00:00.000Z" })]), null, "docs")).toBeNull();
  });

  it("lists this workspace's unarchived agents, ready ones first and most recent first", () => {
    const recipients = reviewRecipients(
      [
        agent("busy", { status: "running", updatedAt: "2026-10-17T12:00:00.000Z" }),
        agent("old", { updatedAt: "2026-10-17T08:00:00.000Z" }),
        agent("other", { workspaceId: "ws-2" }),
        agent("closed", { status: "closed", updatedAt: "2026-10-17T07:00:00.000Z" }),
        agent("archived", { archivedAt: "2026-10-17T09:00:00.000Z" }),
        agent("failed", { status: "error", updatedAt: "2026-10-17T11:00:00.000Z" }),
        agent("asking", { pendingPermissions: [{}] }),
        agent("new"),
      ],
      "ws",
    );
    expect(recipients.map((each) => [each.id, each.ready])).toEqual([
      ["failed", true],
      ["new", true],
      ["old", true],
      ["closed", true],
      ["busy", false],
      ["asking", false],
    ]);
  });

  it("labels why an agent cannot take the review now", () => {
    expect(recipientStatusLabel(agent("a"))).toBe("Idle");
    expect(recipientStatusLabel(agent("a", { status: "running" }))).toBe("Busy");
    expect(recipientStatusLabel(agent("a", { pendingPermissions: [{}] }))).toBe("Waiting for permission");
    expect(recipientStatusLabel(agent("a", { status: "initializing" }))).toBe("Starting");
    expect(recipientStatusLabel(agent("a", { status: "error" }))).toBe("Last turn failed");
    expect(recipientStatusLabel(agent("a", { status: "closed" }))).toBe("Inactive");
  });
});

describe("send review", () => {
  it("sends text and images to an idle agent without the interrupt default", async () => {
    const fake = fakeAgents(agent("a"));
    await expect(sendReview(fake.agents, "a", message, messageId)).resolves.toEqual({ status: "sent" });
    expect(fake.agents.ref).toHaveBeenCalledWith("a");
    expect(fake.send).toHaveBeenCalledWith("Review notes", { messageId, activeTurnBehavior: "steer", images: message.images });
  });

  it("omits images when none are attached", async () => {
    const fake = fakeAgents(agent("a"));
    await sendReview(fake.agents, "a", { text: "Plain", images: [] }, messageId);
    expect(fake.send).toHaveBeenCalledWith("Plain", { messageId, activeTurnBehavior: "steer" });
  });

  it("checks the agent again at submission and does not send to one that became busy", async () => {
    const fake = fakeAgents(agent("a", { status: "running" }));
    await expect(sendReview(fake.agents, "a", message, messageId)).resolves.toEqual({ status: "busy", label: "Busy" });
    expect(fake.refresh).toHaveBeenCalled();
    expect(fake.send).not.toHaveBeenCalled();
  });

  it("reports an agent that no longer exists or was archived", async () => {
    expect(await sendReview(fakeAgents(null).agents, "a", message, messageId)).toEqual({ status: "missing" });
    const archived = fakeAgents(agent("a", { archivedAt: "2026-10-17T09:00:00.000Z" }));
    expect(await sendReview(archived.agents, "a", message, messageId)).toEqual({ status: "missing" });
    expect(archived.send).not.toHaveBeenCalled();
  });

  it("lets a rejected send fail so the caller keeps the draft", async () => {
    const fake = fakeAgents(agent("a"), async () => { throw new Error("sendAgentMessage rejected"); });
    await expect(sendReview(fake.agents, "a", message, messageId)).rejects.toThrow("sendAgentMessage rejected");
  });
});

describe("submit review", () => {
  const note = { id: "note-1", path: "report.pdf", revision: "r1", page: 0, text: "Check legend" };
  const image = { mimeType: "image/png" as const, data: "AAAA", width: 4, height: 4 };
  const key = pageImageKey(note);

  it("keeps a note and its image added after the preview was formatted", async () => {
    const drafts = createReviewDrafts();
    const scope = reviewScope("host", "ws");
    const included = drafts.addNote(scope, note)!;
    drafts.attachImage(scope, key, image);
    const preview = formatReview(drafts.get(scope), () => "r1");

    const later = drafts.addNote(scope, { ...note, page: 1, text: "Check the scale" })!;
    const laterKey = pageImageKey(later);
    const laterImage = { ...image, data: "AAAB" };
    drafts.attachImage(scope, laterKey, laterImage);
    const setSendAttempt = vi.spyOn(drafts, "setSendAttempt");
    const { agents, send } = fakeAgents(agent("a"));

    await expect(submitReview(drafts, scope, agents, "a", preview)).resolves.toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledExactlyOnceWith(preview.text, {
      messageId: expect.any(String), activeTurnBehavior: "steer", images: [{ data: image.data, mimeType: image.mimeType }],
    });
    expect(drafts.get(scope)).toEqual({ notes: [later], images: { [laterKey]: laterImage } });
    expect(setSendAttempt).toHaveBeenCalledWith(scope, expect.objectContaining({
      noteIds: [included.id], noteTexts: [included.text], pageKeys: [key], images: [image],
    }));
  });

  it.each([
    ["after an error", "busy"],
    ["after a reload", "busy"],
    ["after a reload", "missing"],
  ] as const)("keeps an uncertain send %s when the recipient is %s", async (when, status) => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const scope = reviewScope("host", "ws");
    const namespace = storageNamespace();
    const storage = namespace.open();
    const attemptKey = "review/v1/send/ws";
    const newDrafts = () => {
      const drafts = createReviewDrafts();
      drafts.bindStorage("host", namespace.open());
      return drafts;
    };
    const first = newDrafts();
    await vi.waitFor(() => expect(first.hydrated(scope)).toBe(true));
    const added = first.addNote(scope, note)!;
    first.attachImage(scope, key, image);

    const deliveries = new Map<string, unknown>();
    const { agents, refresh, send } = fakeAgents(agent("a"), async (text, options) => {
      expect((await storage.get(attemptKey))?.value).toMatchObject({ messageId: options.messageId });
      const payload = { text, options };
      if (deliveries.has(options.messageId)) {
        expect(payload).toEqual(deliveries.get(options.messageId));
        return;
      }
      deliveries.set(options.messageId, payload);
      throw new Error("Lost ACK");
    });
    const original = formatReview(first.get(scope), () => "r1", () => "Original pin");
    await expect(submitReview(first, scope, agents, "a", original)).rejects.toThrow("Lost ACK");
    const attempt = first.view(scope).sendAttempt!;
    expect(attempt.messageId).toMatch(/^review-[0-9a-f]{24}$/);
    expect(send).toHaveBeenCalledWith(original.text, {
      messageId: attempt.messageId, activeTurnBehavior: "steer", images: [{ data: image.data, mimeType: image.mimeType }],
    });
    const retrying = when === "after a reload" ? newDrafts() : first;
    await vi.waitFor(() => expect(retrying.hydrated(scope)).toBe(true));
    const restored = retrying.view(scope).restoredSend;
    expect(restored).toBe(when === "after a reload");

    refresh.mockResolvedValueOnce(status === "busy" ? { agent: agent("a", { status: "running" }), project: null } : null);
    expect((await submitReview(retrying, scope, agents, "a", original)).status).toBe(status);
    expect(retrying.view(scope)).toMatchObject({ sendAttempt: attempt, restoredSend: restored });
    expect((await storage.get(attemptKey))?.value).toMatchObject({ messageId: attempt.messageId });
    expect(send).toHaveBeenCalledTimes(1);

    retrying.editNote(scope, added.id, "Edited after the first send");
    retrying.detachImage(scope, key);
    const revised = formatReview(retrying.get(scope), () => "r2");
    const next = await submitReview(retrying, scope, agents, "b", revised);
    expect(next.status).toBe("sent");
    expect(agents.ref.mock.calls).toEqual([["a"], ["a"], ["a"]]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(deliveries.size).toBe(1);
    expect(retrying.view(scope).sendAttempt).toBeUndefined();
    expect(retrying.get(scope).notes).toEqual([{ ...added, text: "Edited after the first send" }]);
    expect(await storage.get(attemptKey)).toBeNull();
  });

  it.each(["busy", "missing"] as const)("clears a fresh attempt when the recipient is %s", async (status) => {
    const drafts = createReviewDrafts();
    const scope = reviewScope("host", "ws");
    const added = drafts.addNote(scope, note)!;
    const { agents, send } = fakeAgents(status === "busy" ? agent("a", { status: "running" }) : null);
    expect((await submitReview(drafts, scope, agents, "a", formatReview(drafts.get(scope), () => "r1"))).status).toBe(status);
    expect(send).not.toHaveBeenCalled();
    expect(drafts.view(scope).sendAttempt).toBeUndefined();
    expect(drafts.get(scope).notes).toEqual([added]);
  });

  it("creates a fresh payload after Keep draft clears the uncertain attempt", async () => {
    const drafts = createReviewDrafts();
    const scope = reviewScope("host", "ws");
    const added = drafts.addNote(scope, note)!;
    const { agents } = fakeAgents(agent("a"), async () => { throw new Error("Lost ACK"); });
    await expect(submitReview(drafts, scope, agents, "a", formatReview(drafts.get(scope), () => "r1"))).rejects.toThrow("Lost ACK");
    const original = drafts.view(scope).sendAttempt!;
    await drafts.setSendAttempt(scope);
    drafts.editNote(scope, added.id, "Revised text");

    const next = fakeAgents(agent("b"));
    const revised = formatReview(drafts.get(scope), () => "r1");
    await expect(submitReview(drafts, scope, next.agents, "b", revised)).resolves.toEqual({ status: "sent" });
    expect(next.agents.ref).toHaveBeenCalledWith("b");
    expect(next.send).toHaveBeenCalledWith(revised.text, { messageId: expect.any(String), activeTurnBehavior: "steer" });
    expect(next.send.mock.calls[0]![1].messageId).not.toBe(original.messageId);
  });
});
