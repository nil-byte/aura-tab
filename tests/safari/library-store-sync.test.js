import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_DOC_KEYS, getFavoritesRemoteShardKey } from '../../scripts/platform/storage-model.js';
import { resetMocks, setStorageData } from '../setup.js';

async function freshLibraryStore() {
    vi.resetModules();
    const mod = await import('../../scripts/domains/backgrounds/library-store.js');
    return mod.libraryStore;
}

describe('library-store sync model', () => {
    beforeEach(() => {
        resetMocks();
    });

    it('persists remote favorites into sync shards and reloads them', async () => {
        const store = await freshLibraryStore();
        await store.init({ scheduleDownloads: false });

        const remoteItem = {
            id: 'remote-favorite-1',
            kind: 'remote',
            provider: 'unsplash',
            remote: {
                rawUrl: 'https://images.example.com/full.jpg',
                downloadUrl: 'https://images.example.com/download.jpg',
                smallUrl: 'https://images.example.com/small.jpg',
                thumbParams: 'w=400'
            },
            favoritedAt: '2026-06-04T00:00:00.000Z',
            downloadState: 'pending'
        };

        expect(await store.upsert(remoteItem)).toBe(true);

        const syncShards = Object.entries(chrome.storage.sync._data)
            .filter(([key]) => key.startsWith('sync.favorites.remote.v1.'));
        const storedInShard = syncShards.some(([, shard]) => (
            shard
            && typeof shard === 'object'
            && Object.hasOwn(shard, remoteItem.id)
        ));
        const localLibraryItems =
            chrome.storage.local._data?.[LOCAL_DOC_KEYS.localMediaState]?.libraryItems || {};

        expect(storedInShard).toBe(true);
        expect(localLibraryItems).toEqual({});

        store._initialized = false;
        store._items = new Map();
        await store.init({ scheduleDownloads: false });

        expect(store.get(remoteItem.id)?.remote?.downloadUrl).toBe(remoteItem.remote.downloadUrl);
    });

    it('merges synced remote favorites with local favorites on read', async () => {
        chrome.storage.sync._data[getFavoritesRemoteShardKey(0)] = {
            remote_sync_1: {
                id: 'remote_sync_1',
                kind: 'remote',
                provider: 'bing',
                remote: {
                    rawUrl: 'https://remote.example.com/full.jpg',
                    downloadUrl: 'https://remote.example.com/download.jpg',
                    smallUrl: 'https://remote.example.com/small.jpg',
                    thumbParams: ''
                },
                favoritedAt: '2026-06-04T00:00:00.000Z',
                downloadState: 'ready'
            }
        };
        setStorageData({
            libraryItems: {
                local_favorite_1: {
                    id: 'local_favorite_1',
                    kind: 'local',
                    provider: 'files',
                    localFileId: 'local_favorite_1',
                    favoritedAt: '2026-06-04T01:00:00.000Z',
                    downloadState: 'ready'
                }
            }
        }, 'local');

        const store = await freshLibraryStore();
        await store.init({ scheduleDownloads: false });

        const ids = store.getAll().map((item) => item.id).sort();
        expect(ids).toEqual(['local_favorite_1', 'remote_sync_1']);
    });
});
