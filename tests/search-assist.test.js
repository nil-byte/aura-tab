import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initSearch } from '../scripts/domains/search.js';
import { browserServices, registerHistorySearchWorker } from '../scripts/platform/browser-services.js';
import { backgroundSystem } from '../scripts/domains/backgrounds/controller.js';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { LOCAL_DOC_KEYS, getFavoritesRemoteShardKey } from '../scripts/platform/storage-model.js';
import { ONLINE_SUGGESTIONS_KEY } from '../scripts/platform/search-settings.js';
import { triggerStorageChange } from './setup.js';

const template = new DOMParser().parseFromString(readFileSync('newtab.html', 'utf8'), 'text/html');
let instance;

function mount({ history = true, allowed = true, online = false, onlineRead } = {}) {
    document.body.replaceChildren(
        template.querySelector('.layout-container').cloneNode(true),
        template.querySelector('#engineSwitcherOverlay').cloneNode(true)
    );
    const findHistory = vi.fn(async () => [
        {
            title: 'Chrome extensions documentation',
            url: 'https://developer.chrome.com/docs/extensions/'
        }
    ]);
    const suggest = vi.fn(async () => ['mac screenshot shortcut']);
    const execute = vi.fn(async () => {});
    const requestHistoryAccess = vi.fn(async () => {
        allowed = true;
        return true;
    });
    const openUrl = vi.fn();
    let onPermissionRemoved;
    let onVisitsRemoved;
    instance = initSearch({
        ...browserServices,
        storage: {
            ...browserServices.storage,
            local: { get: vi.fn(onlineRead ?? (async () => ({ [ONLINE_SUGGESTIONS_KEY]: online }))) }
        },
        search: {
            execute,
            historyAvailable: history,
            suggestionsAvailable: true,
            hasHistoryAccess: vi.fn(async () => allowed),
            requestHistoryAccess,
            findHistory,
            suggest,
            onHistoryVisitsRemoved(listener) {
                onVisitsRemoved = listener;
                return () => {
                    onVisitsRemoved = null;
                };
            },
            onHistoryAccessRemoved(listener) {
                onPermissionRemoved = listener;
                return () => {
                    onPermissionRemoved = null;
                };
            }
        },
        openUrl
    });
    const container = document.querySelector('#searchContainer');
    container.removeAttribute('inert');
    container.classList.add('show');
    const input = document.querySelector('#searchInput');
    input.focus();
    instance.setOpenInNewTab(false);

    function type(value) {
        input.value = value;
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
    function press(key, init = {}) {
        input.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
        );
    }
    const rows = () => Array.from(document.querySelectorAll('#searchAssistList [role="option"]'));

    return {
        input,
        container,
        type,
        press,
        rows,
        execute,
        findHistory,
        suggest,
        requestHistoryAccess,
        openUrl,
        clearHistory() {
            findHistory.mockResolvedValue([]);
            onVisitsRemoved?.();
        },
        revokeHistory() {
            allowed = false;
            onPermissionRemoved?.();
        }
    };
}

afterEach(() => {
    instance?.destroy();
    instance = null;
    document.body.replaceChildren();
});

