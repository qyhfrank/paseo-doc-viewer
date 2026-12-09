import { z } from "zod";
import type { PluginHostLike, PluginStorageLike } from "../client/host-client";

export function storageNamespace() {
  type Entry = NonNullable<Awaited<ReturnType<PluginStorageLike["get"]>>>;
  type Listener = Parameters<PluginStorageLike["subscribe"]>[0];
  const data = new Map<string, Entry>();
  const listeners = new Map<Listener, PluginStorageLike>();
  let queue = Promise.resolve();
  return {
    open(): PluginStorageLike {
      const handle: PluginStorageLike = {
        async get(key) {
          await queue;
          return structuredClone(data.get(key) ?? null);
        },
        transaction(keys, mutate) {
          const result = queue.then(() => {
            const checked = (key: string) => {
              if (!keys.includes(key)) throw new Error(`Undeclared storage key: ${key}`);
              return key;
            };
            const writes = new Map<string, Entry | null>();
            const value = mutate({
              get: (key) => structuredClone(writes.has(checked(key)) ? writes.get(key)! : data.get(key) ?? null),
              set(key, input) {
                const value = z.json().parse(input);
                if (Buffer.byteLength(key + JSON.stringify(value)) > 1_048_576) throw new Error("quota");
                writes.set(checked(key), { value, revision: crypto.randomUUID() });
              },
              remove: (key) => { writes.set(checked(key), null); },
            });
            for (const [key, entry] of writes) {
              if (entry) data.set(key, entry);
              else data.delete(key);
            }
            if (writes.size) {
              for (const [listener, origin] of listeners) {
                listener({ keys: [...writes.keys()], origin: origin === handle ? "local" : "external" });
              }
            }
            return value;
          });
          queue = result.then(() => {}, () => {});
          return result;
        },
        subscribe(listener) {
          listeners.set(listener, handle);
          return () => { listeners.delete(listener); };
        },
      };
      return handle;
    },
  };
}

export function hostConnection(initial: ReturnType<PluginHostLike["getStatus"]> = "online", id = "host") {
  type Status = ReturnType<PluginHostLike["getStatus"]>;
  let status = initial;
  const listeners = new Set<(status: Status) => void>();
  const host: PluginHostLike = {
    id,
    getStatus: () => status,
    subscribeStatus(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { host, set(statusValue: Status) {
    status = statusValue;
    for (const listener of listeners) listener(status);
  } };
}
