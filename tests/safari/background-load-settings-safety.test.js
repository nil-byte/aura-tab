import { describe, it, expect, vi } from 'vitest';
import { getStorageData, setStorageData } from '../setup.js';
import { DEFAULT_SETTINGS } from '../../scripts/domains/backgrounds/types.js';
import { SYNC_DOC_KEYS } from '../../scripts/platform/storage-model.js';

async function freshBackgroundSystem() {
    vi.resetModules();
    const mod = await import('../../scripts/domains/backgrounds/controller.js');
    return mod.backgroundSystem;
}

describe('Background loadSettings safety', () => {
    it('should persist defaults only when key is truly missing', async () => {
        setStorageData({}, 'sync');

        const backgroundSystem = await freshBackgroundSystem();
        await backgroundSystem.loadSettings();

        const persisted = getStorageData('sync');
        expect(persisted.backgroundSettings).toBeTruthy();
        expect(persisted.backgroundSettings.type).toBe(DEFAULT_SETTINGS.type);

        backgroundSystem.destroy();
    });

    it('should not overwrite existing settings when sync read fails', async () => {
        const existing = {
            type: 'color',
            color: '#112233',
            texture: { type: 'none' },
            apiKeys: {}
        };
        setStorageData({ backgroundSettings: existing }, 'sync');

        const backgroundSystem = await freshBackgroundSystem();
        const originalGet = chrome.storage.sync.get.getMockImplementation();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const getSpy = vi.spyOn(chrome.storage.sync, 'get').mockImplementation(async (keys) => {
            if (
                keys &&
                typeof keys === 'object' &&
                !Array.isArray(keys) &&
                Reflect.has(keys, SYNC_DOC_KEYS.appSettings)
            ) {
                throw new Error('temporary sync read failure');
            }
            return originalGet(keys);
        });
        const setSpy = vi.spyOn(chrome.storage.sync, 'set');

        await backgroundSystem.loadSettings();

        const persisted = getStorageData('sync');
        expect(persisted.backgroundSettings).toMatchObject(existing);
        expect(setSpy).not.toHaveBeenCalled();
        expect(backgroundSystem.settings.type).toBe(DEFAULT_SETTINGS.type);
        expect(errorSpy).toHaveBeenCalledWith(
            '[Background] Failed to read sync backgroundSettings:',
            expect.any(Error)
        );

        errorSpy.mockRestore();
        getSpy.mockRestore();
        setSpy.mockRestore();
        backgroundSystem.destroy();
    });

    it('coalesces rapid background state saves to the latest value', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-06-09T00:00:00.000Z'));

        try {
            setStorageData({}, 'local');
            const backgroundSystem = await freshBackgroundSystem();
            chrome.storage.local.set.mockClear();

            backgroundSystem.lastChange = 'first-change';
            await backgroundSystem._saveBackgroundState({
                format: 'image',
                id: 'bg-1',
                urls: {
                    full: 'https://example.com/one-full.jpg',
                    small: 'https://example.com/one-small.jpg'
                },
                color: '#111111'
            });

            backgroundSystem.lastChange = 'second-change';
            await backgroundSystem._saveBackgroundState({
                format: 'image',
                id: 'bg-2',
                urls: {
                    full: 'https://example.com/two-full.jpg',
                    small: 'https://example.com/two-small.jpg'
                },
                color: '#222222'
            });

            expect(chrome.storage.local.set).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(100);

            expect(chrome.storage.local.set).toHaveBeenCalledTimes(2);
            expect(getStorageData('local').currentBackground.id).toBe('bg-2');
            expect(getStorageData('local').lastBackgroundChange).toBe('second-change');

            backgroundSystem.destroy();
        } finally {
            vi.useRealTimers();
        }
    });

    it('ignores a stale hydrated background after a newer storage change', async () => {
        const backgroundSystem = await freshBackgroundSystem();
        backgroundSystem.settings = { ...backgroundSystem.settings, type: 'files' };
        let resolveFirstHydration;
        vi.spyOn(backgroundSystem, '_hydrateStoredBackground').mockImplementation((stored) => {
            if (stored.id === 'first') {
                return new Promise((resolve) => {
                    resolveFirstHydration = resolve;
                });
            }
            return Promise.resolve(stored);
        });
        const applySpy = vi.spyOn(backgroundSystem, '_applyBackgroundInternal').mockResolvedValue();

        const firstChange = backgroundSystem._handleLocalStorageChange({
            currentBackground: { newValue: { id: 'first', urls: { full: 'blob:first' } } }
        });
        const latestChange = backgroundSystem._handleLocalStorageChange({
            currentBackground: { newValue: { id: 'latest', urls: { full: 'blob:latest' } } }
        });
        await latestChange;
        resolveFirstHydration({ id: 'first', urls: { full: 'blob:first' } });
        await firstChange;

        expect(backgroundSystem.currentBackground.id).toBe('latest');
        expect(applySpy).toHaveBeenCalledTimes(1);
        expect(applySpy.mock.calls[0][0].id).toBe('latest');

        backgroundSystem.destroy();
    });

    it('re-resolves default background URLs for legacy lowercase paths and file markers', async () => {
        const backgroundSystem = await freshBackgroundSystem();
        const expectedUrl = 'chrome-extension://mock-extension-id/assets/backgrounds/Background1.jpg';

        const fromLegacyUrl = await backgroundSystem._hydrateStoredBackground({
            id: 'default',
            format: 'image',
            urls: {
                full: 'safari-web-extension://legacy-id/assets/backgrounds/background1.jpg',
                small: 'safari-web-extension://legacy-id/assets/backgrounds/background1.jpg'
            }
        });
        expect(fromLegacyUrl.urls.full).toBe(expectedUrl);
        expect(fromLegacyUrl.urls.small).toBe(expectedUrl);

        const fromLegacyFile = await backgroundSystem._hydrateStoredBackground({
            id: 'default',
            file: { name: 'System Default' }
        });
        expect(fromLegacyFile.urls.full).toBe(expectedUrl);
        expect(fromLegacyFile.urls.small).toBe(expectedUrl);

        backgroundSystem.destroy();
    });
});
