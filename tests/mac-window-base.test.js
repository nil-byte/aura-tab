import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';
import { MacWindowBase } from '../scripts/platform/mac-window-base.js';
import { modalLayer } from '../scripts/platform/modal-layer.js';
import { WindowDragController } from '../scripts/platform/window-interaction.js';

function dispatchMousedown(target) {
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
}

async function flushAsync() {
    await Promise.resolve();
    await Promise.resolve();
}

function createDeferred() {
    let resolve;
    const promise = new Promise((resolver) => {
        resolve = resolver;
    });
    return { promise, resolve };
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

function mountOpenerButton() {
    document.body.insertAdjacentHTML('beforeend', `
        <button type="button" id="opener">Open</button>
    `);
    return document.getElementById('opener');
}

function getZIndex(id) {
    return Number(document.getElementById(id)?.style.zIndex || 0);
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

class DeferredTestWindow extends MacWindowBase {
    constructor({ modalId, overlayId, windowId, readyPromise }) {
        super();
        this._modalId = modalId;
        this._overlayId = overlayId;
        this._windowId = windowId;
        this._readyPromise = readyPromise;
        this._initializeBase();
    }

    _getModalId() {
        return this._modalId;
    }

    _getOverlayId() {
        return this._overlayId;
    }

    _getWindowId() {
        return this._windowId;
    }

    async _loadBehaviorSettings() {
        await this._readyPromise;
        this._dismissOnOutsideClick = true;
    }
}

describe('mac-window-base', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        modalLayer.destroy();
    });

    afterEach(() => {
        modalLayer.destroy();
    });

    it('first open should adopt async outside-click setting and close on blank click', async () => {
        setStorageData({ macSettingsDismissOnOutsideClick: true }, 'sync');
        mountWindowDom();

        const testWindow = new TestWindow();
        testWindow.open();
        await vi.waitFor(() => expect(testWindow._dismissOnOutsideClick).toBe(true));

        expect(testWindow.isOpen).toBe(true);

        dispatchMousedown(document.body);
        expect(testWindow.isOpen).toBe(false);
    });

    it('overlay click should be treated as outside window hit area', async () => {
        setStorageData({ macSettingsDismissOnOutsideClick: true }, 'sync');
        mountWindowDom();

        const testWindow = new TestWindow();
        testWindow.open();
        await vi.waitFor(() => expect(testWindow._dismissOnOutsideClick).toBe(true));

        const overlay = document.getElementById('testOverlay');
        dispatchMousedown(overlay);
        expect(testWindow.isOpen).toBe(false);
    });

    it('late settings resolve should not steal top layer from newer open window', async () => {
        const firstReady = createDeferred();
        const secondReady = createDeferred();

        mountWindowDom({ overlayId: 'firstOverlay', windowId: 'firstWindow' });
        mountWindowDom({ overlayId: 'secondOverlay', windowId: 'secondWindow' });

        const firstWindow = new DeferredTestWindow({
            modalId: 'first-window',
            overlayId: 'firstOverlay',
            windowId: 'firstWindow',
            readyPromise: firstReady.promise
        });
        const secondWindow = new DeferredTestWindow({
            modalId: 'second-window',
            overlayId: 'secondOverlay',
            windowId: 'secondWindow',
            readyPromise: secondReady.promise
        });

        firstWindow.open();
        secondWindow.open();

        secondReady.resolve();
        await flushAsync();

        expect(getZIndex('secondOverlay')).toBeGreaterThan(getZIndex('firstOverlay'));

        firstReady.resolve();
        await flushAsync();

        expect(getZIndex('secondOverlay')).toBeGreaterThan(getZIndex('firstOverlay'));

        firstWindow.destroy();
        secondWindow.destroy();
    });

    it('restores focus before hiding the overlay from assistive tech', async () => {
        mountWindowDom();
        const opener = mountOpenerButton();
        opener.focus();

        const testWindow = new TestWindow();
        testWindow.open();

        const overlay = document.getElementById('testOverlay');
        const closeBtn = overlay.querySelector('.mac-window-btn--close');
        closeBtn.focus();

        let activeElementWhenHidden = null;
        const originalSetAttribute = overlay.setAttribute.bind(overlay);
        overlay.setAttribute = (name, value) => {
            if (name === 'aria-hidden' && value === 'true') {
                activeElementWhenHidden = document.activeElement;
            }
            return originalSetAttribute(name, value);
        };

        testWindow.close();

        expect(activeElementWhenHidden).toBe(opener);
        expect(overlay.contains(activeElementWhenHidden)).toBe(false);
    });

    it('restores opener focus even if focus already left the overlay before close', () => {
        mountWindowDom();
        const opener = mountOpenerButton();
        const outside = document.createElement('button');
        outside.type = 'button';
        outside.id = 'outside';
        document.body.appendChild(outside);
        opener.focus();

        const testWindow = new TestWindow();
        testWindow.open();

        outside.focus();
        testWindow.close();

        expect(document.activeElement).toBe(opener);
    });

    it('falls back to another safe control when opener was removed before close', () => {
        mountWindowDom();
        const opener = mountOpenerButton();
        const fallback = document.createElement('button');
        fallback.type = 'button';
        fallback.id = 'fallback';
        document.body.appendChild(fallback);
        opener.focus();

        const testWindow = new TestWindow();
        testWindow.open();

        const overlay = document.getElementById('testOverlay');
        const closeBtn = overlay.querySelector('.mac-window-btn--close');
        closeBtn.focus();
        opener.remove();

        testWindow.close();

        expect(document.activeElement).toBe(fallback);
    });
});

