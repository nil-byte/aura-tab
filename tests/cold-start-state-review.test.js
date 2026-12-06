import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SYNC_DOC_KEYS } from '../scripts/platform/storage-model.js';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { getStorageData, setStorageData, triggerStorageChange } from './setup.js';

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function dictionary(values) {
    return { ok: true, json: async () => values };
}

function mountSearch() {
    document.body.innerHTML = `
        <div class="layout-container">
            <div class="search-container" id="searchContainer" inert>
                <input id="searchInput" />
                <button id="searchEngineBtn"></button>
            </div>
        </div>
        <button id="searchToggleBtn"></button>
        <div id="cornerBottomRight"></div>
        <div id="cornerBottomLeft"></div>
        <div id="engineSwitcherOverlay" aria-hidden="true">
            <div id="engineSwitcher"><div id="engineSwitcherButtons"></div></div>
        </div>`;
}

async function pauseNextSyncRead(initialValues) {
    setStorageData(initialValues);
    const snapshot = await chrome.storage.sync.get(null);
    const read = deferred();
    chrome.storage.sync.get.mockImplementationOnce(() => read.promise);
    return { read, snapshot };
}

async function deliverSyncEdit(snapshot, changes) {
    const oldLegacy = getStorageData();
    setStorageData({ ...oldLegacy, ...changes });
    if (IS_SAFARI) {
        const latest = await chrome.storage.sync.get(null);
        const key = SYNC_DOC_KEYS.appSettings;
        triggerStorageChange({ [key]: { oldValue: snapshot[key], newValue: latest[key] } });
    } else {
        triggerStorageChange(
            Object.fromEntries(
                Object.entries(changes).map(([key, newValue]) => [
                    key,
                    { oldValue: snapshot[key], newValue }
                ])
            )
        );
    }
}

