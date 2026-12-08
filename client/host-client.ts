import type { PluginClientContext, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { HostPlayAudio } from "./media";

let hostClient: PluginClientContext | null = null;

export function setHostClient(client: PluginClientContext | null): void {
  hostClient = client;
}

// playAudio arrived in Paseo after 0.11.2, so look it up at runtime instead of requiring it.
export function getPlayAudio(): HostPlayAudio | null {
  const play = (hostClient as unknown as { playAudio?: HostPlayAudio } | null)?.playAudio;
  return typeof play === "function" ? play.bind(hostClient) : null;
}

export function openHostScreen(input: PluginOpenScreenInput): void {
  hostClient?.openScreen(input);
}

// Paseo's openFile, typed here because the SDK the plugin builds against (0.16.0) predates it.
export interface HostOpenFileInput {
  workspaceId: string;
  path: string;
  lineStart?: number;
  serverId?: string;
}
export type HostOpenFile = (input: HostOpenFileInput) => void;

// COMPAT(viewerOpenFile): openFile opens a document in a Paseo file tab, like a Files-tree click; it is on
// the client, command contexts and screen and panel `navigation` in fork builds from 2026-11-16, and on no
// published Paseo yet. Hosts without it keep the viewer's own routing (Documents in place or in the
// explorer, the document screen). Remove the fallback once the manifest requires a Paseo whose SDK has openFile.
export function openFileOf(holder: unknown): HostOpenFile | null {
  const open = (holder as { openFile?: unknown } | null | undefined)?.openFile;
  return typeof open === "function" ? (open as HostOpenFile).bind(holder) : null;
}

interface StorageEntry {
  readonly value: JsonValue;
  readonly revision: string;
}

export interface PluginStorageTransactionLike {
  get(key: string): StorageEntry | null;
  set(key: string, value: JsonValue): void;
  remove(key: string): void;
}

export interface PluginStorageLike {
  get(key: string): Promise<StorageEntry | null>;
  transaction<T>(keys: readonly string[], mutate: (tx: PluginStorageTransactionLike) => T): Promise<T>;
  subscribe(listener: (change: { keys: readonly string[]; origin: "local" | "external" }) => void): () => void;
}

type HostStatus = "idle" | "connecting" | "online" | "offline" | "error";

export interface PluginHostLike {
  readonly id: string;
  getStatus(): HostStatus;
  subscribeStatus(listener: (status: HostStatus) => void): () => void;
}

// COMPAT(pluginClientStorage): optional until the minimum SDK exposes device-local plugin storage.
export function storageOf(client: unknown): PluginStorageLike | null {
  const storage = (client as { storage?: Partial<PluginStorageLike> } | null | undefined)?.storage;
  return typeof storage?.get === "function" && typeof storage.transaction === "function" &&
    typeof storage.subscribe === "function" ? storage as PluginStorageLike : null;
}

// COMPAT(pluginClientHost): older hosts rely on RPC results to detect disconnection.
export function hostOf(client: unknown): PluginHostLike | null {
  const host = (client as { host?: Partial<PluginHostLike> } | null | undefined)?.host;
  return typeof host?.id === "string" && typeof host.getStatus === "function" &&
    typeof host.subscribeStatus === "function" ? host as PluginHostLike : null;
}

// The app either has openFile or not, whichever host a plugin client belongs to, so any client answers.
// Calls go through the opener of the host that owns the workspace (the client or the surface's
// navigation), not through this one.
export function hostOpensFiles(): boolean {
  return openFileOf(hostClient) !== null;
}
