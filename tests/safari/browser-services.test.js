import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData, triggerStorageChange } from '../setup.js';
import { SYNC_DOC_KEYS, getFavoritesRemoteShardKey } from '../../scripts/platform/storage-model.js';

describe('browserServices.search.execute', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('opens the configured engine URL in the current tab', async () => {
        const assign = vi.fn();
        delete window.location;
        window.location = { assign };

        const { browserServices } = await import('../../scripts/platform/browser-services.js');

        await browserServices.search.execute({
            query: 'safari extension',
            engineKey: 'duckduckgo',
            openInNewTab: false,
            engineMap: {
                google: { searchUrl: 'https://google.com/search?q=' },
                duckduckgo: { searchUrl: 'https://duckduckgo.com/?q=' }
            }
        });

        expect(assign).toHaveBeenCalledWith('https://duckduckgo.com/?q=safari%20extension');
    });

    it('falls back to the default engine when engineKey is default', async () => {
        const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
        const { browserServices } = await import('../../scripts/platform/browser-services.js');

        await browserServices.search.execute({
            query: 'aura tab',
            engineKey: 'default',
            openInNewTab: true,
            engineMap: {
                google: { searchUrl: 'https://google.com/search?q=' }
            }
        });

        expect(openSpy).toHaveBeenCalledWith('https://google.com/search?q=aura%20tab', '_blank', 'noopener');
    });
});

describe('browserServices.favicon', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('rejects oversized page responses before reading the body', async () => {
        const arrayBuffer = vi.fn();
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            status: 200,
            url: 'https://example.com/',
            headers: new Headers({
                'content-type': 'text/html',
                'content-length': String(512 * 1024 + 1)
            }),
            arrayBuffer
        })));
        const { browserServices } = await import('../../scripts/platform/browser-services.js');

        await expect(browserServices.favicon.fetchPage('https://example.com/')).rejects.toThrow(
            'favicon_resource_too_large'
        );
        expect(arrayBuffer).not.toHaveBeenCalled();
    });

    it('rejects non-image responses from icon URLs', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('<html></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' }
        })));
        const { browserServices } = await import('../../scripts/platform/browser-services.js');

        await expect(browserServices.favicon.fetchImage('https://example.com/icon.png')).rejects.toThrow(
            'favicon_resource_invalid_content_type'
        );
    });
});

describe('browserServices.storage.addChangeListener', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('keeps cloud api keys when translating an app settings doc change', async () => {
        setStorageData({
            backgroundSettings: {
                type: 'unsplash',
                frequency: 'tabs',
                texture: { type: 'none' },
                apiKeys: {
                    unsplash: 'unsplash-secret',
                    pixabay: 'pixabay-secret'
                }
            }
        }, 'sync');

        const { browserServices } = await import('../../scripts/platform/browser-services.js');
        const events = [];
        browserServices.storage.addChangeListener((changes, areaName) => {
            events.push({ changes, areaName });
        });

        const oldAppSettings = structuredClone(chrome.storage.sync._data[SYNC_DOC_KEYS.appSettings]);
        const newAppSettings = {
            ...oldAppSettings,
            backgroundSettings: {
                ...oldAppSettings.backgroundSettings,
                frequency: 'day'
            }
        };
        chrome.storage.sync._data[SYNC_DOC_KEYS.appSettings] = newAppSettings;

        triggerStorageChange({
            [SYNC_DOC_KEYS.appSettings]: {
                oldValue: oldAppSettings,
                newValue: newAppSettings
            }
        }, 'sync');

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(events).toHaveLength(1);
        expect(events[0].areaName).toBe('sync');
        expect(events[0].changes.backgroundSettings.newValue).toMatchObject({
            type: 'unsplash',
            frequency: 'day',
            apiKeys: {
                unsplash: 'unsplash-secret',
                pixabay: 'pixabay-secret'
            }
        });
    });

    it('removes every wrapper when the same storage listener is registered more than once', async () => {
        const { browserServices } = await import('../../scripts/platform/browser-services.js');
        const listener = vi.fn();

        browserServices.storage.addChangeListener(listener);
        browserServices.storage.addChangeListener(listener);

        expect(chrome.storage.onChanged._listeners).toHaveLength(2);

        browserServices.storage.removeChangeListener(listener);

        expect(chrome.storage.onChanged._listeners).toHaveLength(0);

        triggerStorageChange({
            unmanagedKey: {
                oldValue: false,
                newValue: true
            }
        }, 'sync');

        expect(listener).not.toHaveBeenCalled();
    });

    it('drops stale remote favorite shard synthesis when a newer change wins', async () => {
        vi.resetModules();
        const shardKey = getFavoritesRemoteShardKey(0);
        const originalGet = chrome.storage.sync.get.getMockImplementation();
        let releaseFirstShardRead;
        let shardReadCount = 0;

        vi.spyOn(chrome.storage.sync, 'get').mockImplementation(async (keys) => {
            const isFavoriteShardRead = Boolean(
                keys &&
                typeof keys === 'object' &&
                Object.hasOwn(keys, shardKey)
            );
            if (isFavoriteShardRead) {
                shardReadCount += 1;
                if (shardReadCount === 1) {
                    await new Promise((resolve) => {
                        releaseFirstShardRead = resolve;
                    });
                }
            }
            return originalGet(keys);
        });

        const { browserServices } = await import('../../scripts/platform/browser-services.js');
        const listener = vi.fn();
        browserServices.storage.addChangeListener(listener);

        const firstShard = {
            remote_1: {
                id: 'remote_1',
                kind: 'remote',
                provider: 'bing',
                favoritedAt: '2026-06-04T00:00:00.000Z'
            }
        };
        const secondShard = {
            remote_2: {
                id: 'remote_2',
                kind: 'remote',
                provider: 'bing',
                favoritedAt: '2026-06-04T01:00:00.000Z'
            }
        };

        chrome.storage.sync._data[shardKey] = firstShard;
        triggerStorageChange({
            [shardKey]: {
                oldValue: {},
                newValue: firstShard
            }
        }, 'sync');

        while (!releaseFirstShardRead) {
            await Promise.resolve();
        }

        chrome.storage.sync._data[shardKey] = secondShard;
        triggerStorageChange({
            [shardKey]: {
                oldValue: firstShard,
                newValue: secondShard
            }
        }, 'sync');

        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener).toHaveBeenCalledTimes(1);
        expect(Object.keys(listener.mock.calls[0][0].libraryItems.newValue)).toEqual(['remote_2']);

        releaseFirstShardRead();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(listener).toHaveBeenCalledTimes(1);
    });
});
