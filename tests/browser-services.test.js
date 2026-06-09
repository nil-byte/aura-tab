import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData, triggerStorageChange } from './setup.js';
import { SYNC_DOC_KEYS } from '../scripts/platform/storage-model.js';

describe('browserServices.search.execute', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('opens the configured engine URL in the current tab', async () => {
        const assign = vi.fn();
        delete window.location;
        window.location = { assign };

        const { browserServices } = await import('../scripts/platform/browser-services.js');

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
        const { browserServices } = await import('../scripts/platform/browser-services.js');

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

        const { browserServices } = await import('../scripts/platform/browser-services.js');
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
        const { browserServices } = await import('../scripts/platform/browser-services.js');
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
});
