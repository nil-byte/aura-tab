const MODAL_LAYER_GUARD_SYMBOL = Symbol.for('aura.modalLayer.ignoreMousedown');

export class ModalLayerManager {
    #modals = new Map();

    #initialized = false;

    #boundMousedownHandler = null;

    #boundClickHandler = null;

    #boundKeydownHandler = null;

    #boundMouseupHandler = null;

    #shouldBlockClick = false;

    #getCompositeScope(el) {
        if (!el || !(el instanceof Element)) return null;
        return el.closest('.search-container') || el.closest('.launchpad-search-bar') || null;
    }

    #isTextEditingElement(el) {
        if (!el || !(el instanceof Element)) return false;
        const tag = el.tagName;
        if (tag === 'TEXTAREA') return true;
        if (tag === 'INPUT') {
            const type = /** @type {HTMLInputElement} */ (el).type?.toLowerCase?.() || 'text';
            return ['text', 'search', 'url', 'email', 'tel', 'password', 'number'].includes(type);
        }
        return Boolean(/** @type {any} */ (el).isContentEditable);
    }

    #isInteractiveTarget(target) {
        const el = target instanceof Element ? target : null;
        if (!el) return false;
        if (el.closest('.toast-container, .toast')) return true;
        // The sortable Dock uses list items with delegated click activation.
        if (el.closest('#quicklinksList .quicklink-item')) return true;
        return Boolean(
            el.closest(
                'a[href], button, input, select, textarea, label, summary, [role="button"], [role="menuitem"], [role="option"], [role="link"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])'
            )
        );
    }

    #maybeBlurActiveTextInput(e) {
        const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
        if (!this.#isTextEditingElement(activeEl)) return false;

        const targetEl = e.target instanceof Element ? e.target : null;
        if (!targetEl) return false;

        if (activeEl?.contains(targetEl)) return false;

        const scope = this.#getCompositeScope(activeEl);
        if (scope && scope.contains(targetEl)) return false;

        if (this.#isInteractiveTarget(targetEl)) return false;

        try {
            /** @type {any} */ (activeEl).blur?.();
        } catch {}

        this.#shouldBlockClick = true;
        e.stopPropagation();
        return true;
    }

    static LEVEL = {
        BASE: 0,
        OVERLAY: 1, // Launchpad, Settings
        CONTEXT_MENU: 2, // context menu, dropdown menu
        DIALOG: 3, // dialog
        SYSTEM: 4 // system-level notifications
    };

    static #Z_INDEX_BANDS = {
        [ModalLayerManager.LEVEL.OVERLAY]: { start: 400, end: 499 },
        [ModalLayerManager.LEVEL.DIALOG]: { start: 500, end: 699 },
        [ModalLayerManager.LEVEL.CONTEXT_MENU]: { start: 950, end: 979 },
        [ModalLayerManager.LEVEL.SYSTEM]: { start: 980, end: 999 }
    };

    #zIndexCounters = new Map();

    constructor() {
        this.#boundMousedownHandler = this.#handleMousedown.bind(this);
        this.#boundClickHandler = this.#handleClick.bind(this);
        this.#boundKeydownHandler = this.#handleKeydown.bind(this);
        this.#boundMouseupHandler = this.#handleMouseup.bind(this);
    }

    #getBand(level) {
        return ModalLayerManager.#Z_INDEX_BANDS[level] || null;
    }

    #getPriority(level) {
        const band = this.#getBand(level);
        if (band) return band.start;
        return 0;
    }

    #nextZIndex(level) {
        const band = this.#getBand(level);
        if (!band) return null;

        const current = this.#zIndexCounters.get(level) ?? band.start - 1;
        const next = current + 1;

        if (next > band.end) {
            this.#renormalizeLevel(level);
            const renormalized = this.#zIndexCounters.get(level) ?? band.start - 1;
            const nextAfter = renormalized + 1;
            if (nextAfter > band.end) return band.end;
            this.#zIndexCounters.set(level, nextAfter);
            return nextAfter;
        }

        this.#zIndexCounters.set(level, next);
        return next;
    }

    #renormalizeLevel(level) {
        const band = this.#getBand(level);
        if (!band) return;

        let z = band.start;
        for (const [, modal] of this.#modals) {
            if (modal.level !== level) continue;
            if (!modal.zIndexElement) continue;
            z = Math.min(z + 1, band.end);
            modal.zIndexElement.style.zIndex = String(z);
        }
        this.#zIndexCounters.set(level, z);
    }

    #assignZIndex(id) {
        const modal = this.#modals.get(id);
        if (!modal?.zIndexElement) return;
        const z = this.#nextZIndex(modal.level);
        if (z == null) return;
        modal.zIndexElement.style.zIndex = String(z);
    }

    init() {
        if (this.#initialized) return;
        this.#initialized = true;

        document.addEventListener('mousedown', this.#boundMousedownHandler, true);
        document.addEventListener('click', this.#boundClickHandler, true);
        document.addEventListener('keydown', this.#boundKeydownHandler, true);
        document.addEventListener('mouseup', this.#boundMouseupHandler, true);
    }

    destroy() {
        if (!this.#initialized) return;
        this.#initialized = false;

        document.removeEventListener('mousedown', this.#boundMousedownHandler, true);
        document.removeEventListener('click', this.#boundClickHandler, true);
        document.removeEventListener('keydown', this.#boundKeydownHandler, true);
        document.removeEventListener('mouseup', this.#boundMouseupHandler, true);
        this.#modals.clear();
        this.#shouldBlockClick = false;
        this.#zIndexCounters.clear();
    }

    register(id, level, element, onDismiss, options = undefined) {
        this.init();
        const dismissOnOutsideClick = options?.dismissOnOutsideClick !== false;
        const hitTestElement = options?.hitTestElement ?? element;
        const zIndexElement = options?.zIndexElement ?? element;
        const existing = this.#modals.get(id);

        this.#modals.set(id, {
            level,
            hitTestElement,
            zIndexElement,
            onDismiss,
            dismissOnOutsideClick
        });

        if (!existing) {
            this.#assignZIndex(id);
            this.#syncOverlayActiveState();
            return;
        }

        if (existing.level !== level) {
            this.#assignZIndex(id);
            this.#syncOverlayActiveState();
            return;
        }

        const previousZIndex = existing.zIndexElement?.style?.zIndex;
        if (zIndexElement && typeof previousZIndex === 'string') {
            zIndexElement.style.zIndex = previousZIndex;
        }
        this.#syncOverlayActiveState();
    }

    unregister(id) {
        const existing = this.#modals.get(id);
        this.#modals.delete(id);
        if (
            existing?.level === ModalLayerManager.LEVEL.OVERLAY &&
            existing.hitTestElement instanceof HTMLElement
        ) {
            delete existing.hitTestElement.dataset.windowActive;
        }
        this.#syncOverlayActiveState();
    }

    has(id) {
        return this.#modals.has(id);
    }

    getTopLevel() {
        let maxPriority = this.#getPriority(ModalLayerManager.LEVEL.BASE);
        for (const { level } of this.#modals.values()) {
            const p = this.#getPriority(level);
            if (p > maxPriority) maxPriority = p;
        }
        return maxPriority;
    }

    shouldHandleClick(level) {
        return this.getTopLevel() <= this.#getPriority(level);
    }

    #getTopModals() {
        let topLevel = this.#getPriority(ModalLayerManager.LEVEL.BASE);
        let topModals = [];

        for (const [id, modal] of this.#modals) {
            const p = this.#getPriority(modal.level);
            if (p > topLevel) {
                topLevel = p;
                topModals = [{ id, ...modal }];
            } else if (p === topLevel) {
                topModals.push({ id, ...modal });
            }
        }
        return { topLevel, topModals };
    }

    #handleMousedown(e) {
        if (e?.[MODAL_LAYER_GUARD_SYMBOL]) {
            this.#shouldBlockClick = false;
            return;
        }

        this.#shouldBlockClick = false;

        if (this.#maybeBlurActiveTextInput(e)) {
            return;
        }

        const target = e.target instanceof Element ? e.target : null;
        if (target?.closest('.toast-container, .toast')) {
            return;
        }

        if (this.#modals.size === 0) return;

        const { topLevel, topModals } = this.#getTopModals();
        if (topModals.length === 0) return;

        const isInsideAnyTopModal = topModals.some((modal) =>
            modal.hitTestElement?.contains(target)
        );

        if (isInsideAnyTopModal) {
            return;
        }

        const hasLowerLevelModals = Array.from(this.#modals.values()).some(
            (m) => this.#getPriority(m.level) < topLevel
        );

        const hasNonDismissibleTopModal = topModals.some((m) => m.dismissOnOutsideClick === false);

        let modalToClose = null;
        if (hasNonDismissibleTopModal) {
            for (let i = topModals.length - 1; i >= 0; i--) {
                const m = topModals[i];
                if (m.dismissOnOutsideClick !== false) {
                    modalToClose = m;
                    break;
                }
            }
        } else {
            modalToClose = topModals[topModals.length - 1] || null;
        }

        let hasDismissedAny = false;
        if (modalToClose) {
            try {
                modalToClose.onDismiss();
                hasDismissedAny = true;
            } catch (err) {
                console.error('[ModalLayerManager] onDismiss error:', err);
            }
        }

        if (hasLowerLevelModals || hasDismissedAny) {
            this.#shouldBlockClick = true;
            e.stopPropagation();
        }
    }

    #handleClick(e) {
        if (this.#shouldBlockClick) {
            e.stopPropagation();
            this.#shouldBlockClick = false;
        }
    }

    #handleMouseup() {
        setTimeout(() => {
            this.#shouldBlockClick = false;
        }, 0);
    }

    #handleKeydown(e) {
        if (this.#modals.size === 0) return;

        const { topModals } = this.#getTopModals();
        if (topModals.length === 0) return;

        if (e.key === 'Escape') {
            const topmost = topModals[topModals.length - 1];
            if (topmost) {
                try {
                    topmost.onDismiss(e);
                } catch (err) {
                    console.error('[ModalLayerManager] onDismiss error:', err);
                }
            }

            e.preventDefault();
            e.stopPropagation();
            return;
        }

        if (e.key === '/') {
            const activeEl = document.activeElement;
            const isInInput =
                activeEl?.tagName === 'INPUT' ||
                activeEl?.tagName === 'TEXTAREA' ||
                (activeEl instanceof HTMLElement && activeEl.isContentEditable);

            if (!isInInput) {
                e.preventDefault();
                e.stopPropagation();
            }
        }
    }
    bringToFront(id) {
        const modal = this.#modals.get(id);
        if (!modal) return;

        let lastSameLevelId = null;
        let sameLevelMaxOtherZ = -Infinity;
        for (const [entryId, entry] of this.#modals) {
            if (entry.level !== modal.level) continue;
            lastSameLevelId = entryId;
            if (entryId === id) continue;
            const zRaw = entry.zIndexElement?.style?.zIndex;
            const z = Number.parseInt(String(zRaw || ''), 10);
            if (Number.isFinite(z) && z > sameLevelMaxOtherZ) {
                sameLevelMaxOtherZ = z;
            }
        }
        const currentZ = Number.parseInt(String(modal.zIndexElement?.style?.zIndex || ''), 10);
        const alreadyTopmost =
            lastSameLevelId === id &&
            (!modal.zIndexElement || (Number.isFinite(currentZ) && currentZ > sameLevelMaxOtherZ));
        if (alreadyTopmost) {
            this.#syncOverlayActiveState();
            return;
        }

        this.#modals.delete(id);
        this.#modals.set(id, modal);

        this.#assignZIndex(id);
        this.#syncOverlayActiveState();
    }

    #syncOverlayActiveState() {
        /** @type {Array<{ hitTestElement: HTMLElement, z: number, order: number }>} */
        const overlays = [];
        let order = 0;
        for (const modal of this.#modals.values()) {
            if (modal.level !== ModalLayerManager.LEVEL.OVERLAY) continue;
            if (!(modal.hitTestElement instanceof HTMLElement)) continue;
            const zRaw = modal.zIndexElement?.style?.zIndex;
            const z = Number.parseInt(String(zRaw || ''), 10);
            overlays.push({
                hitTestElement: modal.hitTestElement,
                z: Number.isFinite(z) ? z : 0,
                order: order++
            });
        }
        if (overlays.length === 0) return;

        let top = overlays[0];
        for (const entry of overlays) {
            if (entry.z > top.z || (entry.z === top.z && entry.order > top.order)) {
                top = entry;
            }
        }

        for (const entry of overlays) {
            const nextActive = entry === top ? 'true' : 'false';
            if (entry.hitTestElement.dataset.windowActive !== nextActive) {
                entry.hitTestElement.dataset.windowActive = nextActive;
            }
        }
    }
}

export const modalLayer = new ModalLayerManager();
