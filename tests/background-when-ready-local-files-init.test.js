import { describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { LOCAL_DOC_KEYS } from '../scripts/platform/storage-model.js';

const LOCAL_FILES_STORAGE_KEY = IS_SAFARI ? LOCAL_DOC_KEYS.localMediaState : 'backgroundFiles';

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

        const originalLocalGet = chrome.storage.local.get.getMockImplementation();
        let releaseBackgroundFilesGet;
        const backgroundFilesGate = new Promise((resolve) => {
            releaseBackgroundFilesGet = resolve;
        });

        const localGetSpy = vi
            .spyOn(chrome.storage.local, 'get')
            .mockImplementation(async (keys) => {
                if (
                    keys &&
                    typeof keys === 'object' &&
                    !Array.isArray(keys) &&
                    Reflect.has(keys, LOCAL_FILES_STORAGE_KEY)
                ) {
                    await backgroundFilesGate;
                }
                return originalLocalGet(keys);
            });

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        const loadBackgroundSpy = vi
            .spyOn(backgroundSystem, 'loadBackground')
            .mockResolvedValue(undefined);

        try {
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
                const askedBackgroundFiles = localGetSpy.mock.calls.some(
                    ([keys]) => keys && typeof keys === 'object' && !Array.isArray(keys) && Reflect.has(keys, LOCAL_FILES_STORAGE_KEY)
                );
                expect(askedBackgroundFiles).toBe(true);
            });

            expect(initResolved).toBe(false);
            expect(readyResolved).toBe(false);
            expect(backgroundSystem.initialized).toBe(false);

            releaseBackgroundFilesGet();
            await initPromise;
            await readyPromise;

            expect(backgroundSystem.initialized).toBe(true);
            expect(loadBackgroundSpy).toHaveBeenCalledTimes(1);
        } finally {
            releaseBackgroundFilesGet?.();
            loadBackgroundSpy.mockRestore();
            localGetSpy.mockRestore();
            backgroundSystem.destroy();
        }
    });

    it('coalesces concurrent init calls and creates one background wrapper', async () => {
        vi.resetModules();
        document.body.innerHTML = '';

        setStorageData({
            backgroundSettings: {
                type: 'color',
                color: '#101010',
                frequency: 'never',
                texture: { type: 'none' },
                apiKeys: {}
            }
        }, 'sync');

        const originalLocalGet = chrome.storage.local.get.getMockImplementation();
        let releaseLocalMediaGet;
        const localMediaGate = new Promise((resolve) => {
            releaseLocalMediaGet = resolve;
        });

        const localGetSpy = vi.spyOn(chrome.storage.local, 'get').mockImplementation(async (keys) => {
            if (
                keys &&
                typeof keys === 'object' &&
                !Array.isArray(keys) &&
                Reflect.has(keys, LOCAL_FILES_STORAGE_KEY)
            ) {
                await localMediaGate;
            }
            return originalLocalGet(keys);
        });

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        const createDomSpy = vi.spyOn(backgroundSystem, 'createDOMStructure');
        const loadBackgroundSpy = vi
            .spyOn(backgroundSystem, 'loadBackground')
            .mockResolvedValue(undefined);

        try {
            const initA = backgroundSystem.init();
            const initB = backgroundSystem.init();
            document.dispatchEvent(new Event('DOMContentLoaded'));

            await vi.waitFor(() => {
                expect(createDomSpy).toHaveBeenCalledTimes(1);
                const askedBackgroundFiles = localGetSpy.mock.calls.some(
                    ([keys]) => keys && typeof keys === 'object' && !Array.isArray(keys) && Reflect.has(keys, LOCAL_FILES_STORAGE_KEY)
                );
                expect(askedBackgroundFiles).toBe(true);
            });

            releaseLocalMediaGet();
            await Promise.all([initA, initB]);

            expect(createDomSpy).toHaveBeenCalledTimes(1);
            expect(document.querySelectorAll('#background-wrapper')).toHaveLength(1);
            expect(loadBackgroundSpy).toHaveBeenCalledTimes(1);
        } finally {
            releaseLocalMediaGet?.();
            loadBackgroundSpy.mockRestore();
            createDomSpy.mockRestore();
            localGetSpy.mockRestore();
            backgroundSystem.destroy();
            document.body.innerHTML = '';
        }
    });
});
