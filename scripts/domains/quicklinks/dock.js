import { store } from './store.js';
import { contextMenu } from './context-menu.js';
import { toast } from '../../shared/toast.js';
import { t } from '../../platform/i18n.js';
import { getSortable } from '../../libs/sortable-loader.js';
import { DisposableComponent, DragStateMachine } from '../../platform/lifecycle.js';
import {
    createItemElement as createQuicklinkItem,
    updateItemIcon as updateQuicklinkIcon,
    updateItemTitle as updateQuicklinkTitle
} from './icon-renderer.js';
import { createDockLens } from './dock-lens.js';
import { DOCK_MAGNIFIER_METHODS } from './dock-magnifier.js';
const DEFAULTS = {
    SORTABLE: {
        animationMs: 200,
        easing: 'cubic-bezier(0.25, 1, 0.5, 1)',
        cooldownMs: 150,
        fallbackTolerance: 3,
        touchStartThreshold: 3
    }
};
function readMs(style, prop, fallback) {
    const raw = style.getPropertyValue(prop).trim();
    if (!raw) return fallback;
    const val = parseFloat(raw);
    if (!Number.isFinite(val)) return fallback;
    return raw.endsWith('s') && !raw.endsWith('ms') ? val * 1000 : val;
}
function iconHash(item) {
    return `${item.url || ''}|${item.icon || ''}|${JSON.stringify(item.iconAppearance || null)}`;
}
function itemHash(item) {
    return `${item._id}|${item.title || ''}|${iconHash(item)}`;
}
class Dock extends DisposableComponent {
    constructor() {
        super();
        this.container = null;
        this.list = null;
        this.addBtn = null;
        this.launchpadBtn = null;
        this.macSettingsDockBtn = null;
        this.surface = null;
        this._lens = null;
        this.sortable = null;
        this._dragState = null;
        this._hoverX = null;
        this._magnifierBound = false;
        this._magnifierSprings = new Map();
        this._magnifierAnimating = false;
        this._magnifierCleanupAfterSettle = false;
        this._magnifierWidthInterpolator = null;
        this._magnifierParams = null;
        this._magnifierLocked = false;
        this._magnifierAnchorCenters = new Map();
        this._magnifierLastWritten = new WeakMap();
        this._cachedSurfaceRadius = null;
        this._dragStyleBackup = null;
        this._backdropColor = '';
        this._backdropZones = null;
        this._unsubscribeStore = null;
        this._deferredRenderPending = false;
        this._deferredRenderUnsub = null;
        this._renderedState = new Map();
        this._renderedIconState = new Map();
        this._needsDragReconcile = false;
    }
    init() {
        if (this.isDestroyed || this.isInitialized) return;
        this._bindElements();
        if (!this.container) {
            console.warn('[Dock] Container element not found, skipping init');
            return;
        }
        const style = getComputedStyle(this.container);
        const cooldownMs = readMs(style, '--duration-fast', DEFAULTS.SORTABLE.cooldownMs);
        this._dragState = new DragStateMachine(cooldownMs);
        this._addDisposable(() => this._dragState?.destroy());
        this._lens = createDockLens(this.surface);
        if (this._lens.active) {
            this.container.classList.add('has-lens');
            this._addDisposable(() => this._lens?.destroy());
        }
        this._applySettings();
        this._render();
        this._scheduleMagnifierAnchorRefresh();
        this._bindEvents();
        this._initSortable();
        this._setupMagnifier();
        this._timers.requestAnimationFrame('show', () => {
            if (store.settings.enabled && this.container) {
                this.container.classList.add('show');
            }
            this._syncGlass();
        });
        this._unsubscribeStore = store.subscribe((event) => {
            this._handleStoreEvent(event);
        });
        this._addDisposable(() => this._unsubscribeStore?.());
        this._markInitialized();
    }
    _bindElements() {
        this.container = document.getElementById('quicklinksContainer');
        this.list = document.getElementById('quicklinksList');
        this.addBtn = document.getElementById('quicklinksAddBtn');
        this.launchpadBtn = document.getElementById('launchpadBtn');
        this.macSettingsDockBtn = document.getElementById('macSettingsDockBtn');
        // The glass panel lives in its own layer so the lens optics can be clipped to it.
        this.surface = this.container?.querySelector('.dock-surface') || null;
        if (this.container && !this.surface) {
            this.surface = document.createElement('div');
            this.surface.className = 'dock-surface';
            this.surface.setAttribute('aria-hidden', 'true');
            this.container.prepend(this.surface);
        }
    }
    _applySettings() {
        if (!this.container) return;
        this.container.dataset.style = store.settings.style;
        const nextPosition = store.settings.dockPosition === 'top' ? 'top' : 'bottom';
        const positionChanged =
            this.container.dataset.position && this.container.dataset.position !== nextPosition;
        if (positionChanged) this._resetMagnifierImmediate();
        this.container.dataset.position = nextPosition;
        if (positionChanged) {
            this._applyBackdropTone(this._resolveDockBackdropColor());
        }
        const enabled = Boolean(store.settings.enabled);
        this.container.classList.toggle('hidden', !enabled);
        this.container.classList.toggle('show', enabled);
        const rawMagnify = store.settings.magnifyScale;
        const magnifyScale = Number.isFinite(Number(rawMagnify))
            ? Math.max(0, Math.min(100, Number(rawMagnify)))
            : 50;
        const maxScale = 1 + (magnifyScale / 100) * 1.5;
        this.container.style.setProperty('--ql-magnify-scale-max', maxScale.toFixed(2));
        const magnifyOff = magnifyScale <= 0;
        this.container.classList.toggle('magnify-off', magnifyOff);
        if (magnifyOff) {
            this._resetMagnifierImmediate();
        }
        const showBackdrop = store.settings.showBackdrop !== false;
        this.container.classList.toggle('no-backdrop', !showBackdrop);
        this._magnifierParams = null;
        this._magnifierWidthInterpolator = null;
        this._cachedSurfaceRadius = null;
        this._timers.requestAnimationFrame('tooltipBubbleWarm', () =>
            this._syncAllTooltipBubbles()
        );
        this._timers.requestAnimationFrame('glassSync', () => this._syncGlass());
    }
    _bindEvents() {
        if (this.addBtn) {
            this._events.add(this.addBtn, 'click', () => {
                this._resetMagnifierImmediate(); // Ensure clean state
                window.dispatchEvent(new CustomEvent('quicklink:add'));
            });
        }
        // Liquid glass adapts its density to the wallpaper zone behind it.
        this._applyBackdropTone(this._resolveDockBackdropColor());
        this._events.add(window, 'background:applied', (e) => {
            this._backdropZones = e?.detail?.zones || null;
            const position = this.container?.dataset?.position === 'top' ? 'top' : 'bottom';
            const nextColor =
                this._backdropZones?.[position] ||
                this._backdropZones?.overall ||
                e?.detail?.color ||
                this._resolveDockBackdropColor();
            this._applyBackdropTone(nextColor);
        });
        this._events.add(window, 'background:filters-changed', (e) => {
            this._applyBackdropTone(this._resolveDockBackdropColor(), e?.detail?.overlay);
        });
        this._events.add(window, 'dock:reset-magnifier', () => {
            this._resetMagnifierImmediate();
        });
        if (this.macSettingsDockBtn) {
            this._events.add(this.macSettingsDockBtn, 'click', () => {
                this._resetMagnifierImmediate();
                import('../settings/window.js')
                    .then((m) => {
                        m.initMacSettings?.()?.open?.();
                    })
                    .catch((err) => {
                        console.error('[Dock] Failed to open Mac settings:', err);
                    });
            });
            this._events.add(this.macSettingsDockBtn, 'contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
        }
        if (this.list) {
            this._events.add(this.list, 'click', (e) => this._handleClick(e));
            this._events.add(this.list, 'contextmenu', (e) => this._handleContextMenu(e));
        }
    }
    _handleStoreEvent(event) {
        if (this.isDestroyed) return;
        switch (event) {
            case 'settingsChanged':
                this._applySettings();
                if (store.settings.enabled) this._scheduleRender();
                break;
            case 'itemAdded':
            case 'itemDeleted':
            case 'reordered':
                this._scheduleRender();
                break;
            case 'itemUpdated':
                this._scheduleRender();
                break;
            case 'dockChanged':
                this._scheduleRender();
                break;
        }
    }
    _scheduleRender() {
        if (this.isDestroyed || !store.settings.enabled) return;
        if (this._dragState && !this._dragState.canOperate) {
            if (this._deferredRenderPending) return;
            this._deferredRenderPending = true;
            this._deferredRenderUnsub = this._dragState.subscribe((state) => {
                if (state !== 'idle') return;
                this._deferredRenderPending = false;
                try {
                    this._deferredRenderUnsub?.();
                } finally {
                    this._deferredRenderUnsub = null;
                }
                if (this.isDestroyed) return;
                this._timers.requestAnimationFrame('deferredRender', () => this._render());
            });
            return;
        }
        this._timers.requestAnimationFrame('render', () => this._render());
    }
    _render() {
        if (!this.list || this.isDestroyed) return;
        if (this._dragState && !this._dragState.canOperate) {
            this._scheduleRender();
            return;
        }
        if (this._dragState?.isIdle) {
            this._cleanupLingeringFallback();
        }
        const dockItems = store.getDockItems();
        const newState = new Map(dockItems.map((item) => [item._id, itemHash(item)]));
        let changes = this._computeChanges(newState);
        if (changes.type === 'none') {
            if (!this._needsDragReconcile) return;
            // Sortable has mutated the DOM independently of the render cache.
            changes = { type: 'incremental' };
        }
        this._needsDragReconcile = false;
        if (changes.type === 'full') {
            this._fullRender(dockItems);
        } else {
            this._incrementalRender(changes, dockItems);
        }
        this._renderedState = newState;
        this._renderedIconState = new Map(dockItems.map((item) => [item._id, iconHash(item)]));
        this._scheduleMagnifierAnchorRefresh();
        this._timers.requestAnimationFrame('tooltipBubbleWarm', () =>
            this._syncAllTooltipBubbles()
        );
        this._timers.requestAnimationFrame('glassSync', () => this._syncGlass());
    }
    _computeChanges(newState) {
        const oldIds = [...this._renderedState.keys()];
        const newIds = [...newState.keys()];
        const oldSet = new Set(oldIds);
        const newSet = new Set(newIds);
        const removes = oldIds.filter((id) => !newSet.has(id));
        const adds = newIds.filter((id) => !oldSet.has(id));
        const reorder =
            oldIds.length !== newIds.length || !oldIds.every((id, i) => id === newIds[i]);
        const updates = [];
        for (const [id, hash] of newState) {
            if (this._renderedState.has(id) && this._renderedState.get(id) !== hash) {
                updates.push(id);
            }
        }
        if (!reorder && adds.length === 0 && removes.length === 0 && updates.length === 0) {
            return { type: 'none' };
        }
        return { type: 'incremental', updates, adds, removes, reorder };
    }
    _fullRender(dockItems) {
        if (!this.list) return;
        this.list.replaceChildren();
        if (dockItems.length === 0) return;
        const fragment = document.createDocumentFragment();
        for (const item of dockItems) {
            fragment.appendChild(this._createItemElement(item));
        }
        this.list.appendChild(fragment);
    }
    _incrementalRender(changes, dockItems) {
        if (!this.list || changes.type !== 'incremental') return;
        const itemMap = new Map(dockItems.map((item) => [item._id, item]));
        const desiredOrder = [...itemMap.keys()];
        const existing = new Map();
        for (const node of this.list.querySelectorAll('.quicklink-item')) {
            if (!(node instanceof HTMLElement)) continue;
            const id = node.dataset.id;
            if (id) existing.set(id, node);
        }
        for (const id of changes.removes || []) {
            const el = existing.get(id);
            if (el) {
                el.remove();
                existing.delete(id);
            }
        }
        let cursor = this.list.firstElementChild;
        for (const id of desiredOrder) {
            let el = existing.get(id);
            if (!el) {
                const item = itemMap.get(id);
                if (!item) continue;
                el = this._createItemElement(item);
                existing.set(id, el);
            }
            if (el === cursor) {
                cursor = cursor?.nextElementSibling || null;
                continue;
            }
            this.list.insertBefore(el, cursor);
        }
        const desiredSet = new Set(desiredOrder);
        for (const node of Array.from(this.list.querySelectorAll('.quicklink-item'))) {
            if (!(node instanceof HTMLElement)) continue;
            const id = node.dataset.id;
            if (!id || !desiredSet.has(id)) node.remove();
        }
        for (const id of changes.updates || []) {
            const item = itemMap.get(id);
            if (!item) continue;
            const el = this.list.querySelector(`.quicklink-item[data-id="${id}"]`);
            if (!el) continue;
            updateQuicklinkTitle(el, item, 'quicklink');
            if (this._renderedIconState.get(id) !== iconHash(item)) {
                updateQuicklinkIcon(el, item, 'quicklink');
            }
        }
    }
    _createItemElement(item) {
        return createQuicklinkItem(item, { classPrefix: 'quicklink', tagName: 'li' });
    }
    async _initSortable() {
        if (!this.list || this.sortable || this.isDestroyed) return;
        const task = this._tasks.createTask();
        try {
            const Sortable = await getSortable();
            if (!task.isValid() || this.isDestroyed || this.sortable) {
                this._tasks.completeTask(task.id);
                return;
            }
            if (!Sortable) {
                throw new Error('SortableJS not available');
            }
            const style = getComputedStyle(this.container);
            const animationMs = readMs(style, '--duration-sortable', DEFAULTS.SORTABLE.animationMs);
            const easing =
                style.getPropertyValue('--ease-sortable').trim() || DEFAULTS.SORTABLE.easing;
            this.sortable = new Sortable(this.list, {
                animation: animationMs,
                easing,
                direction: 'horizontal',
                draggable: '.quicklink-item',
                ghostClass: 'sortable-ghost',
                chosenClass: 'sortable-chosen',
                dragClass: 'sortable-drag',
                forceFallback: true,
                fallbackOnBody: true,
                fallbackClass: 'sortable-fallback',
                fallbackTolerance: DEFAULTS.SORTABLE.fallbackTolerance,
                touchStartThreshold: DEFAULTS.SORTABLE.touchStartThreshold,
                preventOnFilter: true,
                onChoose: (evt) => {
                    this._magnifierLocked = true;
                    // Sortable owns this node from pointer-down, before onStart can run.
                    if (this._dragState?.state === 'cooldown') this._dragState.reset();
                    this._dragState?.startDrag();
                    this._freezeDragAnchorStyles(evt);
                },
                onUnchoose: (evt) => {
                    this._magnifierLocked = false;
                    this._restoreFallbackDragStyles(evt);
                    document.body.classList.remove('app-dragging');
                    // A click or cancelled choice does not receive onEnd. Do not swallow the click.
                    if (!this.list?.classList.contains('in-drag')) this._dragState?.reset();
                },
                onStart: (evt) => {
                    this._magnifierLocked = false;
                    this._magnifierCleanupAfterSettle = false;
                    this._timers.clearTimeout('magnifierLeaveDelay');
                    this._dragState?.startDrag();
                    this.list?.classList.add('in-drag');
                    document.body.classList.add('app-dragging');
                    this._refreshMagnifierAnchorCenters();
                    this._freezeDragAnchorStyles(evt);
                    const item = evt?.item;
                    if (item) {
                        item.style.willChange = 'transform, filter';
                        item.querySelector('.quicklink-icon')?.style.setProperty(
                            'will-change',
                            'transform, filter'
                        );
                    }
                },
                onMove: (evt, originalEvent) => {
                    if (this.isDestroyed || !this.container || this._magnifierLocked) return;
                    if (this.container.classList.contains('magnify-off')) return;
                    const sourceEvent = originalEvent || evt?.originalEvent;
                    const moveX = sourceEvent ? sourceEvent.clientX : null;
                    if (!Number.isFinite(moveX)) return;
                    this._timers.clearTimeout('magnifierLeaveDelay');
                    this._magnifierCleanupAfterSettle = false;
                    this._hoverX = moveX;
                    if (!this.container.classList.contains('magnifying')) {
                        this.container.classList.add('magnifying');
                    }
                    this._timers.requestAnimationFrame('magnifierMeasure', () => {
                        this._updateMagnifierTargets();
                    });
                },
                onEnd: (evt) => {
                    this._dragState?.endDrag();
                    this.list?.classList.remove('in-drag');
                    document.body.classList.remove('app-dragging');
                    const orig = evt?.originalEvent;
                    const endX = orig ? orig.clientX : null;
                    if (Number.isFinite(endX)) {
                        this._timers.clearTimeout('magnifierLeaveDelay');
                        this._magnifierCleanupAfterSettle = false;
                        this._hoverX = endX;
                    }
                    this._syncOrderFromDom();
                    this._restoreFallbackDragStyles(evt);
                    this._cleanupAfterDragEnd(evt);
                    this._scheduleMagnifierAnchorRefresh();
                    const item = evt?.item;
                    if (item) {
                        item.style.willChange = '';
                        item.querySelector('.quicklink-icon')?.style.removeProperty('will-change');
                    }
                    this._timers.requestAnimationFrame('postDrag', () => {
                        this._cleanupLingeringFallback();
                    });
                }
            });
            this._addDisposable(() => {
                try {
                    this.sortable?.destroy();
                } catch {}
                this.sortable = null;
            });
            this._tasks.completeTask(task.id);
        } catch (error) {
            this._tasks.completeTask(task.id);
            console.warn('[Dock] Failed to initialize Sortable:', error);
        }
    }
    _cleanupAfterDragEnd(evt) {
        if (this.isDestroyed || !this.container) return;
        if (this.container.classList.contains('magnify-off')) {
            this._resetMagnifierImmediate();
            return;
        }
        const targets = [];
        const dragged = evt?.item;
        if (dragged instanceof HTMLElement) targets.push(dragged);
        const fallback = document.querySelector('.quicklink-item.sortable-fallback');
        if (fallback instanceof HTMLElement) targets.push(fallback);
        for (const el of targets) {
            this._magnifierLastWritten.delete(el);
            el.style.removeProperty('--ql-icon-size');
            el.style.removeProperty('--ql-icon-radius');
            el.style.removeProperty('--ql-font-size');
            el.style.removeProperty('width');
            el.style.removeProperty('height');
            el.style.zIndex = '';
        }
        this._timers.requestAnimationFrame('magnifierAfterDrag', () => {
            if (this.isDestroyed || !this.container) return;
            if (this.container.classList.contains('magnify-off')) return;
            if (this._hoverX !== null && !this.container.classList.contains('magnifying')) {
                this.container.classList.add('magnifying');
            }
            this._updateMagnifierTargets();
        });
    }
    _cleanupLingeringFallback() {
        const fallbacks = document.querySelectorAll('.quicklink-item.sortable-fallback');
        for (const el of fallbacks) {
            if (el.parentElement === document.body) {
                el.remove();
            }
        }
    }
    _backupFallbackDragStyles(evt) {
        const item = evt?.item;
        if (!item || !this.container) return;
        if (this._dragStyleBackup?.item === item) return;
        this._dragStyleBackup = {
            item,
            transform: item.style.getPropertyValue('transform'),
            transformPriority: item.style.getPropertyPriority('transform'),
            transition: item.style.getPropertyValue('transition'),
            transitionPriority: item.style.getPropertyPriority('transition')
        };
    }
    _freezeDragAnchorStyles(evt) {
        const item = evt?.item;
        if (!item || !this.container) return;
        this._backupFallbackDragStyles(evt);
        item.style.setProperty('transform', 'none', 'important');
        item.style.setProperty('transition', 'none', 'important');
    }
    _restoreFallbackDragStyles(evt) {
        const item = evt?.item;
        const backup = this._dragStyleBackup;
        if (!backup?.item) return;
        if (item && backup.item !== item) return;
        if (backup.transform) {
            backup.item.style.setProperty(
                'transform',
                backup.transform,
                backup.transformPriority || undefined
            );
        } else {
            backup.item.style.removeProperty('transform');
        }
        if (backup.transition) {
            backup.item.style.setProperty(
                'transition',
                backup.transition,
                backup.transitionPriority || undefined
            );
        } else {
            backup.item.style.removeProperty('transition');
        }
        this._dragStyleBackup = null;
    }
    async _syncOrderFromDom() {
        if (!this.list || this.isDestroyed) return;
        const domOrder = Array.from(this.list.querySelectorAll('.quicklink-item'))
            .map((item) => item.dataset.id)
            .filter(Boolean);
        if (!domOrder.length) return;
        try {
            await store.reorderDock(domOrder, { silent: true });
        } catch (error) {
            console.warn('[Dock] Reorder failed:', error);
        } finally {
            this._needsDragReconcile = true;
            this._scheduleRender();
        }
    }
    _handleClick(e) {
        if (this.isDestroyed) return;
        let itemEl = e.target.closest('.quicklink-item');
        if (!itemEl && e.target === this.list) {
            itemEl = document.elementFromPoint(e.clientX, e.clientY)?.closest('.quicklink-item');
        }
        if (!itemEl) return;
        const id = itemEl.dataset.id;
        const item = store.getItem(id);
        if (!item) return;
        this._magnifierLocked = false;
        this._resetMagnifierImmediate();
        if (!this._dragState?.canOperate) return;
        this._bounceIcon(id);
        if (item._id === '__SYSTEM_SETTINGS__') {
            import('../settings/window.js')
                .then((m) => {
                    m.initMacSettings?.()?.open?.();
                })
                .catch((err) => {
                    console.error('[Dock] Failed to open Mac settings:', err);
                });
            return;
        }
        if (item._id === '__SYSTEM_PHOTOS__') {
            import('../photos/window.js')
                .then((m) => {
                    m.photosWindow?.open();
                })
                .catch((err) => {
                    console.error('[Dock] Failed to open Photos:', err);
                });
            return;
        }
        const safeUrl = store.getSafeUrl(item.url);
        if (!safeUrl) {
            console.warn('[Dock] Blocked potentially unsafe URL:', item.url);
            toast(t('errorUnsafeUrl'));
            return;
        }
        if (store.settings.newTab) {
            window.open(safeUrl, '_blank', 'noopener,noreferrer');
        } else {
            window.location.href = safeUrl;
        }
    }
    _bounceIcon(id) {
        if (!this.list) return;
        const el = this.list.querySelector(`.quicklink-item[data-id="${id}"]`);
        if (!el) return;
        el.classList.remove('bouncing');
        void el.offsetWidth;
        el.classList.add('bouncing');
        this._timers.setTimeout(
            `bounce-${id}`,
            () => {
                el.classList.remove('bouncing');
            },
            600
        );
    }
    _handleContextMenu(e) {
        if (this.isDestroyed) return;
        e.preventDefault();
        const itemEl = e.target.closest('.quicklink-item');
        if (!itemEl) return;
        const id = itemEl.dataset.id;
        const item = store.getItem(id);
        if (!item) return;
        const callbacks = {
            onRemoveFromDock: async () => {
                await store.unpinFromDock(id);
                toast(t('toastDockRemoved'));
            }
        };
        if (!item.isSystemItem) {
            callbacks.onEdit = () => {
                window.dispatchEvent(new CustomEvent('quicklink:edit', { detail: item }));
            };
            callbacks.onDelete = async () => {
                await store.deleteItem(id);
                toast(t('toastItemDeleted'));
            };
        }
        contextMenu.show(e, item, callbacks, 'dock');
    }
    show() {
        if (this.container) {
            this.container.classList.remove('hidden');
            this._timers.requestAnimationFrame('show', () => {
                this.container?.classList.add('show');
            });
        }
    }
    hide() {
        if (this.container) {
            this.container.classList.remove('show');
            this.container.classList.add('hidden');
        }
    }
    destroy() {
        if (this.isDestroyed) return;
        try {
            this._deferredRenderUnsub?.();
        } catch {}
        this._deferredRenderUnsub = null;
        this._deferredRenderPending = false;
        this._cleanupLingeringFallback();
        this._restoreFallbackDragStyles();
        this._renderedState.clear();
        this._renderedIconState.clear();
        this._magnifierSprings.clear();
        this.container = null;
        this.list = null;
        this.addBtn = null;
        this.launchpadBtn = null;
        this.macSettingsDockBtn = null;
        this.surface = null;
        this._lens = null;
        super.destroy();
    }
}
Object.assign(Dock.prototype, DOCK_MAGNIFIER_METHODS);
export const dock = new Dock();
