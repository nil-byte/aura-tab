import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStorageData, setStorageData } from './setup.js';

function createWindowStub() {
    const renderers = new Map();
    return {
        registerContentRenderer: vi.fn((key, renderer) => renderers.set(key, renderer)),
        getRenderer: (key) => renderers.get(key),
        close: vi.fn()
    };
}

function mountSearchDom() {
    document.body.innerHTML = `
        <div class="search-container">
            <input id="searchInput">
            <div class="search-engine-wrapper">
                <button id="searchEngineBtn"></button>
            </div>
        </div>
        <div id="engineSwitcherOverlay" aria-hidden="true">
            <div id="engineSwitcher">
                <div id="engineSwitcherButtons"></div>
            </div>
        </div>
    `;
}

describe('review regression guards', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        document.body.innerHTML = '';
    });

    it('keeps the synced legacy WebDAV config available for a second device to migrate', async () => {
        const legacyConfig = {
            baseUrl: 'https://dav.example.com/',
            remoteDir: 'AuraTabBackups',
            username: 'alice',
            password: 'secret'
        };
        setStorageData({ webdavConfig: legacyConfig }, 'sync');

        const { registerDataContent } = await import('../../scripts/domains/settings/content-data.js');
        const win = createWindowStub();
        const firstDeviceContainer = document.createElement('div');
        const secondDeviceContainer = document.createElement('div');

        registerDataContent(win);
        await win.getRenderer('data')(firstDeviceContainer, { isCurrent: () => false });

        await vi.waitFor(() => {
            expect(firstDeviceContainer.querySelector('#webdavServerUrl')?.value).toBe(legacyConfig.baseUrl);
        });
        expect(getStorageData('local').webdavConfig).toEqual(legacyConfig);
        expect(getStorageData('sync').webdavConfig).toEqual(legacyConfig);

        chrome.storage.local._data = {};
        await win.getRenderer('data')(secondDeviceContainer, { isCurrent: () => false });

        await vi.waitFor(() => {
            expect(secondDeviceContainer.querySelector('#webdavServerUrl')?.value).toBe(legacyConfig.baseUrl);
        });
    });

    it('loads local WebDAV config when legacy sync cleanup cannot be inspected', async () => {
        const localConfig = {
            baseUrl: 'https://local.example.com/',
            remoteDir: 'LocalBackups',
            username: 'local-user',
            password: 'local-secret'
        };
        setStorageData({ webdavConfig: localConfig }, 'local');
        chrome.storage.sync.get.mockRejectedValueOnce(new Error('sync unavailable'));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const { registerDataContent } = await import('../../scripts/domains/settings/content-data.js');
        const win = createWindowStub();
        const container = document.createElement('div');

        registerDataContent(win);
        await win.getRenderer('data')(container, { isCurrent: () => false });

        await vi.waitFor(() => {
            expect(container.querySelector('#webdavServerUrl')?.value).toBe(localConfig.baseUrl);
        });
        warnSpy.mockRestore();
    });

    it('keeps the search switcher open until the selected engine is persisted', async () => {
        mountSearchDom();
        setStorageData({ preferredSearchEngine: 'default', searchOpenInNewTab: false });

        const { initSearch } = await import('../../scripts/domains/search.js');
        const search = initSearch();
        await vi.waitFor(() => expect(search.engineBtns.length).toBeGreaterThan(1));

        let resolveWrite;
        chrome.storage.sync.set.mockImplementationOnce(() => new Promise((resolve) => {
            resolveWrite = resolve;
        }));

        search.openSwitcher();
        const googleButton = search.engineBtns.find((button) => button.dataset.engine === 'google');
        googleButton.click();

        await vi.waitFor(() => expect(resolveWrite).toBeTypeOf('function'));
        expect(search.isOpen).toBe(true);
        expect(search.currentEngine).toBe('default');

        resolveWrite();
        await vi.waitFor(() => expect(search.currentEngine).toBe('google'));
        expect(search.isOpen).toBe(false);
        search.destroy();
    });

    it('restores the committed search-engine highlight when persistence fails', async () => {
        mountSearchDom();
        setStorageData({ preferredSearchEngine: 'default', searchOpenInNewTab: false });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const { initSearch } = await import('../../scripts/domains/search.js');
        const search = initSearch();
        await vi.waitFor(() => expect(search.engineBtns.length).toBeGreaterThan(1));

        const googleIndex = search.engineBtns.findIndex((button) => button.dataset.engine === 'google');
        chrome.storage.sync.set.mockRejectedValueOnce(new Error('quota'));
        search.openSwitcher();
        search.updateHighlight(googleIndex);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

        await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
        expect(search.currentEngine).toBe('default');
        expect(search.engineBtns.find((button) => button.dataset.engine === 'default')?.classList.contains('selected')).toBe(true);
        expect(search.isOpen).toBe(true);

        errorSpy.mockRestore();
        search.destroy();
    });

    it('does not let an older hydrated storage background overwrite a local selection', async () => {
        const appliedIds = [];
        let resolveHydration;
        const getFile = vi.fn(() => new Promise((resolve) => {
            resolveHydration = resolve;
        }));

        vi.doMock('../../scripts/domains/backgrounds/image-pipeline.js', () => ({
            runBackgroundTransition: vi.fn(async (system, options) => {
                appliedIds.push(options.background.id);
                system.currentBackground = options.background;
                await system._saveBackgroundState(options.background);
            }),
            applyBackgroundMethodsTo: vi.fn((BackgroundSystemClass) => {
                Object.assign(BackgroundSystemClass.prototype, {
                    _applyBackgroundInternal: vi.fn(async function (background) {
                        appliedIds.push(background.id);
                        this.currentBackground = background;
                    }),
                    _ensurePlaceholderBackground: vi.fn(),
                    applyDefaultBackground: vi.fn(async () => {})
                });
            }),
            analyzeCropForBackground: vi.fn(async () => null),
            clearCropAnalysisCache: vi.fn(),
            getCropFallbackPosition: vi.fn(() => ({ x: '50%', y: '50%', size: 'cover' })),
            blobUrlManager: { releaseScope: vi.fn(), releaseAll: vi.fn() },
            needsBackgroundChange: vi.fn(() => true),
            showNotification: vi.fn()
        }));
        vi.doMock('../../scripts/domains/backgrounds/source-local.js', () => ({
            localFilesManager: {
                getFile,
                selectFile: vi.fn(async () => {}),
                init: vi.fn(async () => {}),
                getSelectedFile: vi.fn(async () => null),
                getRandomFile: vi.fn(async () => null)
            }
        }));
        vi.doMock('../../scripts/domains/backgrounds/source-remote.js', () => ({
            getProvider: vi.fn(() => null)
        }));

        const { backgroundSystem } = await import('../../scripts/domains/backgrounds/controller.js');
        const staleStorageApply = backgroundSystem._handleLocalStorageChange({
            currentBackground: {
                newValue: { id: 'stale-storage', file: { name: 'old' } }
            },
            _writeSource: { newValue: 'another-tab' }
        });
        await vi.waitFor(() => expect(getFile).toHaveBeenCalledTimes(1));

        await backgroundSystem.applyBackground({
            id: 'local-selection',
            file: { name: 'new' },
            urls: { full: 'blob:new-full', small: 'blob:new-small' }
        });
        resolveHydration({
            id: 'stale-storage',
            file: { name: 'old' },
            urls: { full: 'blob:old-full', small: 'blob:old-small' }
        });
        await staleStorageApply;

        expect(appliedIds).toEqual(['local-selection']);
        expect(backgroundSystem.currentBackground?.id).toBe('local-selection');
        backgroundSystem.destroy();
    });
});
