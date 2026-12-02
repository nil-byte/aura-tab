import { beforeEach, describe, expect, it, vi } from "vitest";

const storageMocks = vi.hoisted(() => ({
  idbRequest: vi.fn(async () => []),
  idbBatch: vi.fn(async (_db, _storeName, run) => {
    const deletedKeys = [];
    run({
      delete(key) {
        deletedKeys.push(key);
      },
    });
    return deletedKeys;
  }),
  idbCursorAll: vi.fn(async () => []),
  idbCursorEach: vi.fn(async () => {}),
}));

vi.mock("../scripts/shared/storage.js", async (importOriginal) => ({
  ...(await importOriginal()),
  idbRequest: storageMocks.idbRequest,
  idbBatch: storageMocks.idbBatch,
  idbCursorAll: storageMocks.idbCursorAll,
  idbCursorEach: storageMocks.idbCursorEach,
}));

describe("icon-cache store cleanup", () => {
  beforeEach(() => {
    vi.resetModules();
    storageMocks.idbRequest.mockReset();
    storageMocks.idbBatch.mockReset();
    storageMocks.idbCursorAll.mockReset();
    storageMocks.idbCursorEach.mockReset();
    storageMocks.idbRequest.mockResolvedValue([]);
    storageMocks.idbBatch.mockImplementation(async (_db, _storeName, run) => {
      const deletedKeys = [];
      run({
        delete(key) {
          deletedKeys.push(key);
        },
      });
      return deletedKeys;
    });
    storageMocks.idbCursorAll.mockResolvedValue([]);
    storageMocks.idbCursorEach.mockResolvedValue(undefined);

    globalThis.indexedDB = {
      open: vi.fn(() => {
        const request = {};
        queueMicrotask(() => {
          request.result = {
            objectStoreNames: { contains: () => true },
            transaction: () => ({ objectStore: () => ({}) }),
            close: vi.fn(),
            onclose: null,
            onversionchange: null,
          };
          request.onsuccess?.();
        });
        return request;
      }),
    };
  });

  it("should clean up the previous cache key when an item update changes url or custom icon", async () => {
    vi.useFakeTimers();

    try {
      const { IconCacheManager } = await import("../scripts/platform/icon-cache.js");
      const manager = new IconCacheManager();
      const deleteSpy = vi.spyOn(manager, "delete").mockResolvedValue(true);

      const storeItems = [
        { url: "https://next.example.com", icon: "https://cdn.example.com/new.png" },
      ];
      const store = {
        callback: null,
        subscribe(callback) {
          this.callback = callback;
          return () => {};
        },
        getAllItems() {
          return storeItems;
        },
      };

      manager.subscribeToStore(store);
      store.callback("itemUpdated", {
        previousItem: {
          url: "https://old.example.com",
          icon: "https://cdn.example.com/old.png",
        },
        item: storeItems[0],
      });

      await vi.advanceTimersByTimeAsync(5500);
      await Promise.resolve();

      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should prune orphaned cache entries that are no longer referenced by any quicklink", async () => {
    const { buildIconCacheKey } = await import("../scripts/shared/text.js");
    const { IconCacheManager } = await import("../scripts/platform/icon-cache.js");
    const manager = new IconCacheManager();
    const keepKey = buildIconCacheKey("https://keep.example.com", "");
    storageMocks.idbRequest.mockResolvedValue([keepKey, "orphan-key"]);

    const removedCount = await manager.pruneUnreferencedQuicklinkIcons({
      getAllItems() {
        return [{ url: "https://keep.example.com", icon: "" }];
      },
    });

    expect(removedCount).toBe(1);
    expect(storageMocks.idbBatch).toHaveBeenCalledTimes(1);
    const deletedKeys = [];
    const batchRunner = storageMocks.idbBatch.mock.calls[0][2];
    batchRunner({
      delete(key) {
        deletedKeys.push(key);
      },
    });
    expect(deletedKeys).toEqual(["orphan-key"]);
  });
});
