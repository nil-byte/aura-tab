import { browserServices } from './browser-services.js';

import { DisposableComponent } from './lifecycle.js';
import { modalLayer, ModalLayerManager } from './modal-layer.js';
import { blurActiveElementWithin, restoreFocus } from '../shared/focus-restoration.js';
import { WindowDragController, WindowResizeController } from './window-interaction.js';
import { SYNC_SETTINGS_DEFAULTS } from './settings-contract.js';

export class MacWindowBase extends DisposableComponent {
    constructor() {
        super();

        this._isOpen = false;

        this._previousActiveElement = null;

        this._dismissOnOutsideClick = false;

        this._isExpanded = false;

        /** @type {{ width: string, height: string } | null} */
        this._preExpandSize = null;

        this._overlay = null;

        this._window = null;

        this._titlebar = null;

        this._dragController = null;

        this._resizeController = null;

        this._behaviorSettingsReady = Promise.resolve();

        /** @type {(() => void) | null} */
        this._focusTrapRemover = null;
        this._behaviorStorageHandler = null;
    }

    /** @returns {string} */
    _getModalId() {
        throw new Error(`[${this.constructor.name}] Subclass must implement _getModalId()`);
    }

    /** @returns {string} */
    _getOverlayId() {
        throw new Error(`[${this.constructor.name}] Subclass must implement _getOverlayId()`);
    }

    /** @returns {string} */
    _getWindowId() {
        throw new Error(`[${this.constructor.name}] Subclass must implement _getWindowId()`);
    }

    _getTitlebarSelector() {
        return '.mac-titlebar';
    }

    _getCloseButtonSelector() {
        return '.mac-window-btn--close';
    }

    _getMinimizeButtonSelector() {
        return '.mac-window-btn--minimize';
    }

    _getExpandButtonSelector() {
        return '.mac-window-btn--expand';
    }

    _getResizeHandlesSelector() {
        return null;
    }

    _getBehaviorSettingsKey() {
        return 'macSettingsDismissOnOutsideClick';
    }

    _getOpenEventName() {
        return `${this._getModalId()}:open`;
    }

    _getCloseEventName() {
        return `${this._getModalId()}:close`;
    }

    _getDragOptions() {
        return {
            excludeSelector:
                '.mac-window-controls, button, input, select, textarea, a, label, [role="button"], .mac-popup-trigger, .photos-density-control, .mac-content-header-actions',
            clampToViewport: true
        };
    }

    _getResizeOptions() {
        return null;
    }

    _onBeforeOpen() {}

    _onAfterOpen() {}

    _onBeforeClose() {}

    _onAfterClose() {}

    _resetState() {}

    _initializeBase() {
        this._overlay = document.getElementById(this._getOverlayId());
        this._window = document.getElementById(this._getWindowId());

        if (!this._overlay || !this._window) {
            console.error(
                `[${this.constructor.name}] DOM elements not found: overlay=${this._getOverlayId()}, window=${this._getWindowId()}`
            );
            return false;
        }

        this._titlebar = this._window.querySelector(this._getTitlebarSelector());

        this._behaviorSettingsReady = this._loadBehaviorSettings();

        this._setupBehaviorSettingsListener();

        this._bindBaseEvents();

        this._setupDragAndResize();

        this._markInitialized();
        return true;
    }

    async _loadBehaviorSettings() {
        try {
            const key = this._getBehaviorSettingsKey();
            const fallback = Object.hasOwn(SYNC_SETTINGS_DEFAULTS, key)
                ? SYNC_SETTINGS_DEFAULTS[key]
                : false;
            const { [key]: value = fallback } = await browserServices.storage.sync.get({
                [key]: fallback
            });
            this._dismissOnOutsideClick = value === true;
        } catch {}
    }

    _setupBehaviorSettingsListener() {
        try {
            if (this._behaviorStorageHandler) return;
            const key = this._getBehaviorSettingsKey();
            const handler = (changes, areaName) => {
                if (areaName !== 'sync') return;
                if (!changes[key]) return;

                this._dismissOnOutsideClick = changes[key].newValue === true;

                if (this._isOpen && this._overlay) {
                    this._registerModalLayer();
                }
            };
            this._behaviorStorageHandler = handler;
            browserServices.storage.addChangeListener(handler);
            this._addDisposable(() => {
                if (!this._behaviorStorageHandler) return;
                browserServices.storage.removeChangeListener(handler);
                if (this._behaviorStorageHandler === handler) {
                    this._behaviorStorageHandler = null;
                }
            });
        } catch {}
    }

