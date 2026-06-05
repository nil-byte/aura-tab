import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    LOCAL_DOC_KEYS,
    getFavoritesRemoteShardKey
} from '../scripts/platform/storage-model.js';
import { resetMocks, triggerStorageChange } from './setup.js';

describe('StorageListenerManager singleton bus', () => {
    beforeEach(() => {
        resetMocks();
    });

    it('registers only one chrome.storage.onChanged listener across instances', async () => {
        vi.resetModules();
        const { StorageListenerManager } = await import('../scripts/platform/lifecycle.js');

        const managerA = new StorageListenerManager();
        const managerB = new StorageListenerManager();
        const managerC = new StorageListenerManager();

        const handlerA = vi.fn();
        const handlerB = vi.fn();
        managerA.register('a', handlerA);
        managerB.register('b', handlerB);

        expect(chrome.storage.onChanged.addListener).toHaveBeenCalledTimes(1);
        expect(chrome.storage.onChanged._listeners).toHaveLength(1);

        triggerStorageChange({
            libraryItems: {
                oldValue: {},
                newValue: { id_1: { id: 'id_1' } }
            }
        }, 'local');

        await Promise.resolve();
        await Promise.resolve();

        expect(handlerA).toHaveBeenCalledTimes(1);
        expect(handlerB).toHaveBeenCalledTimes(1);

        managerA.destroy();
        managerB.destroy();
        expect(chrome.storage.onChanged.removeListener).toHaveBeenCalledTimes(0);
        expect(chrome.storage.onChanged._listeners).toHaveLength(1);

        managerC.destroy();
        expect(chrome.storage.onChanged.removeListener).toHaveBeenCalledTimes(1);
        expect(chrome.storage.onChanged._listeners).toHaveLength(0);
    });

    it('merges synced remote favorites into local libraryItems change payloads', async () => {
        vi.resetModules();
        const { browserServices } = await import('../scripts/platform/browser-services.js');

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

        const handler = vi.fn();
        browserServices.storage.addChangeListener(handler);

        triggerStorageChange(
            {
                [LOCAL_DOC_KEYS.localMediaState]: {
                    oldValue: {
                        backgroundFiles: {},
                        libraryItems: {},
                        libraryItemsWriteId: null,
                        currentLocalFileId: null
                    },
                    newValue: {
                        backgroundFiles: {},
                        libraryItems: {
                            local_favorite_1: {
                                id: 'local_favorite_1',
                                kind: 'local',
                                provider: 'files',
                                localFileId: 'local_favorite_1',
                                favoritedAt: '2026-06-04T01:00:00.000Z',
                                downloadState: 'ready'
                            }
                        },
                        libraryItemsWriteId: 'write-1',
                        currentLocalFileId: null
                    }
                }
            },
            'local'
        );

        await Promise.resolve();
        await Promise.resolve();

        expect(handler).toHaveBeenCalledTimes(1);
        const [changes, areaName] = handler.mock.calls[0];
        expect(areaName).toBe('local');
        expect(Object.keys(changes.libraryItems.newValue).sort()).toEqual([
            'local_favorite_1',
            'remote_sync_1'
        ]);
    });
});