beforeEach(() => {
    vi.resetModules();
    document.documentElement.lang = 'en';
    localStorage.removeItem('aura:localeHint:v1');
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

describe('late startup and preference completions', () => {
    it('keeps the last interface language when an earlier dictionary finishes last', async () => {
        const slowerChinese = deferred();
        vi.stubGlobal(
            'fetch',
            vi.fn((url) =>
                String(url).endsWith('/zh_CN.json')
                    ? slowerChinese.promise
                    : Promise.resolve(dictionary({ pageTitle: 'English' }))
            )
        );
        const changes = [];
        const onChange = (event) => changes.push(event.detail);
        window.addEventListener('languageChanged', onChange);
        const { setLanguage, t } = await import('../scripts/platform/i18n.js');
        const first = setLanguage('zh-CN');
        try {
            await setLanguage('en');
            slowerChinese.resolve(dictionary({ pageTitle: '中文' }));
            await first;

            expect(getStorageData().interfaceLanguage).toBe('en');
            expect(document.documentElement.lang).toBe('en');
            expect(t('pageTitle')).toBe('English');
            expect(changes).toEqual([{ locale: 'en', setting: 'en' }]);
        } finally {
            slowerChinese.resolve(dictionary({}));
            window.removeEventListener('languageChanged', onChange);
        }
    });

    it('keeps a visibility change received while the first settings read is pending', async () => {
        mountSearch();
        const { read, snapshot } = await pauseNextSyncRead({ showSettingsBtn: true });
        const { LayoutManager } = await import('../scripts/domains/layout.js');
        const layout = new LayoutManager();
        const init = layout.init();
        try {
            await deliverSyncEdit(snapshot, { showSettingsBtn: false });
            // The browser notification is delivered while the earlier snapshot is in flight.
            await new Promise((resolve) => setTimeout(resolve, 0));
            read.resolve(snapshot);
            await init;
            expect(
                document.getElementById('cornerBottomLeft').classList.contains('always-visible')
            ).toBe(false);
        } finally {
            read.resolve(snapshot);
            layout.destroy();
        }
    });

    it('does not reopen search from a stale snapshot after the user closes it', async () => {
        mountSearch();
        const { read, snapshot } = await pauseNextSyncRead({ searchActive: true });
        const { LayoutManager } = await import('../scripts/domains/layout.js');
        const layout = new LayoutManager();
        const init = layout.init();
        try {
            const toggle = document.getElementById('searchToggleBtn');
            toggle.click();
            toggle.click();
            read.resolve(snapshot);
            await init;
            expect(document.getElementById('searchContainer').hasAttribute('inert')).toBe(true);
        } finally {
            read.resolve(snapshot);
            layout.destroy();
        }
    });

    it('restores the saved tab setting even when the engine changes during startup', async () => {
        mountSearch();
        const { read, snapshot } = await pauseNextSyncRead({
            preferredSearchEngine: 'google',
            searchOpenInNewTab: true
        });
        const { initSearch } = await import('../scripts/domains/search.js');
        const search = initSearch();
        try {
            await deliverSyncEdit(snapshot, { preferredSearchEngine: 'bing' });
            await vi.waitFor(() => expect(search.currentEngine).toBe('bing'));
            read.resolve(snapshot);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(search.openInNewTab).toBe(true);
            expect(search.currentEngine).toBe('bing');
        } finally {
            read.resolve(snapshot);
            search.destroy();
        }
    });
});

describe('changelog presentation lifetime', () => {
    it('does not steal focus again when an update message repeats an already open version', async () => {
        const listeners = [];
        chrome.runtime.getManifest = vi.fn(() => ({ version: '4.0.1' }));
        vi.spyOn(chrome.runtime.onMessage, 'addListener').mockImplementation((fn) =>
            listeners.push(fn)
        );
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => dictionary({ '4.0.1': { en: ['Notes'] } }))
        );
        const { initChangelog } = await import('../scripts/domains/changelog/index.js');
        await initChangelog();
        const bubble = document.querySelector('.changelog-popover');
        const more = bubble.querySelector('.changelog-btn-more');
        const close = bubble.querySelector('.changelog-btn-close');
        await vi.waitFor(() => expect(document.activeElement).toBe(more));
        close.focus();

        expect(listeners).toHaveLength(1);
        listeners[0]({ type: 'showChangelog', version: '4.0.1' });
        // Let storage, mounting and its focus frame complete before checking the focus owner.
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        expect(document.activeElement).toBe(close);
    });
});

describe('startup task independence', () => {
    it('still resumes pending wallpaper downloads when quicklinks startup fails', async () => {
        mountSearch();
        const unavailable = new Error('sync storage unavailable');
        const initQuickLinks = vi.fn(async () => {
            throw unavailable;
        });
        const initLibrary = vi.fn(async () => {});
        const idle = [];
        const afterPaint = [];
        vi.doMock('../scripts/domains/quicklinks/index.js', () => ({ initQuickLinks }));
        vi.doMock('../scripts/domains/backgrounds/library-store.js', () => ({
            libraryStore: { init: initLibrary }
        }));
        vi.doMock('../scripts/domains/backgrounds/controller.js', () => ({
            backgroundSystem: null,
            initBackgroundSystem: async () => {}
        }));
        vi.doMock('../scripts/shared/idle.js', () => ({
            afterFirstPaint: (callback) => afterPaint.push(callback)
        }));
        vi.stubGlobal('requestIdleCallback', (callback) => idle.push(callback));
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => dictionary({}))
        );
        const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const { AppShell } = await import('../scripts/app-shell.js');
            await new AppShell().init();
            for (const run of idle) run();
            await vi.waitFor(() =>
                expect(logError).toHaveBeenCalledWith(
                    '[Aura Tab] quicklinks init failed:',
                    unavailable
                )
            );
            for (const run of afterPaint) run();
            expect(initLibrary).toHaveBeenCalledTimes(1);
        } finally {
            vi.doUnmock('../scripts/domains/quicklinks/index.js');
            vi.doUnmock('../scripts/domains/backgrounds/library-store.js');
            vi.doUnmock('../scripts/domains/backgrounds/controller.js');
            vi.doUnmock('../scripts/shared/idle.js');
        }
    });
});