    _registerModalLayer() {
        if (!this._overlay || !this._window) return;

        modalLayer.register(
            this._getModalId(),
            ModalLayerManager.LEVEL.OVERLAY,
            this._overlay,
            () => this.close(),
            {
                dismissOnOutsideClick: this._dismissOnOutsideClick,
                hitTestElement: this._window,
                zIndexElement: this._overlay
            }
        );
    }

    _bindBaseEvents() {
        if (!this._window) return;

        const closeBtn = this._window.querySelector(this._getCloseButtonSelector());
        if (closeBtn) {
            this._events.add(closeBtn, 'click', () => this.close());
        }

        const minimizeBtn = this._window.querySelector(this._getMinimizeButtonSelector());
        if (minimizeBtn) {
            this._events.add(minimizeBtn, 'click', () => this.minimize());
        }

        const expandBtn = this._window.querySelector(this._getExpandButtonSelector());
        if (expandBtn) {
            this._events.add(expandBtn, 'click', () => this._toggleExpanded());
        }

        this._events.add(this._window, 'mousedown', () => {
            modalLayer.bringToFront(this._getModalId());
        });
    }

    _setupDragAndResize() {
        const modalId = this._getModalId();

        if (this._titlebar && this._window) {
            const dragOptions = this._getDragOptions();
            this._dragController = new WindowDragController({
                window: this._window,
                handle: this._titlebar,
                onBringToFront: () => modalLayer.bringToFront(modalId),
                ...dragOptions
            });
        }

        const resizeSelector = this._getResizeHandlesSelector();
        const resizeOptions = this._getResizeOptions();

        if (resizeSelector && resizeOptions && this._window) {
            const resizeHandles = this._window.querySelectorAll(resizeSelector);
            if (resizeHandles.length > 0) {
                this._resizeController = new WindowResizeController({
                    window: this._window,
                    handles: resizeHandles,
                    onBringToFront: () => modalLayer.bringToFront(modalId),
                    ...resizeOptions
                });
            }
        }
    }

    _toggleExpanded() {
        if (!this._window) return;
        const nextExpanded = !this._isExpanded;
        if (nextExpanded) {
            this._preExpandSize = {
                width: this._window.style.width,
                height: this._window.style.height
            };
            this._window.style.width = '';
            this._window.style.height = '';
        } else if (this._preExpandSize) {
            this._window.style.width = this._preExpandSize.width;
            this._window.style.height = this._preExpandSize.height;
            this._preExpandSize = null;
        }
        this._isExpanded = nextExpanded;
        this._window.classList.toggle('is-expanded', this._isExpanded);
    }

    /**
     * @param {HTMLElement | null} menuEl
     * @param {string} itemSelector
     * @param {(item: HTMLElement) => void} onActivate
     */
    _bindSidebarKeyboardNav(menuEl, itemSelector, onActivate) {
        if (!menuEl) return;
        this._events.add(menuEl, 'keydown', (e) => {
            const target = e.target instanceof HTMLElement ? e.target.closest(itemSelector) : null;
            if (!(target instanceof HTMLElement)) return;

            const items = Array.from(menuEl.querySelectorAll(itemSelector)).filter(
                (el) => el instanceof HTMLElement && !el.hasAttribute('disabled')
            );
            if (items.length === 0) return;

            const currentIndex = items.indexOf(target);
            if (currentIndex === -1) return;

            let nextIndex;
            switch (e.key) {
                case 'ArrowDown':
                    nextIndex = (currentIndex + 1) % items.length;
                    break;
                case 'ArrowUp':
                    nextIndex = (currentIndex - 1 + items.length) % items.length;
                    break;
                case 'Home':
                    nextIndex = 0;
                    break;
                case 'End':
                    nextIndex = items.length - 1;
                    break;
                default:
                    return;
            }

            e.preventDefault();
            const nextItem = items[nextIndex];
            if (nextItem instanceof HTMLElement) {
                nextItem.focus();
                onActivate(nextItem);
            }
        });
    }

