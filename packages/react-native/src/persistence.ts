import type { Persistence } from "@viewdat/client";

/** The part of `@react-native-async-storage/async-storage` the adapter uses. The app passes the module, so there is no hard dependency. */
export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
  removeItem(key: string): Promise<unknown>;
  getAllKeys(): Promise<readonly string[]>;
}

/**
 * Persistence over AsyncStorage: `createClient({ persistence: asyncStoragePersistence(AsyncStorage) })`.
 * Reads that fail come back empty; writes reject and the client reports `persist_failed`.
 */
export function asyncStoragePersistence(storage: AsyncStorageLike): Persistence {
  return {
    get: (k) => storage.getItem(k).catch(() => null),
    set: async (k, v) => void (await storage.setItem(k, v)),
    delete: async (k) => void (await storage.removeItem(k).catch(() => {})),
    keys: () =>
      storage.getAllKeys().then(
        (ks) => [...ks],
        () => [],
      ),
  };
}
