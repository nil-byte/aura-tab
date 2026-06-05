import { describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';
import { LOCAL_DOC_KEYS } from '../scripts/platform/storage-model.js';

describe('Background whenReady local files init gating', () => {
    it('should wait for local files metadata init before resolving readiness', async () => {
        vi.resetModules();

        setStorageData({
            backgroundSettings: {
                type: 'color',
                color: '#101010',
                frequency: 'never',
                texture: { type: 'none' },
                apiKeys: {}
            }
        }, 'sync');

        const originalLocalGet = chrome.storage.local.get.bind(chrome.storage.local);
        let releaseLocalMediaGet;
        const localMediaGate = new Promise((resolve) => {
            releaseLocalMediaGet = resolve;
        });

        const localGetSpy = vi
            .spyOn(chrome.storage.local, 'get')
            .mockImplementation(async (keys) => {
                if (
                    keys &&
                    typeof keys === 'object' &&
                    !Array.isArray(keys) &&
                    Reflect.has(keys, LOCAL_DOC_KEYS.localMediaState)
                ) {
                    await localMediaGate;
                }
                return originalLocalGet(keys);
            });

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        const loadBackgroundSpy = vi
            .spyOn(backgroundSystem, 'loadBackground')
            .mockResolvedValue(undefined);

        let initResolved = false;
        const initPromise = backgroundSystem.init().then(() => {
            initResolved = true;
        });
        document.dispatchEvent(new Event('DOMContentLoaded'));

        let readyResolved = false;
        const readyPromise = backgroundSystem.whenReady().then(() => {
            readyResolved = true;
        });

        await vi.waitFor(() => {
            expect(localGetSpy).toHaveBeenCalled();
        });

        const askedLocalMediaState = localGetSpy.mock.calls.some(
            ([keys]) => (
                keys &&
                typeof keys === 'object' &&
                !Array.isArray(keys) &&
                Reflect.has(keys, LOCAL_DOC_KEYS.localMediaState)
            )
        );

        expect(askedLocalMediaState).toBe(true);
        expect(initResolved).toBe(false);
        expect(readyResolved).toBe(false);
        expect(backgroundSystem.initialized).toBe(false);
        expect(loadBackgroundSpy).not.toHaveBeenCalled();

        releaseLocalMediaGet();
        await initPromise;
        await readyPromise;

        expect(backgroundSystem.initialized).toBe(true);
        expect(loadBackgroundSpy).toHaveBeenCalledTimes(1);

        loadBackgroundSpy.mockRestore();
        localGetSpy.mockRestore();
        backgroundSystem.destroy();
    });
});