    /**
     * @param {HTMLElement | null} scrollEl
     * @param {HTMLElement | null} targetEl
     */
    _bindScrollEdge(scrollEl, targetEl) {
        if (!scrollEl || !targetEl) return;
        let isScrolled = null;
        const sync = () => {
            const next = scrollEl.scrollTop > 4;
            if (next === isScrolled) return;
            isScrolled = next;
            targetEl.classList.toggle('is-scrolled', next);
        };
        sync();
        this._events.add(scrollEl, 'scroll', sync, { passive: true });
    }

    get isOpen() {
        return this._isOpen;
    }

    open() {
        if (this._isOpen || !this._overlay) return;

        this._previousActiveElement = document.activeElement;

        this._onBeforeOpen();

        window.dispatchEvent(new CustomEvent(this._getOpenEventName()));

        this._isOpen = true;

        this._dragController?.resetPosition();

        this._overlay.classList.add('visible');
        this._overlay.setAttribute('aria-hidden', 'false');

        this._registerModalLayer();

        this._onAfterOpen();

        this._timers.requestAnimationFrame('window-open-focus', () => {
            if (!this._isOpen) return;
            const closeBtn = this._window?.querySelector(this._getCloseButtonSelector());
            if (closeBtn instanceof HTMLElement) {
                closeBtn.focus();
            }
        });

        modalLayer.bringToFront(this._getModalId());

        this._attachFocusTrap();

        // Windows that are lazily created/opened can race storage I/O on first open.
        // Re-register after settings load so outside-click behavior is always correct
        // without changing the current stacking order.
        void this._behaviorSettingsReady.then(() => {
            if (!this._isOpen) return;
            this._registerModalLayer();
        });
    }

    minimize() {
        this._hide();
    }

    close() {
        this._hide();
        this._resetState();
        if (!this._isExpanded && this._preExpandSize && this._window) {
            this._window.style.width = this._preExpandSize.width;
            this._window.style.height = this._preExpandSize.height;
        }
        this._preExpandSize = null;
    }

    _hide() {
        if (!this._isOpen || !this._overlay) return;

        this._onBeforeClose();

        this._isOpen = false;

        this._timers.cancelAnimationFrame('window-open-focus');
        this._detachFocusTrap();

        const prev = this._previousActiveElement;
        this._previousActiveElement = null;

        restoreFocus(prev, { excludeRoot: this._overlay });
        blurActiveElementWithin(this._overlay);

        this._overlay.classList.remove('visible');
        this._overlay.setAttribute('aria-hidden', 'true');

        modalLayer.unregister(this._getModalId());

        window.dispatchEvent(new CustomEvent(this._getCloseEventName()));

        this._onAfterClose();
    }

    toggle() {
        if (this._isOpen) {
            this.close();
        } else {
            this.open();
        }
    }

    _attachFocusTrap() {
        this._detachFocusTrap();
        const handler = (e) => {
            if (!this._isOpen || e.key !== 'Tab' || !this._window) return;

            const selector = [
                'button:not([disabled])',
                '[href]',
                'input:not([disabled])',
                'select:not([disabled])',
                'textarea:not([disabled])',
                '[tabindex]:not([tabindex="-1"])'
            ].join(', ');

            const nodes = /** @type {HTMLElement[]} */ (
                Array.from(this._window.querySelectorAll(selector)).filter((el) => {
                    if (!(el instanceof HTMLElement)) return false;
                    if (el.hasAttribute('disabled')) return false;
                    return el.getClientRects().length > 0;
                })
            );
            if (nodes.length === 0) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }

            const active = document.activeElement;
            const first = nodes[0];
            const last = nodes[nodes.length - 1];

            if (!this._window.contains(active)) {
                e.preventDefault();
                first.focus();
                return;
            }

            const idx = active instanceof HTMLElement ? nodes.indexOf(active) : -1;
            if (e.shiftKey) {
                if (idx <= 0) {
                    e.preventDefault();
                    last.focus();
                }
            } else if (idx === -1 || idx >= nodes.length - 1) {
                e.preventDefault();
                first.focus();
            }
        };
        this._focusTrapRemover = this._events.add(document, 'keydown', handler, true);
    }

    _detachFocusTrap() {
        if (this._focusTrapRemover) {
            this._focusTrapRemover();
            this._focusTrapRemover = null;
        }
    }

    destroy() {
        this.close();

        this._dragController?.destroy();
        this._dragController = null;

        this._resizeController?.destroy();
        this._resizeController = null;

        super.destroy();
    }
}
