import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';

function mountContextMenuDom() {
    document.body.innerHTML = `
        <button type="button" id="openerBtn">Open Menu</button>
        <input type="text" id="externalInput" />
        <div class="quicklink-context-menu" id="quicklinkContextMenu" data-modal="true" role="menu" aria-label="" aria-hidden="true"></div>
    `;
    return {
        openerBtn: document.getElementById('openerBtn'),
        externalInput: document.getElementById('externalInput'),
        menuEl: document.getElementById('quicklinkContextMenu')
    };
}

async function freshContextMenu() {
    vi.resetModules();
    vi.doMock('../scripts/platform/i18n.js', () => ({
        t: (key) => key
    }));
    const storeMod = await import('../scripts/domains/quicklinks/store.js');
    const menuMod = await import('../scripts/domains/quicklinks/context-menu.js');
    return { store: storeMod.store, contextMenu: menuMod.contextMenu };
}

describe('ContextMenu aria-hidden focus management', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('moves focus out of context menu before setting aria-hidden="true" on item click, Tab, wheel, and close()', async () => {
        setStorageData(
            {
                storageVersion: 4,
                quicklinksItems: [],
                quicklinksDockPins: []
            },
            'sync'
        );

        const { openerBtn, menuEl } = mountContextMenuDom();
        const { store, contextMenu } = await freshContextMenu();
        await store.init();
        contextMenu.init();

        let activeElDuringAriaHidden = null;
        let menuContainedFocusDuringAriaHidden = false;
        const originalSetAttribute = menuEl.setAttribute.bind(menuEl);
        menuEl.setAttribute = (name, value) => {
            if (name === 'aria-hidden' && value === 'true') {
                activeElDuringAriaHidden = document.activeElement;
                menuContainedFocusDuringAriaHidden = menuEl.contains(document.activeElement);
            }
            return originalSetAttribute(name, value);
        };

        const item = {
            _id: 'qlink_1',
            title: 'Test Link',
            url: 'https://example.com',
            isSystemItem: false
        };

        // 1. Clicking a focused context-menu item must clear focus before aria-hidden="true".
        openerBtn.focus();
        contextMenu.show(
            { clientX: 100, clientY: 100, stopPropagation: vi.fn() },
            item,
            { onAddToDock: vi.fn() },
            'launchpad'
        );
        vi.advanceTimersByTime(20);
        const firstMenuItem = menuEl.querySelector('.context-menu-item');
        expect(document.activeElement).toBe(firstMenuItem);

        firstMenuItem.click();
        expect(menuContainedFocusDuringAriaHidden).toBe(false);
        expect(activeElDuringAriaHidden).toBe(openerBtn);

        // 2. Pressing Tab while open closes menu and moves focus out before aria-hidden="true".
        openerBtn.focus();
        contextMenu.show(
            { clientX: 100, clientY: 100, stopPropagation: vi.fn() },
            item,
            { onAddToDock: vi.fn() },
            'launchpad'
        );
        vi.advanceTimersByTime(20);
        expect(menuEl.contains(document.activeElement)).toBe(true);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        expect(menuContainedFocusDuringAriaHidden).toBe(false);
        expect(activeElDuringAriaHidden).toBe(openerBtn);

        // 3. Wheel dismissal also moves focus out before aria-hidden="true".
        openerBtn.focus();
        contextMenu.show(
            { clientX: 100, clientY: 100, stopPropagation: vi.fn() },
            item,
            { onAddToDock: vi.fn() },
            'launchpad'
        );
        vi.advanceTimersByTime(20);
        document.dispatchEvent(new WheelEvent('wheel', { deltaY: 20, bubbles: true }));
        expect(menuContainedFocusDuringAriaHidden).toBe(false);

        // 4. Direct close() without a focused opener blurs focus out of menu before aria-hidden="true".
        document.body.focus();
        contextMenu.show(
            { clientX: 100, clientY: 100, stopPropagation: vi.fn() },
            item,
            { onAddToDock: vi.fn() },
            'launchpad'
        );
        vi.advanceTimersByTime(20);
        expect(menuEl.contains(document.activeElement)).toBe(true);
        contextMenu.close();
        expect(menuContainedFocusDuringAriaHidden).toBe(false);

        contextMenu.destroy();
        store.destroy();
    });

    it('preserves external focus when an item callback intentionally focuses another element', async () => {
        setStorageData(
            {
                storageVersion: 4,
                quicklinksItems: [],
                quicklinksDockPins: []
            },
            'sync'
        );

        const { openerBtn, externalInput, menuEl } = mountContextMenuDom();
        const { store, contextMenu } = await freshContextMenu();
        await store.init();
        contextMenu.init();

        openerBtn.focus();
        contextMenu.show(
            { clientX: 100, clientY: 100, stopPropagation: vi.fn() },
            { _id: 'qlink_2', title: 'Edit Me', url: 'https://example.com' },
            {
                onEdit: () => {
                    externalInput.focus();
                }
            },
            'launchpad'
        );
        vi.advanceTimersByTime(20);

        const editBtn = menuEl.querySelector('.context-menu-item[data-action="edit"]');
        expect(editBtn).not.toBeNull();
        editBtn.click();

        expect(document.activeElement).toBe(externalInput);
        expect(menuEl.getAttribute('aria-hidden')).toBe('true');

        contextMenu.destroy();
        store.destroy();
    });
});
