import { afterEach, describe, expect, it, vi } from 'vitest';
import { setStorageData, triggerStorageChange } from './setup.js';

function mountSearchDom() {
    document.body.innerHTML = `
        <div class="search-container" id="searchContainer">
            <div class="search-engine-wrapper">
                <button id="searchEngineBtn" type="button"></button>
            </div>
            <input id="searchInput" />
        </div>
        <div id="engineSwitcherOverlay" aria-hidden="true">
            <div id="engineSwitcher">
                <div id="engineSwitcherButtons"></div>
            </div>
        </div>
    `;
}

function nextTick() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('search storage state flow', () => {
    let search = null;

    afterEach(() => {
        search?.destroy?.();
        search = null;
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    it('does not write storage while applying the saved search engine during init', async () => {
        mountSearchDom();
        setStorageData({ preferredSearchEngine: 'duckduckgo' }, 'sync');

        const { initSearch } = await import('../../scripts/domains/search.js');
        search = initSearch();
        await nextTick();

        expect(chrome.storage.sync.set).not.toHaveBeenCalled();
        expect(search.currentEngine).toBe('duckduckgo');
    });

    it('does not write storage while applying preferredSearchEngine changes from storage', async () => {
        mountSearchDom();
        setStorageData({ preferredSearchEngine: 'google' }, 'sync');

        const { initSearch } = await import('../../scripts/domains/search.js');
        search = initSearch();
        await nextTick();
        vi.mocked(chrome.storage.sync.set).mockClear();

        triggerStorageChange({
            preferredSearchEngine: {
                oldValue: 'google',
                newValue: 'bing'
            }
        }, 'sync');

        expect(chrome.storage.sync.set).not.toHaveBeenCalled();
        expect(search.currentEngine).toBe('bing');
    });

    it('does not let an older saved preference read overwrite a newer storage event', async () => {
        mountSearchDom();
        setStorageData({ preferredSearchEngine: 'google' }, 'sync');

        const rawGet = chrome.storage.sync.get.getMockImplementation();
        let readsReleased = false;
        const pendingReads = [];
        vi.spyOn(chrome.storage.sync, 'get').mockImplementation(async (keys) => {
            if (!readsReleased) {
                await new Promise((resolve) => pendingReads.push(resolve));
            }
            return rawGet(keys);
        });

        const { initSearch } = await import('../../scripts/domains/search.js');
        search = initSearch();

        triggerStorageChange({
            preferredSearchEngine: {
                oldValue: 'google',
                newValue: 'bing'
            }
        }, 'sync');
        readsReleased = true;
        pendingReads.splice(0).forEach((resolve) => resolve());
        await nextTick();

        expect(search.currentEngine).toBe('bing');
    });

    it('does not let an older saved preference read overwrite a switcher selection', async () => {
        mountSearchDom();
        setStorageData({ preferredSearchEngine: 'google' }, 'sync');

        const rawGet = chrome.storage.sync.get.getMockImplementation();
        let readsReleased = false;
        const pendingReads = [];
        vi.spyOn(chrome.storage.sync, 'get').mockImplementation(async (keys) => {
            if (!readsReleased) {
                await new Promise((resolve) => pendingReads.push(resolve));
            }
            return rawGet(keys);
        });

        const { browserServices } = await import('../../scripts/platform/browser-services.js');
        const services = {
            ...browserServices,
            storage: {
                ...browserServices.storage,
                sync: {
                    ...browserServices.storage.sync,
                    set: vi.fn(async () => {})
                }
            }
        };

        const { initSearch } = await import('../../scripts/domains/search.js');
        search = initSearch(services);
        const bingIndex = search.engineBtns.findIndex((button) => button.dataset.engine === 'bing');

        await search.selectEngine(bingIndex);
        readsReleased = true;
        pendingReads.splice(0).forEach((resolve) => resolve());
        await nextTick();

        expect(search.currentEngine).toBe('bing');
    });
});
