import { afterEach, expect, it, vi } from 'vitest';
import { IS_SAFARI } from '../scripts/platform/target.js';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it.skipIf(IS_SAFARI)(
    'invalidates another tab’s icon mirror after backup replaces the cache',
    async () => {
        const channels = new Set();
        vi.stubGlobal(
            'BroadcastChannel',
            class {
                constructor(name) {
                    this.name = name;
                    channels.add(this);
                }
                postMessage(data) {
                    for (const peer of channels) {
                        if (peer !== this && peer.name === this.name) {
                            queueMicrotask(() => peer.onmessage?.({ data }));
                        }
                    }
                }
                close() {
                    channels.delete(this);
                }
            }
        );
        const rows = new Map();
        const db = {
            close() {},
            transaction() {
                const tx = {
                    objectStore() {
                        const request = (action) => {
                            const req = {};
                            queueMicrotask(() => {
                                req.result = action();
                                req.onsuccess?.();
                                queueMicrotask(() => tx.oncomplete?.());
                            });
                            return req;
                        };
                        return {
                            get: (key) => request(() => rows.get(key)),
                            put: (entry) => request(() => rows.set(entry.cacheKey, entry)),
                            clear: () => request(() => rows.clear())
                        };
                    }
                };
                return tx;
            }
        };
        vi.stubGlobal('indexedDB', {
            open() {
                const req = { result: db };
                queueMicrotask(() => req.onsuccess());
                return req;
            }
        });
        const { BackupManager } = await import('../scripts/platform/backup-manager.chrome.js');
        const { IconCacheManager, iconCache } = await import('../scripts/platform/icon-cache.js');
        const otherTab = new IconCacheManager();
        try {
            const key = 'site';
            const blob = new Blob(['image bytes'.repeat(6)], { type: 'image/png' });
            expect(await otherTab.set(key, blob, 'old-icon')).toBe(true);
            expect(await otherTab.get(key)).toMatchObject({ sourceUrl: 'old-icon' });
            const backup = new BackupManager();
            vi.spyOn(backup, '_getStagingFile').mockResolvedValue(new Blob(['[]']));
            vi.spyOn(backup, '_openDatabase').mockResolvedValue(db);
            await backup._importIDBFromStaging('iconCache', {}, 'idb/icon-cache');
            expect(rows.size).toBe(0);
            expect(await otherTab.get(key)).toBeNull();
        } finally {
            otherTab.destroy();
            iconCache.destroy();
        }
    }
);