describe('New-tab search assistance', () => {
    it('does not access either source by default and keeps ordinary Enter working', async () => {
        const ui = mount();
        ui.type('mac screenshot');
        ui.press('Enter');
        expect(ui.execute).toHaveBeenCalledWith(
            expect.objectContaining({ query: 'mac screenshot' })
        );
        expect(ui.suggest).not.toHaveBeenCalled();
        expect(ui.findHistory).not.toHaveBeenCalled();
    });

    it('requires an explicit action before requesting history permission and opens a selected page directly', async () => {
        const ui = mount({ allowed: false });
        document.querySelector('#searchHistoryButton').click();
        ui.type('Chrome');
        await vi.waitFor(() =>
            expect(document.querySelector('#searchHistoryAllow').hidden).toBe(false)
        );
        expect(ui.requestHistoryAccess).not.toHaveBeenCalled();
        expect(ui.findHistory).not.toHaveBeenCalled();
        ui.press('Enter');
        expect(ui.requestHistoryAccess).not.toHaveBeenCalled();
        expect(ui.execute).not.toHaveBeenCalled();

        document.querySelector('#searchHistoryAllow').click();
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        instance.setOpenInNewTab(false);
        expect(ui.findHistory).toHaveBeenCalledWith('Chrome');
        expect(document.querySelector('#searchHistoryAllow').hidden).toBe(true);
        ui.press('ArrowDown');
        ui.press('Enter');
        expect(ui.openUrl).toHaveBeenCalledWith('https://developer.chrome.com/docs/extensions/', {
            newTab: false
        });
        expect(ui.execute).not.toHaveBeenCalled();
    });

    it('treats @history as an explicit scope but preserves ordinary @ queries', async () => {
        const ui = mount();
        ui.type('@history Chrome');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        expect(ui.input.value).toBe('Chrome');
        ui.press('Escape');
        expect(document.querySelector('#searchHistoryButton').getAttribute('aria-pressed')).toBe(
            'false'
        );
        ui.type('@somebody');
        ui.press('Enter');
        expect(ui.execute).toHaveBeenCalledWith(expect.objectContaining({ query: '@somebody' }));
    });

    it('keeps @history searchable when history is unsupported', () => {
        const ui = mount({ history: false });
        expect(document.querySelector('#searchHistoryButton').hidden).toBe(true);
        ui.type('@history');
        ui.press('Enter');
        expect(ui.execute).toHaveBeenCalledWith(expect.objectContaining({ query: '@history' }));
        expect(ui.requestHistoryAccess).not.toHaveBeenCalled();
    });

    it('replays only the latest early edit once saved consent becomes available', async () => {
        let finishConsentRead;
        const onlineRead = () => new Promise((resolve) => { finishConsentRead = resolve; });
        const ui = mount({ onlineRead });
        ui.type('first');
        ui.type('first draft ');
        expect(ui.suggest).not.toHaveBeenCalled();
        finishConsentRead({ [ONLINE_SUGGESTIONS_KEY]: true });
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        expect(ui.suggest).toHaveBeenCalledExactlyOnceWith('first draft ', expect.any(AbortSignal), 'duckduckgo');
    });

    it('does not replay startup input after a newer opt-out', async () => {
        let finishConsentRead;
        const onlineRead = () => new Promise((resolve) => { finishConsentRead = resolve; });
        const ui = mount({ onlineRead });
        ui.type('early draft');
        triggerStorageChange({
            [ONLINE_SUGGESTIONS_KEY]: { oldValue: true, newValue: false }
        }, 'local');
        finishConsentRead({ [ONLINE_SUGGESTIONS_KEY]: true });
        await Promise.resolve();
        ui.type('next draft');
        await new Promise((resolve) => setTimeout(resolve, 220));
        expect(ui.suggest).not.toHaveBeenCalled();
    });

    it('uses the chosen search engine for a selected online suggestion and never queries online from history mode', async () => {
        const ui = mount({ online: true });
        await new Promise((resolve) => setTimeout(resolve, 0));
        instance.setSearchEngine('bing');
        ui.type('@history Chrome');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        expect(ui.suggest).not.toHaveBeenCalled();
        ui.press('Escape');
        ui.type('mac screen');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        ui.press('ArrowDown');
        ui.press('Enter');
        expect(ui.execute).toHaveBeenCalledWith(
            expect.objectContaining({
                query: 'mac screenshot shortcut',
                engineKey: 'bing'
            })
        );

        ui.suggest.mockClear();
        ui.type('@history Chrome');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        expect(ui.suggest).not.toHaveBeenCalled();
    });

    it('clears visible history when permission is removed and does not read it again', async () => {
        const ui = mount();
        ui.type('@history Chrome');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        ui.revokeHistory();
        expect(ui.rows()).toHaveLength(0);
        ui.type('@history Chrome');
        await vi.waitFor(() =>
            expect(document.querySelector('#searchHistoryAllow').hidden).toBe(false)
        );
        expect(ui.findHistory).toHaveBeenCalledTimes(1);
    });

    it('does not send an address or an email to online suggestions', async () => {
        const ui = mount({ online: true });
        await Promise.resolve();
        ui.type('alice@example.com');
        await new Promise((resolve) => setTimeout(resolve, 220));
        ui.type('[::1]:8080');
        await new Promise((resolve) => setTimeout(resolve, 220));
        ui.type('fd00::1');
        await new Promise((resolve) => setTimeout(resolve, 220));
        ui.type('https://example.com/path');
        await new Promise((resolve) => setTimeout(resolve, 220));
        for (const address of ['example.test.', 'cafe\u0301.example']) {
            ui.type(address);
            await new Promise((resolve) => setTimeout(resolve, 220));
        }
        expect(ui.suggest).not.toHaveBeenCalled();
        ui.type('mac screen');
        await vi.waitFor(() => expect(ui.suggest).toHaveBeenCalledTimes(1));
    });

    it('ignores Enter during composition and drops a suggestion that arrives after Escape', async () => {
        const ui = mount({ online: true });
        await Promise.resolve();
        let finish;
        ui.suggest.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                })
        );
        ui.type('截图');
        ui.press('Enter', { isComposing: true });
        expect(ui.execute).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(ui.suggest).toHaveBeenCalledTimes(1));
        ui.press('Escape');
        finish(['截图快捷键']);
        await Promise.resolve();
        expect(ui.rows()).toHaveLength(0);
    });
});

