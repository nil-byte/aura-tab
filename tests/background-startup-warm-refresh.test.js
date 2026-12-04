import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStorageData, setStorageData, triggerStorageChange } from './setup.js';
import { BACKGROUND_REFRESH_REQUEST_KEY } from '../scripts/domains/backgrounds/refresh-request.js';

const runBackgroundTransitionMock = vi.fn(async () => ({}));
const refreshMock = vi.fn(async () => {});
const FRESH_LAST_CHANGE = '2026-02-01T00:00:00.000Z';
const needsBackgroundChangeMock = vi.fn((frequency, lastChange) => {
    if (frequency === 'tabs') return true;
    if (frequency === 'hour' || frequency === 'day') {
        return lastChange !== FRESH_LAST_CHANGE;
    }
    return false;
});

vi.mock('../scripts/domains/backgrounds/image-pipeline.js', () => ({
    runBackgroundTransition: runBackgroundTransitionMock,
    applyBackgroundMethodsTo: vi.fn((BackgroundSystemClass) => {
        Object.assign(BackgroundSystemClass.prototype, {
            refresh: refreshMock,
            _applyBackgroundInternal: vi.fn(async () => {}),
            _ensurePlaceholderBackground: vi.fn(async () => {}),
            preloadNextBackground: vi.fn(async () => {}),
            applyDefaultBackground: vi.fn(async () => {})
        });
    }),
    analyzeCropForBackground: vi.fn(async () => null),
    clearCropAnalysisCache: vi.fn(),
    getCropFallbackPosition: vi.fn(() => ({ x: '50.00%', y: '50.00%', size: 'cover' })),
    blobUrlManager: {
        releaseScope: vi.fn(),
        releaseAll: vi.fn()
    },
    needsBackgroundChange: needsBackgroundChangeMock,
    showNotification: vi.fn()
}));

vi.mock('../scripts/domains/backgrounds/source-local.js', () => ({
    localFilesManager: {
        init: vi.fn(async () => {}),
        getFile: vi.fn(async () => null),
        getSelectedFile: vi.fn(async () => null),
        getRandomFile: vi.fn(async () => null)
    }
}));

