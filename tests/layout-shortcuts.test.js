import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';

const mocks = vi.hoisted(() => ({
    launchpadToggle: vi.fn()
}));

vi.mock('../scripts/domains/quicklinks/launchpad.js', () => ({
    launchpad: {
        toggle: mocks.launchpadToggle
    }
}));

import { LayoutManager } from '../scripts/domains/layout.js';

function setupDom() {
    document.body.innerHTML = `
        <div class="layout-container">
            <div id="searchContainer" inert><input id="searchInput" /></div>
        </div>
        <button id="searchToggleBtn" tabindex="-1"></button>
        <button id="settingsBtn"></button>
    `;
}

function createKeyEvent(init = {}) {
    return new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        ...init
    });
}

describe('layout shortcuts', () => {
    beforeEach(() => {
        setupDom();
        mocks.launchpadToggle.mockReset();
    });

    it('opens launchpad with configured shortcut', () => {
        const manager = new LayoutManager();
        manager._shortcuts = {
            focusSearch: 'Alt+KeyL',
            openLaunchpad: 'Alt+Period'
        };

        const event = createKeyEvent({ key: '.', code: 'Period', altKey: true });
        manager._handleKeydown(event);

        expect(event.defaultPrevented).toBe(true);
        expect(mocks.launchpadToggle).toHaveBeenCalledWith({ focusSearch: true });
    });

    it('dismisses search overlays before the Launchpad shortcut opens a new overlay', () => {
        const manager = new LayoutManager();
        manager._shortcuts = { focusSearch: 'Alt+KeyL', openLaunchpad: 'Alt+Period' };
        manager.toggleSearch(true, false);
        const dismiss = vi.fn();
        document.querySelector('#searchContainer').addEventListener('search:hidden', dismiss);
        manager._handleKeydown(createKeyEvent({ key: '.', code: 'Period', altKey: true }));

        expect(dismiss).toHaveBeenCalledTimes(1);
        expect(dismiss.mock.invocationCallOrder[0]).toBeLessThan(mocks.launchpadToggle.mock.invocationCallOrder[0]);
        expect(manager.isSearchActive).toBe(true);
        manager.destroy();
    });

    it.each([
        ['Ctrl+Slash', '/', 'Slash'],
        ['Ctrl+Space', ' ', 'Space']
    ])('honors the configured %s Launchpad shortcut from the page', async (shortcut, key, code) => {
        setStorageData({ 'shortcuts.openLaunchpad': shortcut });
        const manager = new LayoutManager();
        await manager.init();
        try {
            const openSettings = vi.fn();
            document.getElementById('settingsBtn').addEventListener('click', openSettings);

            const event = createKeyEvent({ key, code, ctrlKey: true });
            document.body.dispatchEvent(event);

            expect(mocks.launchpadToggle).toHaveBeenCalledWith({ focusSearch: true });
            expect(event.defaultPrevented).toBe(true);
            expect(manager.isSearchActive).toBe(false);
            expect(openSettings).not.toHaveBeenCalled();
        } finally {
            manager.destroy();
        }
    });

    it('focuses search with configured shortcut', () => {
        const manager = new LayoutManager();
        manager._shortcuts = {
            focusSearch: 'Alt+KeyL',
            openLaunchpad: 'Alt+Period'
        };
        const toggleSearchSpy = vi.spyOn(manager, 'toggleSearch').mockImplementation(() => {});

        const event = createKeyEvent({ key: 'l', code: 'KeyL', altKey: true });
        manager._handleKeydown(event);

        expect(event.defaultPrevented).toBe(true);
        expect(toggleSearchSpy).toHaveBeenCalledWith(true, true, { focus: true });
    });

    it('rolls back optimistic search visibility when persistence fails', async () => {
        const manager = new LayoutManager();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        chrome.storage.sync.set.mockRejectedValueOnce(new Error('quota'));

        manager.toggleSearch(true, true);
        expect(manager.isSearchActive).toBe(true);

        await vi.waitFor(() => expect(manager.isSearchActive).toBe(false));
        expect(
            document.querySelector('.layout-container')?.classList.contains('search-active')
        ).toBe(false);
        expect(errorSpy).toHaveBeenCalledTimes(1);

        errorSpy.mockRestore();
        manager.destroy();
    });
});

it('leaves Space on history buttons to native activation', () => {
    document.body.innerHTML =
        '<button id="searchHistoryAllow">Allow</button><button id="settingsBtn">Settings</button>';
    const manager = new LayoutManager();
    const history = document.querySelector('#searchHistoryAllow');
    const openSettings = vi.fn();
    document.querySelector('#settingsBtn').addEventListener('click', openSettings);
    history.focus();
    const event = createKeyEvent({ key: ' ', code: 'Space' });
    manager._handleKeydown(event);
    expect(event.defaultPrevented).toBe(false);
    expect(openSettings).not.toHaveBeenCalled();
    manager.destroy();
});

it('keeps search focused during IME Escape and returns focus to its toggle on Escape', async () => {
    setupDom();
    const manager = new LayoutManager();
    await manager.init();
    try {
        manager.toggleSearch(true, false);
        const search = document.getElementById('searchContainer');
        const input = document.getElementById('searchInput');
        expect(search.hasAttribute('inert')).toBe(false);
        input.focus();
        input.dispatchEvent(createKeyEvent({ key: 'Escape', isComposing: true }));
        expect(document.activeElement).toBe(input);
        expect(manager.isSearchActive).toBe(true);

        input.dispatchEvent(createKeyEvent({ key: 'Escape' }));
        expect(search.hasAttribute('inert')).toBe(true);
        expect(document.activeElement).toBe(document.getElementById('searchToggleBtn'));
    } finally {
        manager.destroy();
    }
});
