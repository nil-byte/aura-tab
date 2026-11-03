import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';
import { MacWindowBase } from '../../scripts/platform/mac-window-base.js';
import { modalLayer } from '../../scripts/platform/modal-layer.js';
import { toast } from '../../scripts/shared/toast.js';

function dispatchMouse(target, type) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
}

function mountWindowDom({ overlayId = 'testOverlay', windowId = 'testWindow' } = {}) {
    document.body.insertAdjacentHTML('beforeend', `
        <div class="mac-window-overlay" id="${overlayId}" aria-hidden="true">
            <div class="mac-window" id="${windowId}">
                <div class="mac-titlebar"></div>
                <div class="mac-window-controls">
                    <button type="button" class="mac-window-btn mac-window-btn--close"></button>
                    <button type="button" class="mac-window-btn mac-window-btn--minimize"></button>
                    <button type="button" class="mac-window-btn mac-window-btn--expand"></button>
                </div>
            </div>
        </div>
    `);
}

class TestWindow extends MacWindowBase {
    constructor() {
        super();
        this._initializeBase();
    }

    _getModalId() {
        return 'test-window';
    }

    _getOverlayId() {
        return 'testOverlay';
    }

    _getWindowId() {
        return 'testWindow';
    }
}

describe('toast', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        modalLayer.destroy();
    });

    afterEach(() => {
        modalLayer.destroy();
        document.body.innerHTML = '';
    });

    it('keeps dismissible windows open when clicking a toast action', async () => {
        setStorageData({ macSettingsDismissOnOutsideClick: true }, 'sync');
        mountWindowDom();

        const windowInstance = new TestWindow();
        windowInstance.open();
        await vi.waitFor(() => {
            expect(windowInstance._dismissOnOutsideClick).toBe(true);
        });

        const onClick = vi.fn();
        toast('Clear cached images?', {
            duration: 5000,
            action: {
                label: 'Clear',
                onClick
            }
        });

        const actionButton = document.querySelector('.toast-action');
        expect(actionButton).toBeTruthy();

        dispatchMouse(actionButton, 'mousedown');
        dispatchMouse(actionButton, 'click');

        expect(onClick).toHaveBeenCalledTimes(1);
        expect(windowInstance.isOpen).toBe(true);
    });
});