function dispatchPointer(target, type, { clientX = 0, clientY = 0, button = 0, pointerId = 1 } = {}) {
    const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        button
    });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    Object.defineProperty(event, 'pointerType', { value: 'mouse' });
    target.dispatchEvent(event);
}

describe('WindowDragController', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        document.body.style.userSelect = '';
    });

    it('drags via titlebar, updates CSS drag variables, and clamps within viewport', () => {
        mountWindowDom();
        const win = document.getElementById('testWindow');
        const titlebar = win.querySelector('.mac-titlebar');
        const onDragStart = vi.fn();
        const onDragEnd = vi.fn();
        const onBringToFront = vi.fn();

        win.getBoundingClientRect = () => ({
            left: 10,
            right: 410,
            top: -50,
            bottom: 250,
            width: 400,
            height: 300
        });

        const drag = new WindowDragController({
            window: win,
            handle: titlebar,
            onDragStart,
            onDragEnd,
            onBringToFront
        });

        dispatchPointer(titlebar, 'pointerdown', { clientX: 100, clientY: 100 });
        dispatchPointer(titlebar, 'pointermove', { clientX: 140, clientY: 120 });

        expect(onBringToFront).toHaveBeenCalledTimes(1);
        expect(onDragStart).toHaveBeenCalledTimes(1);
        expect(win.classList.contains('is-user-dragging')).toBe(true);
        expect(win.style.getPropertyValue('--mac-window-drag-x')).toBe('40px');
        expect(win.style.getPropertyValue('--mac-window-drag-y')).toBe('20px');

        dispatchPointer(titlebar, 'pointerup', { clientX: 140, clientY: 120 });

        expect(onDragEnd).toHaveBeenCalledTimes(1);
        expect(win.classList.contains('is-user-dragging')).toBe(false);
        expect(win.style.getPropertyValue('--mac-window-drag-y')).toBe('70px');

        drag.destroy();
    });

    it('ignores pointer events inside excluded window controls', () => {
        mountWindowDom();
        const win = document.getElementById('testWindow');
        const titlebar = win.querySelector('.mac-titlebar');
        const controls = win.querySelector('.mac-window-controls');
        titlebar.appendChild(controls);
        const closeBtn = win.querySelector('.mac-window-btn--close');
        const onDragStart = vi.fn();

        const drag = new WindowDragController({
            window: win,
            handle: titlebar,
            onDragStart
        });

        dispatchPointer(closeBtn, 'pointerdown', { clientX: 10, clientY: 10 });
        dispatchPointer(titlebar, 'pointermove', { clientX: 80, clientY: 80 });
        dispatchPointer(titlebar, 'pointerup', { clientX: 80, clientY: 80 });

        expect(onDragStart).not.toHaveBeenCalled();
        expect(win.style.getPropertyValue('--mac-window-drag-x')).toBe('0px');
        expect(win.style.getPropertyValue('--mac-window-drag-y')).toBe('0px');

        drag.destroy();
    });

    it('detaches listeners on destroy so subsequent pointer events do nothing', () => {
        mountWindowDom();
        const win = document.getElementById('testWindow');
        const titlebar = win.querySelector('.mac-titlebar');
        const onDragStart = vi.fn();

        const drag = new WindowDragController({
            window: win,
            handle: titlebar,
            onDragStart
        });
        drag.destroy();

        dispatchPointer(titlebar, 'pointerdown', { clientX: 10, clientY: 10 });
        dispatchPointer(titlebar, 'pointermove', { clientX: 80, clientY: 80 });
        dispatchPointer(titlebar, 'pointerup', { clientX: 80, clientY: 80 });

        expect(onDragStart).not.toHaveBeenCalled();
        expect(win.classList.contains('is-user-dragging')).toBe(false);
    });
});