describe('Background startup warm render path', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.useFakeTimers();
        needsBackgroundChangeMock.mockImplementation((frequency, lastChange) => {
            if (frequency === 'tabs') return true;
            if (frequency === 'hour' || frequency === 'day') {
                return lastChange !== FRESH_LAST_CHANGE;
            }
            return false;
        });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function seedTabsWarmStorage() {
        setStorageData({
            backgroundSettings: {
                type: 'unsplash',
                frequency: 'tabs',
                texture: { type: 'none' },
                apiKeys: {}
            }
        }, 'sync');
        setStorageData({
            currentBackground: {
                format: 'image',
                id: 'warm-bg-1',
                urls: {
                    full: 'https://example.com/full.jpg',
                    small: 'https://example.com/small.jpg'
                },
                color: '#334455'
            },
            lastBackgroundChange: '2026-01-01T00:00:00.000Z'
        }, 'local');
    }

    function seedFreshOnlineStorage(localPatch = {}) {
        setStorageData({
            backgroundSettings: {
                type: 'unsplash',
                frequency: 'hour',
                texture: { type: 'none' },
                apiKeys: {}
            }
        }, 'sync');
        setStorageData({
            currentBackground: {
                format: 'image',
                id: 'fresh-bg-1',
                urls: {
                    full: 'https://example.com/fresh-full.jpg',
                    small: 'https://example.com/fresh-small.jpg'
                },
                color: '#445566'
            },
            lastBackgroundChange: FRESH_LAST_CHANGE,
            ...localPatch
        }, 'local');
    }

    function createRefreshRequest(id = 'refresh-request-1') {
        return {
            id,
            reason: 'alarm',
            createdAt: Date.now()
        };
    }

    async function flushAsyncStorageWork() {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
    }

    it('delivers a wallpaper changed in another tab during the warm render', async () => {
        seedFreshOnlineStorage();
        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        const latest = { id: 'another-tab', urls: { full: 'https://example.com/new.jpg' } };
        runBackgroundTransitionMock.mockImplementationOnce(async () => {
            triggerStorageChange({ currentBackground: { newValue: latest } }, 'local');
        });
        try {
            await backgroundSystem.init();
            await flushAsyncStorageWork();
            expect(backgroundSystem.currentBackground?.id).toBe(latest.id);
            expect(backgroundSystem._applyBackgroundInternal).toHaveBeenCalledWith(
                latest, expect.any(Object)
            );
        } finally {
            backgroundSystem.destroy();
        }
    });

    it('does not publish a cold-start fetch over a wallpaper selected in another tab', async () => {
        seedFreshOnlineStorage({ currentBackground: null });
        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        const latest = { id: 'other-tab', urls: { full: 'https://example.com/latest.jpg' } };
        vi.spyOn(backgroundSystem, 'getProviderBackground').mockImplementationOnce(async () => {
            triggerStorageChange({ currentBackground: { newValue: latest } }, 'local');
            return { id: 'old-fetch', urls: { full: 'https://example.com/old.jpg' } };
        });
        try {
            await backgroundSystem.init();
            await flushAsyncStorageWork();
            expect(backgroundSystem.currentBackground?.id).toBe(latest.id);
            expect(runBackgroundTransitionMock).not.toHaveBeenCalledWith(
                backgroundSystem, expect.objectContaining({ save: true })
            );
        } finally {
            backgroundSystem.destroy();
        }
    });

    it('cancels the deferred startup refresh when destroyed during first paint', async () => {
        seedTabsWarmStorage();
        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        document.documentElement.dataset.firstPaint = 'armed';
        try {
            await backgroundSystem.init();
            await vi.advanceTimersByTimeAsync(200);
            backgroundSystem.destroy();
            document.documentElement.dataset.firstPaint = 'done';
            await vi.runAllTimersAsync();
            expect(refreshMock).not.toHaveBeenCalled();
        } finally {
            delete document.documentElement.dataset.firstPaint;
        }
    });

    it('applies stored background first and refreshes asynchronously when frequency is tabs', async () => {
        seedTabsWarmStorage();

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');

        await backgroundSystem.init();

        expect(runBackgroundTransitionMock).toHaveBeenCalledTimes(1);
        expect(chrome.storage.session.set).toHaveBeenCalledTimes(1);
        expect(refreshMock).not.toHaveBeenCalled();

        await vi.runAllTimersAsync();

        expect(refreshMock).toHaveBeenCalledTimes(1);

        backgroundSystem.destroy();
    });

    it('applies the warm wallpaper and completes startup without session storage', async () => {
        seedFreshOnlineStorage();
        const session = chrome.storage.session;
        delete chrome.storage.session;
        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');

        try {
            await backgroundSystem.init();
            expect(backgroundSystem.initialized).toBe(true);
            expect(runBackgroundTransitionMock).toHaveBeenCalledWith(
                backgroundSystem,
                expect.objectContaining({
                    phase: 'startup',
                    background: expect.objectContaining({ id: 'fresh-bg-1' })
                })
            );
        } finally {
            chrome.storage.session = session;
            backgroundSystem.destroy();
        }
    });

    it('consumes persisted refresh requests after startup', async () => {
        seedFreshOnlineStorage({
            [BACKGROUND_REFRESH_REQUEST_KEY]: createRefreshRequest()
        });

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');

        await backgroundSystem.init();

        expect(refreshMock).toHaveBeenCalledTimes(1);
        expect(getStorageData('local')[BACKGROUND_REFRESH_REQUEST_KEY]).toBeUndefined();

        backgroundSystem.destroy();
    });

    it('defers persisted refresh requests until the tab is visible', async () => {
        seedFreshOnlineStorage({
            [BACKGROUND_REFRESH_REQUEST_KEY]: createRefreshRequest()
        });
        const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');

        await backgroundSystem.init();

        expect(refreshMock).not.toHaveBeenCalled();
        expect(getStorageData('local')[BACKGROUND_REFRESH_REQUEST_KEY]).toEqual(
            expect.objectContaining({ id: 'refresh-request-1' })
        );

        hiddenSpy.mockReturnValue(false);
        visibilitySpy.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await flushAsyncStorageWork();

        expect(refreshMock).toHaveBeenCalledTimes(1);
        expect(getStorageData('local')[BACKGROUND_REFRESH_REQUEST_KEY]).toBeUndefined();

        hiddenSpy.mockRestore();
        visibilitySpy.mockRestore();
        backgroundSystem.destroy();
    });

    it('drops deferred refresh requests when another tab clears them', async () => {
        const request = createRefreshRequest();
        seedFreshOnlineStorage({
            [BACKGROUND_REFRESH_REQUEST_KEY]: request
        });
        const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');

        await backgroundSystem.init();

        expect(refreshMock).not.toHaveBeenCalled();

        seedFreshOnlineStorage();
        triggerStorageChange({
            [BACKGROUND_REFRESH_REQUEST_KEY]: {
                oldValue: request,
                newValue: undefined
            }
        }, 'local');
        await flushAsyncStorageWork();

        hiddenSpy.mockReturnValue(false);
        visibilitySpy.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await flushAsyncStorageWork();

        expect(refreshMock).not.toHaveBeenCalled();

        hiddenSpy.mockRestore();
        visibilitySpy.mockRestore();
        backgroundSystem.destroy();
    });

    it('handles refresh requests delivered through local storage changes', async () => {
        seedFreshOnlineStorage();

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        await backgroundSystem.init();
        refreshMock.mockClear();

        const request = createRefreshRequest('refresh-request-2');
        seedFreshOnlineStorage({
            [BACKGROUND_REFRESH_REQUEST_KEY]: request
        });
        triggerStorageChange({
            [BACKGROUND_REFRESH_REQUEST_KEY]: {
                oldValue: null,
                newValue: request
            }
        }, 'local');
        await flushAsyncStorageWork();

        expect(refreshMock).toHaveBeenCalledTimes(1);
        expect(getStorageData('local')[BACKGROUND_REFRESH_REQUEST_KEY]).toBeUndefined();

        backgroundSystem.destroy();
    });

    it('does not auto-load on visibility regain for tabs frequency', async () => {
        seedTabsWarmStorage();
        const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        await backgroundSystem.init();
        await vi.runAllTimersAsync();

        const loadSpy = vi.spyOn(backgroundSystem, 'loadBackground').mockResolvedValue(undefined);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.runAllTimersAsync();

        expect(loadSpy).not.toHaveBeenCalled();

        loadSpy.mockRestore();
        hiddenSpy.mockRestore();
        visibilitySpy.mockRestore();
        backgroundSystem.destroy();
    });

    it('defers tabs startup refresh until first visible when initialized hidden', async () => {
        seedTabsWarmStorage();
        const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        await backgroundSystem.init();
        await vi.runAllTimersAsync();

        expect(refreshMock).not.toHaveBeenCalled();

        const loadSpy = vi.spyOn(backgroundSystem, 'loadBackground').mockResolvedValue(undefined);
        hiddenSpy.mockReturnValue(false);
        visibilitySpy.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.runAllTimersAsync();

        expect(refreshMock).toHaveBeenCalledTimes(1);
        expect(loadSpy).not.toHaveBeenCalled();

        document.dispatchEvent(new Event('visibilitychange'));
        await vi.runAllTimersAsync();
        expect(refreshMock).toHaveBeenCalledTimes(1);

        loadSpy.mockRestore();
        hiddenSpy.mockRestore();
        visibilitySpy.mockRestore();
        backgroundSystem.destroy();
    });

    it('requeues startup refresh when idle callback runs after tab becomes hidden', async () => {
        seedTabsWarmStorage();
        const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        await backgroundSystem.init();

        hiddenSpy.mockReturnValue(true);
        visibilitySpy.mockReturnValue('hidden');
        await vi.runAllTimersAsync();
        expect(refreshMock).not.toHaveBeenCalled();

        hiddenSpy.mockReturnValue(false);
        visibilitySpy.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.runAllTimersAsync();
        expect(refreshMock).toHaveBeenCalledTimes(1);

        hiddenSpy.mockRestore();
        visibilitySpy.mockRestore();
        backgroundSystem.destroy();
    });

    it('skips pending startup refresh when a hidden tab receives fresh synced background', async () => {
        setStorageData({
            backgroundSettings: {
                type: 'unsplash',
                frequency: 'hour',
                texture: { type: 'none' },
                apiKeys: {}
            }
        }, 'sync');
        setStorageData({
            currentBackground: {
                format: 'image',
                id: 'warm-bg-hour-1',
                urls: {
                    full: 'https://example.com/hour-full.jpg',
                    small: 'https://example.com/hour-small.jpg'
                },
                color: '#223344'
            },
            lastBackgroundChange: '2026-01-01T00:00:00.000Z'
        }, 'local');

        const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        await backgroundSystem.init();
        await vi.runAllTimersAsync();
        expect(refreshMock).not.toHaveBeenCalled();

        const loadSpy = vi.spyOn(backgroundSystem, 'loadBackground').mockResolvedValue(undefined);
        triggerStorageChange({
            currentBackground: {
                oldValue: {
                    format: 'image',
                    id: 'warm-bg-hour-1'
                },
                newValue: {
                    format: 'image',
                    id: 'synced-bg-hour-2',
                    urls: {
                        full: 'https://example.com/hour-full-2.jpg',
                        small: 'https://example.com/hour-small-2.jpg'
                    },
                    color: '#112233'
                }
            },
            lastBackgroundChange: {
                oldValue: '2026-01-01T00:00:00.000Z',
                newValue: FRESH_LAST_CHANGE
            }
        }, 'local');
        await Promise.resolve();
        await Promise.resolve();

        hiddenSpy.mockReturnValue(false);
        visibilitySpy.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.runAllTimersAsync();

        expect(refreshMock).not.toHaveBeenCalled();
        expect(loadSpy).not.toHaveBeenCalled();

        loadSpy.mockRestore();
        hiddenSpy.mockRestore();
        visibilitySpy.mockRestore();
        backgroundSystem.destroy();
    });

    it('keeps visibility auto-refresh for time-based frequencies', async () => {
        setStorageData({
            backgroundSettings: {
                type: 'unsplash',
                frequency: 'hour',
                texture: { type: 'none' },
                apiKeys: {}
            }
        }, 'sync');
        setStorageData({
            currentBackground: {
                format: 'image',
                id: 'warm-bg-hour-1',
                urls: {
                    full: 'https://example.com/hour-full.jpg',
                    small: 'https://example.com/hour-small.jpg'
                },
                color: '#223344'
            },
            lastBackgroundChange: '2026-01-01T00:00:00.000Z'
        }, 'local');

        const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
        const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');

        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        await backgroundSystem.init();
        await vi.runAllTimersAsync();

        const loadSpy = vi.spyOn(backgroundSystem, 'loadBackground').mockResolvedValue(undefined);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.runAllTimersAsync();

        expect(loadSpy).toHaveBeenCalledTimes(1);

        loadSpy.mockRestore();
        hiddenSpy.mockRestore();
        visibilitySpy.mockRestore();
        backgroundSystem.destroy();
    });
});