describe('Search assistance boundaries', () => {
    it('keeps the engine picker reachable through the search bar tab order', () => {
        mount();
        expect(document.querySelector('#searchEngineBtn').tabIndex).toBe(0);
    });

    it('returns keyboard focus to search when Escape dismisses the engine picker', () => {
        const ui = mount();
        document.querySelector('#searchEngineBtn').click();
        document.activeElement.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
        );
        expect(instance.isOpen).toBe(false);
        expect(document.activeElement).toBe(ui.input);
    });

    it('ignores unknown restored engine names without breaking the selector', () => {
        mount();
        instance.setSearchEngine('bing');
        instance.setSearchEngine('toString');
        const trigger = document.querySelector('#searchEngineBtn');
        expect(trigger.dataset.engineIcon).toBe('bing');
        trigger.click();
        expect(document.querySelector('.engine-btn[data-engine="bing"]').getAttribute('aria-pressed')).toBe('true');
    });

    it.runIf(IS_SAFARI)('does not replay an old opt-in when the favorites merge finishes after opt-out', async () => {
        const ui = mount();
        await Promise.resolve();
        const sync = browserServices.api.storage.sync;
        const get = sync.get.bind(sync);
        let finishFavorites;
        const read = vi.spyOn(sync, 'get').mockImplementation((request) => {
            if (Object.hasOwn(request ?? {}, getFavoritesRemoteShardKey(0))) {
                return new Promise((resolve) => { finishFavorites = resolve; });
            }
            return get(request);
        });
        try {
            triggerStorageChange({
                [ONLINE_SUGGESTIONS_KEY]: { newValue: true },
                [LOCAL_DOC_KEYS.localMediaState]: {
                    newValue: { libraryItems: { 'local-1': { id: 'local-1', kind: 'local' } } }
                }
            }, 'local');
            expect(finishFavorites).toBeTypeOf('function');
            triggerStorageChange({ [ONLINE_SUGGESTIONS_KEY]: { oldValue: true, newValue: false } }, 'local');
            finishFavorites({});
            await new Promise((resolve) => setTimeout(resolve, 0));

            ui.type('ordinary search phrase');
            await new Promise((resolve) => setTimeout(resolve, 220));
            expect(ui.suggest).not.toHaveBeenCalled();
        } finally {
            read.mockRestore();
        }
    });

    it('recognizes a leading-space history command on input and at submit time', async () => {
        const ui = mount({ online: true });
        await Promise.resolve();
        ui.type('  @history Chrome');
        ui.press('Enter');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        expect(ui.findHistory).toHaveBeenCalledWith('Chrome');
        expect(ui.execute).not.toHaveBeenCalled();
        expect(ui.suggest).not.toHaveBeenCalled();
        ui.press('Escape');
        ui.input.value = '  @history Firefox';
        ui.press('Enter');
        await vi.waitFor(() => expect(ui.findHistory).toHaveBeenCalledWith('Firefox'));
        expect(ui.execute).not.toHaveBeenCalled();
    });

    it('cancels work on hide and does not send new input while hidden', async () => {
        const ui = mount({ online: true });
        await Promise.resolve();
        ui.type('mac screen');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        ui.press('ArrowDown');
        ui.container.setAttribute('inert', '');
        ui.container.classList.remove('show');
        ui.container.dispatchEvent(new Event('search:hidden'));
        expect(ui.rows()).toHaveLength(0);
        ui.type('synthetic input while hidden');
        ui.press('Enter');
        await new Promise((resolve) => setTimeout(resolve, 235));
        expect(ui.suggest).toHaveBeenCalledTimes(1);
        expect(ui.execute).not.toHaveBeenCalled();
    });

    it('immediately clears candidates when the browser deletes history', async () => {
        const ui = mount();
        ui.type('@history Chrome');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        ui.press('ArrowDown');
        ui.clearHistory();
        expect(ui.rows()).toHaveLength(0);
        ui.press('Enter');
        expect(ui.openUrl).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(ui.findHistory).toHaveBeenCalledTimes(2));
    });

    it('does not show a stale permission denial after reopening history', async () => {
        const ui = mount({ allowed: false });
        let finish;
        ui.requestHistoryAccess.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                })
        );
        ui.type('@history Chrome');
        const allow = document.querySelector('#searchHistoryAllow');
        const status = document.querySelector('#searchAssistStatus');
        await vi.waitFor(() => expect(allow.hidden).toBe(false));
        const firstPrompt = status.textContent;
        allow.click();
        ui.press('Escape');
        ui.type('@history Firefox');
        await vi.waitFor(() => expect(allow.hidden).toBe(false));
        finish(false);
        await vi.waitFor(() => expect(allow.hidden).toBe(false));
        expect(status.textContent).toBe(firstPrompt);
        expect(ui.input.value).toBe('Firefox');
    });

    it('keeps history mode open across mousedown/focusout on controls and escapes cleanly from buttons', async () => {
        const ui = mount({ allowed: false });
        const historyBtn = document.querySelector('#searchHistoryButton');
        const allowBtn = document.querySelector('#searchHistoryAllow');
        const scopeChip = document.querySelector('#searchHistoryScope');

        historyBtn.click();
        await vi.waitFor(() => expect(allowBtn.hidden).toBe(false));

        // Simulate macOS Chrome mousedown on the Allow button -> input focusout(relatedTarget: null)
        const allowMousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
        allowBtn.dispatchEvent(allowMousedown);
        expect(allowMousedown.defaultPrevented).toBe(true);
        ui.input.dispatchEvent(
            new FocusEvent('focusout', { bubbles: true, relatedTarget: null })
        );
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        expect(allowBtn.hidden).toBe(false);
        expect(historyBtn.getAttribute('aria-pressed')).toBe('true');

        // Clicking Allow succeeds and displays history with scope chip visible
        allowBtn.click();
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
        expect(scopeChip.hidden).toBe(false);

        // Clicking scope chip exits history mode
        scopeChip.click();
        expect(historyBtn.getAttribute('aria-pressed')).toBe('false');
        expect(scopeChip.hidden).toBe(true);

        // Escape while focused on a button inside container exits history mode without leaking to document
        const docEsc = vi.fn();
        document.addEventListener('keydown', docEsc);
        try {
            historyBtn.click();
            await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
            historyBtn.focus();
            historyBtn.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
            );
            expect(historyBtn.getAttribute('aria-pressed')).toBe('false');
            expect(document.activeElement).toBe(ui.input);
            expect(docEsc).not.toHaveBeenCalled();
        } finally {
            document.removeEventListener('keydown', docEsc);
        }
    });

    it('shows recent history on empty query and avoids collapsing the list while typing', async () => {
        const ui = mount({ allowed: true });
        document.querySelector('#searchHistoryButton').click();
        await vi.waitFor(() => expect(ui.findHistory).toHaveBeenCalledWith(''));
        expect(ui.rows()).toHaveLength(1);
        expect(document.querySelector('.search-assist-row-detail')?.textContent).toBe(
            'developer.chrome.com/docs/extensions'
        );

        const panel = document.querySelector('#searchAssistPanel');
        ui.type('Extensions');
        expect(panel.hidden).toBe(false);
        expect(panel.dataset.loading).toBe('true');
        expect(ui.rows()).toHaveLength(1);

        await vi.waitFor(() => expect(ui.findHistory).toHaveBeenCalledWith('Extensions'));
        expect(panel.dataset.loading).toBeUndefined();
    });

    it.each(['history', 'suggestion'])('cannot select stale %s rows while a new query is loading', async (kind) => {
        const ui = mount({ online: kind === 'suggestion' });
        await Promise.resolve();
        ui.type(kind === 'history' ? '@history Chrome' : 'mac screen');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));

        ui.type('different query');
        window.dispatchEvent(new Event('languageChanged'));
        expect(ui.rows()).toHaveLength(1);
        ui.rows()[0].click();
        ui.press('ArrowDown');
        ui.press('Enter');

        expect(ui.openUrl).not.toHaveBeenCalled();
        if (kind === 'history') {
            expect(ui.execute).not.toHaveBeenCalled();
        } else {
            expect(ui.execute).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ query: 'different query' })
            );
        }
    });

    it('leaves modified arrow keys available for editing the query', async () => {
        const ui = mount();
        ui.type('@history Chrome');
        await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));

        const extendSelection = new KeyboardEvent('keydown', {
            key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true
        });
        expect(ui.input.dispatchEvent(extendSelection)).toBe(true);
        expect(ui.input.hasAttribute('aria-activedescendant')).toBe(false);
    });

    it('keeps the history results scroll area within a short viewport', async () => {
        const ui = mount();
        const originalHeight = window.innerHeight;
        window.innerHeight = 350;
        ui.container.getBoundingClientRect = () => ({ bottom: 245 });
        try {
            ui.type('@history Chrome');
            await vi.waitFor(() => expect(ui.rows()).toHaveLength(1));
            expect(document.querySelector('#searchAssistPanel').style.getPropertyValue('--search-assist-available-height')).toBe('93px');
        } finally {
            window.innerHeight = originalHeight;
        }
    });

    it('reanchors the engine picker when the search layout finishes moving', () => {
        const ui = mount();
        const switcher = document.querySelector('#engineSwitcher');
        const trigger = document.querySelector('#searchEngineBtn');
        let bottom = 350;
        ui.container.getBoundingClientRect = () => ({ left: 100, top: bottom - 52, bottom, width: 600, height: 52 });
        switcher.getBoundingClientRect = () => ({ width: 600, height: 156 });
        trigger.click();
        expect(switcher.style.top).toBe('348px');
        bottom = 290;
        const arrived = new Event('transitionend', { bubbles: true });
        Object.defineProperty(arrived, 'propertyName', { value: 'transform' });
        ui.container.closest('.layout-container').dispatchEvent(arrived);
        expect(switcher.style.top).toBe('288px');
    });

    it('uses a standalone engine picker when it fits on neither side of the bar', () => {
        const ui = mount();
        const oldHeight = window.innerHeight;
        window.innerHeight = 300;
        const switcher = document.querySelector('#engineSwitcher');
        ui.container.getBoundingClientRect = () => ({ left: 100, top: 116, bottom: 168, width: 600, height: 52 });
        switcher.getBoundingClientRect = () => ({ width: 600, height: 224 });
        try {
            document.querySelector('#searchEngineBtn').click();
            expect(switcher.dataset.placement).toBe('standalone');
            expect(ui.container.classList.contains('is-sheet-open')).toBe(false);
        } finally {
            window.innerHeight = oldHeight;
        }
    });

    it('allows numeric decimals for online suggestions while still blocking domains', async () => {
        const ui = mount({ online: true });
        await Promise.resolve();
        ui.type('example.com/path');
        await new Promise((resolve) => setTimeout(resolve, 220));
        expect(ui.suggest).not.toHaveBeenCalled();

        ui.type('3.14');
        await vi.waitFor(() =>
            expect(ui.suggest).toHaveBeenCalledWith('3.14', expect.any(AbortSignal), 'duckduckgo')
        );
    });

    it('updates monochrome engine brand icon trigger and supports 2D grid keyboard navigation', async () => {
        const ui = mount();
        const trigger = document.querySelector('#searchEngineBtn');
        expect(trigger.dataset.engineIcon).toBe('default');
        expect(document.querySelector('#searchEngineLabel')).toBeNull();

        trigger.click();
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        const buttons = Array.from(document.querySelectorAll('#engineSwitcherButtons .engine-btn'));
        expect(buttons[0].dataset.engine).toBe('default');
        expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
        expect(buttons[1].querySelector('.engine-btn-icon svg')).not.toBeNull();

        document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
        );
        expect(buttons[1].dataset.engine).toBe('google');
        expect(buttons[1].classList.contains('selected')).toBe(true);
        expect(buttons[1].getAttribute('aria-pressed')).toBe('false');
        expect(buttons[0].getAttribute('aria-pressed')).toBe('true');

        // 6-column grid in default desktop viewport: index 1 (Google) -> ArrowDown -> index 7 (Ecosia)
        document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
        );
        expect(buttons[7].dataset.engine).toBe('ecosia');
        document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
        );
        expect(buttons[1].dataset.engine).toBe('google');

        document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
        await vi.waitFor(() => expect(trigger.dataset.engineIcon).toBe('google'));
        expect(trigger.querySelector('.search-engine-icon svg, svg.search-engine-icon')).not.toBeNull();
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });

    it('clears denied state and loads immediately when permission is confirmed via onHistoryAccessAdded or hasHistoryAccess', async () => {
        let onAddedListener;
        let grantedState = false;
        const findHistory = vi.fn(async () => [
            { title: 'Granted Page', url: 'https://example.com/granted' }
        ]);
        const hasHistoryAccess = vi.fn(async () => grantedState);
        // Simulate a browser where requestHistoryAccess resolves false right as permission becomes true
        const requestHistoryAccess = vi.fn(async () => {
            grantedState = true;
            return false;
        });

        document.body.replaceChildren(
            template.querySelector('#searchContainer').cloneNode(true),
            template.querySelector('#engineSwitcherOverlay').cloneNode(true)
        );
        instance = initSearch({
            ...browserServices,
            storage: {
                ...browserServices.storage,
                local: { get: vi.fn(async () => ({ searchOnlineSuggestionsEnabled: false })) }
            },
            search: {
                execute: vi.fn(async () => {}),
                historyAvailable: true,
                suggestionsAvailable: true,
                hasHistoryAccess,
                requestHistoryAccess,
                findHistory,
                suggest: vi.fn(async () => []),
                onHistoryAccessAdded(listener) {
                    onAddedListener = listener;
                    return () => {
                        onAddedListener = null;
                    };
                },
                onHistoryAccessRemoved: () => () => {},
                onHistoryVisitsRemoved: () => () => {}
            },
            openUrl: vi.fn()
        });
        const container = document.querySelector('#searchContainer');
        container.removeAttribute('inert');
        container.classList.add('show');
        document.querySelector('#searchInput').focus();

        document.querySelector('#searchHistoryButton').click();
        await vi.waitFor(() =>
            expect(document.querySelector('#searchHistoryAllow').hidden).toBe(false)
        );
        document.querySelector('#searchHistoryAllow').click();
        await vi.waitFor(() => expect(document.querySelectorAll('#searchAssistList [role="option"]')).toHaveLength(1));
        expect(findHistory).toHaveBeenCalledTimes(1);

        // Also verify external grant notification via onHistoryAccessAdded
        grantedState = true;
        onAddedListener?.();
        await vi.waitFor(() => expect(findHistory).toHaveBeenCalledTimes(2));
    });

    it('supports Chrome callback-style permissions and background fallback when page chrome.history is unattached', async () => {
        vi.resetModules();
        const originalPermissions = chrome.permissions;
        const originalHistory = chrome.history;
        const originalSendMessage = chrome.runtime.sendMessage;

        let allowed = false;
        chrome.permissions = {
            contains: vi.fn((_perm, cb) => {
                cb?.(allowed);
                return undefined;
            }),
            request: vi.fn((_perm, cb) => {
                allowed = true;
                cb?.(true);
                return undefined;
            }),
            onAdded: { addListener: vi.fn(), removeListener: vi.fn() },
            onRemoved: { addListener: vi.fn(), removeListener: vi.fn() }
        };
        delete chrome.history;
        chrome.runtime.sendMessage = vi.fn(async (msg) => {
            if (msg?.type === 'aura:history:search') {
                return {
                    ok: true,
                    items: [
                        { title: 'Fallback Item', url: 'https://example.com/fallback#section' },
                        { title: 'Duplicate Hash', url: 'https://example.com/fallback#other' }
                    ]
                };
            }
            return { ok: false };
        });

        try {
            const { browserServices: liveServices } = await import(
                '../scripts/platform/browser-services.js'
            );
            if (IS_SAFARI) {
                expect(liveServices.search.historyAvailable).toBe(false);
                expect(await liveServices.search.hasHistoryAccess()).toBe(false);
                expect(await liveServices.search.requestHistoryAccess()).toBe(false);
            } else {
                expect(await liveServices.search.hasHistoryAccess()).toBe(false);
                expect(await liveServices.search.requestHistoryAccess()).toBe(true);
                expect(await liveServices.search.hasHistoryAccess()).toBe(true);
                const results = await liveServices.search.findHistory('fallback');
                expect(results).toEqual([
                    { title: 'Fallback Item', url: 'https://example.com/fallback#section' }
                ]);
                expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
                    type: 'aura:history:search',
                    text: 'fallback'
                });
                chrome.runtime.sendMessage.mockResolvedValueOnce({ ok: true, items: [
                    { title: 'Inbox', url: 'https://example.com/app#/inbox' },
                    { title: 'Archive', url: 'https://example.com/app#/archive' },
                    { title: 'Duplicate', url: 'https://example.com/app#/inbox' }
                ] });
                expect(await liveServices.search.findHistory('app')).toEqual([
                    { title: 'Inbox', url: 'https://example.com/app#/inbox' },
                    { title: 'Archive', url: 'https://example.com/app#/archive' }
                ]);
            }
        } finally {
            chrome.permissions = originalPermissions;
            chrome.history = originalHistory;
            chrome.runtime.sendMessage = originalSendMessage;
        }
    });

    it.runIf(!IS_SAFARI)('keeps valid matches when a history response has an empty item', async () => {
        const original = chrome.permissions;
        const history = chrome.history;
        chrome.permissions = { contains: async () => true, request: async () => true };
        const valid = { url: 'https://example.test/docs', title: 'Documentation' };
        chrome.history = { search: async () => [null, valid] };
        try {
            expect(await browserServices.search.findHistory('Docs')).toEqual([valid]);
        } finally {
            chrome.permissions = original;
            chrome.history = history;
        }
    });

    it('updates search sheet backdrop tone on bright and dark wallpaper colors', () => {
        const ui = mount();
        window.dispatchEvent(
            new CustomEvent('background:applied', { detail: { color: '#9ec5d6' } })
        );
        expect(ui.container.dataset.backdropTone).toBe('light');
        expect(document.querySelector('#engineSwitcher').dataset.backdropTone).toBe('light');

        window.dispatchEvent(
            new CustomEvent('background:applied', { detail: { color: '#181a1f' } })
        );
        expect(ui.container.dataset.backdropTone).toBe('dark');
        expect(document.querySelector('#engineSwitcher').dataset.backdropTone).toBe('dark');
    });

    it('recalculates glass contrast when only the live wallpaper dimming changes', () => {
        const ui = mount();
        const root = document.documentElement;
        try {
            backgroundSystem.applyRuntimeValues({ overlay: 0 });
            backgroundSystem._emitBackgroundApplied({ type: 'color', color: '#888888' });
            expect(ui.container.dataset.backdropTone).toBe('light');
            backgroundSystem.applyRuntimeValues({ overlay: 80 });
            expect(ui.container.dataset.backdropTone).toBe('dark');
            expect(document.querySelector('#engineSwitcher').dataset.backdropTone).toBe('dark');
        } finally {
            root.style.removeProperty('--bg-overlay');
            root.style.removeProperty('--ct-wallpaper-color');
        }
    });

    it.runIf(!IS_SAFARI)('notifies pages without a history API when the worker observes deleted visits', async () => {
        const originalHistory = chrome.history;
        const runtimeListeners = new Set();
        const originalRuntime = chrome.runtime;
        let visitRemoved;
        chrome.history = { onVisitRemoved: { addListener(listener) { visitRemoved = listener; } } };
        chrome.runtime = {
            id: originalRuntime.id,
            onMessage: {
                addListener(listener) { runtimeListeners.add(listener); },
                removeListener(listener) { runtimeListeners.delete(listener); }
            },
            async sendMessage(message) {
                for (const listener of runtimeListeners) listener(message, { id: this.id });
            }
        };
        try {
            registerHistorySearchWorker();
            delete chrome.history;
            const invalidate = vi.fn();
            const stop = browserServices.search.onHistoryVisitsRemoved(invalidate);
            // Fake browser event with no actual history data.
            visitRemoved?.({ allHistory: true });
            await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
            stop();
            visitRemoved?.({ allHistory: true });
            await Promise.resolve();
            expect(invalidate).toHaveBeenCalledTimes(1);
        } finally {
            chrome.history = originalHistory;
            chrome.runtime = originalRuntime;
        }
    });

    it('filters malformed suggestions and deduplicates equivalent spelling without losing distinct rows', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([
            'ca', ['café', 'CAFÉ', 'cafe\u0301', 'Café', 'CAFÉ ', '\uD800', 'catalog']
        ]))));
        try {
            expect(await browserServices.search.suggest('ca')).toEqual(['café', 'catalog']);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
