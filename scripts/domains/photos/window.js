import { MacWindowBase } from '../../platform/mac-window-base.js';
import { t, initHtmlI18n } from '../../platform/i18n.js';
import { modalLayer, ModalLayerManager } from '../../platform/modal-layer.js';
import { WindowDragController } from '../../platform/window-interaction.js';
import { assetsStore } from '../backgrounds/assets-store.js';
import { ICONS } from './icons.js';
import { ImmersiveViewer } from './immersive-viewer.js';
import { browserServices } from '../../platform/browser-services.js';
import {
    REMOTE_PROVIDER_CATEGORIES,
    getCategoryTitleMeta,
    getEmptyStateIcon,
    renderPhotosWindowShell
} from './template.js';
import { PHOTOS_THUMBNAIL_METHODS } from './thumbnail-loader.js';
import { PHOTOS_DATA_METHODS } from './data-source.js';
import { PHOTOS_ACTION_METHODS } from './actions.js';

const EXTENSION_URL_PREFIX = (() => {
    try {
        return browserServices.runtime.getUrl('/');
    } catch {
        return '';
    }
})();

const stylesheetStates = new WeakMap();

function photosStylesheetState(link) {
    const previous = stylesheetStates.get(link);
    if (previous) return previous;
    const state = { settled: Boolean(link.sheet), ready: null };
    stylesheetStates.set(link, state);
    state.ready = new Promise((resolve) => {
        if (state.settled) {
            resolve();
            return;
        }
        const settle = () => {
            state.settled = true;
            clearTimeout(timeout);
            link.removeEventListener('load', settle);
            link.removeEventListener('error', settle);
            resolve();
        };
        const timeout = setTimeout(settle, 1200);
        link.addEventListener('load', settle, { once: true });
        link.addEventListener('error', settle, { once: true });
    });
    return state;
}

export function ensurePhotosStylesheet() {
    if (typeof document === 'undefined' || !document.head) return null;
    const existing = document.querySelector(
        'link[data-aura-photos-css], link[href$="styles/photos.css"]'
    );
    if (existing) return existing;

    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.dataset.auraPhotosCss = '1';
    try {
        link.href = browserServices.runtime.getUrl('styles/photos.css') || 'styles/photos.css';
    } catch {
        link.href = 'styles/photos.css';
    }
    photosStylesheetState(link);
    document.head.appendChild(link);
    return link;
}

ensurePhotosStylesheet();

export class PhotosWindow extends MacWindowBase {
    constructor() {
        super();
        this._backgroundSystem = null;
        this._immersiveViewer = new ImmersiveViewer(this);
        this._pendingFavoriteRemoves = new Map();
        this._favoriteMutationsInFlight = new Set();
        this._cardRemovalTimers = new WeakMap();
        this._pendingLocalDeletes = new Map();
        this._localDeletesInFlight = new Set();
        this._hotReloadInFlight = 0;
        this._renderToken = 0;
        this._renderPendingToken = null;
        this._wheelThrottled = false;
        this._isWindowDragging = false;
        this._pendingExternalRefresh = false;
        this._thumbLoadGeneration = 0;
        this._thumbLoadController = new AbortController();
        this._thumbLoadPaused = false;
        this._thumbLoadQueue = [];
        this._thumbInFlight = 0;
        this._thumbMaxConcurrency = 6; // Increase concurrency to speed up first screen loading
        this._thumbIntersectionObserver = null; // Viewport observer
        this._thumbLoadedCache = new Set(); // Loaded thumbnail cache
        this._thumbUpgradeAttempted = new Set(); // De-duplicate v1->v2 upgrades within a grid.
        this._assetCacheEpoch = 0;
        this._clearingAssetsCache = false;
        this._categoryCache = new Map();
        this._categoryCacheExpiry = 30000; // Cache expiration 30 seconds
        this._libraryItemsStorageHandler = null;
        this._idleTasks = new Set();
        this._cardMinWidth = 196;
        this._currentBackgroundId = null;
        this._immersiveDragController = null;
        this._currentItems = [];
        this._activeLocalBlobScope = null;
        this._densitySliderRaf = null;
        this._densitySliderPendingWidth = null;
        this._init();
    }
    _getModalId() {
        return 'photos-window';
    }
    _getOverlayId() {
        return 'photosOverlay';
    }
    _getWindowId() {
        return 'photosWindow';
    }
    _getTitlebarSelector() {
        return '#photosTitlebar';
    }
    _getResizeHandlesSelector() {
        return '.photos-resize-handle';
    }
    _getOpenEventName() {
        return 'photos:open';
    }
    _getCloseEventName() {
        return 'photos:close';
    }
    _getDragOptions() {
        return {
            ...super._getDragOptions(),
            onDragStart: () => this._setWindowDragging(true),
            onDragEnd: () => this._setWindowDragging(false)
        };
    }
    _getResizeOptions() {
        return {
            minWidth: 600,
            minHeight: 400,
            maxWidth: 1400,
            maxHeight: 900
        };
    }
    _onBeforeOpen() {
        const link = ensurePhotosStylesheet();
        const root = this._window;
        if (link && root) {
            const styles = photosStylesheetState(link);
            root.toggleAttribute('data-photos-styles-pending', !styles.settled);
            if (!styles.settled) {
                void styles.ready.then(() => {
                    if (!this.isDestroyed && link.isConnected) {
                        root.removeAttribute('data-photos-styles-pending');
                    }
                });
            }
        }
        super._onBeforeOpen();
    }
    _onAfterOpen() {
        this._photosBody?.style.setProperty('--photos-card-min-width', `${this._cardMinWidth}px`);
        this._refreshCurrentBackgroundId();
        void this._renderCategory(this._currentCategory || 'all');
        this._requestIdle(() => void this._updateStorageStats(), { timeout: 1000 });
    }
    _registerModalLayer() {
        if (!this._overlay || !this._window) return;
        modalLayer.register(
            this._getModalId(),
            ModalLayerManager.LEVEL.OVERLAY,
            this._overlay,
            (event) => {
                if (event?.key !== 'Escape' || !this._immersiveViewer.dismiss()) {
                    this.close();
                }
            },
            {
                dismissOnOutsideClick: this._dismissOnOutsideClick,
                hitTestElement: this._window,
                zIndexElement: this._overlay
            }
        );
    }
    _setupDragAndResize() {
        super._setupDragAndResize();
        const immersiveTopbar = this._window?.querySelector('#immersiveTopbar');
        if (immersiveTopbar && this._window) {
            this._immersiveDragController = new WindowDragController({
                window: this._window,
                handle: immersiveTopbar,
                onBringToFront: () => modalLayer.bringToFront(this._getModalId()),
                ...this._getDragOptions()
            });
        }
    }
    destroy() {
        this._immersiveDragController?.destroy();
        this._immersiveDragController = null;
        super.destroy();
        this._immersiveViewer.destroy();
        for (const entry of this._pendingFavoriteRemoves.values()) entry.dismiss?.();
        this._pendingFavoriteRemoves.clear();
        for (const entry of this._pendingLocalDeletes.values()) entry.dismiss?.();
        this._pendingLocalDeletes.clear();
        this._cancelIdleTasks();
        this._cancelThumbnailLoads();
    }
    _releaseLocalScope(scope) {
        if (!scope) return;
        void import('../backgrounds/image-pipeline.js')
            .then(({ blobUrlManager }) => {
                blobUrlManager.releaseScope(scope);
            })
            .catch(() => {
                /* ignore */
            });
    }
    _observeOrEnqueueCard(card) {
        if (!card) return;
        if (this._thumbIntersectionObserver) {
            card.dataset.observed = '1';
            this._observeCard(card);
            return;
        }
        const img = card.querySelector('.photos-card-img');
        if (img) this._enqueueThumbnail(img);
    }
    _onBeforeClose() {
        this._timers.clearTimeout('photos.toolbarHide');
        this._timers.clearTimeout('photos.countRefresh');
        if (this._densitySliderRaf && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._densitySliderRaf);
            this._densitySliderRaf = null;
        }
        this._densitySliderPendingWidth = null;
        this._cancelIdleTasks();
        this._renderToken++;
        this._isWindowDragging = false;
        this._thumbLoadPaused = false;
        this._pendingExternalRefresh = false;
        this._cancelThumbnailLoads();
        this._currentItems = [];
        this._immersiveViewer.hide({ restoreGalleryFocus: false });
        this._categoryCache.clear();
        const activeScope = this._activeLocalBlobScope;
        this._activeLocalBlobScope = null;
        this._releaseLocalScope(activeScope);
        this._releaseLocalScope('photos-window');
        assetsStore.releaseAllObjectUrls();
    }
    _cancelThumbnailLoads() {
        this._thumbLoadGeneration++;
        this._thumbLoadController.abort();
        this._thumbLoadController = new AbortController();
        this._thumbIntersectionObserver?.disconnect();
        this._thumbIntersectionObserver = null;
        for (const img of this._thumbLoadQueue) delete img.dataset.thumbQueued;
        this._thumbLoadQueue.length = 0;
        this._thumbInFlight = 0;
        this._thumbUpgradeAttempted.clear();
    }
    _canWriteCachedAsset(epoch) {
        return !this.isDestroyed && !this._clearingAssetsCache && epoch === this._assetCacheEpoch;
    }
    _resetState() {
        this._currentCategory = 'all';
        this._isExpanded = false;
        this._window?.classList.remove('is-expanded');
        const menu = this._window?.querySelector('.photos-sidebar-menu');
        if (menu) {
            menu.querySelectorAll('.mac-menu-item').forEach((item) => {
                const isActive = item.dataset.category === 'all';
                item.classList.toggle('active', isActive);
                item.setAttribute('aria-selected', String(isActive));
            });
        }
    }
    _isSafeUrl(url, { allowBlob = true, allowExtension = true } = {}) {
        if (!url || typeof url !== 'string') return false;
        if (allowBlob && url.startsWith('blob:')) return true;
        if (allowExtension && EXTENSION_URL_PREFIX && url.startsWith(EXTENSION_URL_PREFIX))
            return true;
        try {
            const u = new URL(url);
            return u.protocol === 'http:' || u.protocol === 'https:';
        } catch {
            return false;
        }
    }
    _safeUrl(url, options) {
        return this._isSafeUrl(url, options) ? url : null;
    }
    _isAppendableRemoteUrl(url) {
        return typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'));
    }
    _buildUrlWithParams(url, params) {
        try {
            const u = new URL(url);
            for (const [k, v] of Object.entries(params || {})) {
                if (v === undefined || v === null || v === '') continue;
                u.searchParams.set(k, String(v));
            }
            return u.toString();
        } catch {
            return url;
        }
    }
    _safeFilenamePart(value) {
        const raw = String(value ?? '');
        const cleaned = raw
            .replace(/[^a-zA-Z0-9._-]+/g, '-')
            .replace(/-+/g, '-')
            .slice(0, 80);
        return cleaned || 'wallpaper';
    }
    _clearElement(el) {
        if (!el) return;
        if (typeof el.replaceChildren === 'function') {
            el.replaceChildren();
            return;
        }
        while (el.firstChild) el.removeChild(el.firstChild);
    }
    _requestIdle(callback, { timeout = 250, onCancel } = {}) {
        if (this.isDestroyed) {
            onCancel?.();
            return;
        }
        const task = { handle: null, cancel: null, onCancel };
        const run = (deadline) => {
            this._idleTasks.delete(task);
            callback(deadline);
        };
        if (typeof requestIdleCallback === 'function') {
            task.handle = requestIdleCallback(run, { timeout });
            task.cancel =
                typeof cancelIdleCallback === 'function' ? cancelIdleCallback : clearTimeout;
        } else {
            task.handle = setTimeout(() => {
                run({ didTimeout: true, timeRemaining: () => 0 });
            }, 16);
            task.cancel = clearTimeout;
        }
        this._idleTasks.add(task);
        return task.handle;
    }
    _cancelIdleTasks() {
        for (const task of this._idleTasks) {
            task.cancel(task.handle);
            task.onCancel?.();
        }
        this._idleTasks.clear();
    }
    _setWindowDragging(isDragging) {
        this._isWindowDragging = isDragging === true;
        this._thumbLoadPaused = this._isWindowDragging;
        if (!this._isWindowDragging) {
            this._drainThumbQueue();
            this._flushPendingExternalRefresh();
        }
    }
    _queueExternalRefresh() {
        this._pendingExternalRefresh = true;
    }
    _flushPendingExternalRefresh() {
        if (!this._pendingExternalRefresh || !this._isOpen) return;
        if (this._isWindowDragging || this._hotReloadInFlight > 0) return;
        this._pendingExternalRefresh = false;
        this._invalidateCategoryCache(['favorites', 'all', ...REMOTE_PROVIDER_CATEGORIES]);
        void this._refreshAfterStateChange({ context: 'external' });
    }
    _finishHotReload() {
        this._hotReloadInFlight = Math.max(0, this._hotReloadInFlight - 1);
        this._flushPendingExternalRefresh();
    }
    _init() {
        const windowEl = document.getElementById(this._getWindowId());
        if (windowEl) {
            this._window = windowEl;
            this._renderWindow();
        } else {
            console.error(`[PhotosWindow] DOM element not found: window=${this._getWindowId()}`);
        }
        if (!this._initializeBase()) {
            return;
        }
        this._bindPhotosEvents();
        this._libraryItemsStorageHandler = (changes, areaName) => {
            if (areaName !== 'local' || !changes.libraryItems) return;
            this._handleLibraryItemsStorageChange();
        };
        browserServices.storage.addChangeListener(this._libraryItemsStorageHandler);
        this._addDisposable(() => {
            if (!this._libraryItemsStorageHandler) return;
            browserServices.storage.removeChangeListener(this._libraryItemsStorageHandler);
            this._libraryItemsStorageHandler = null;
        });
        initHtmlI18n(this._window);
    }
    _handleLibraryItemsStorageChange() {
        if (!this._isOpen) return;
        if (this._hotReloadInFlight > 0 || this._isWindowDragging) {
            this._queueExternalRefresh();
            return;
        }
        this._invalidateCategoryCache(['favorites', 'all', ...REMOTE_PROVIDER_CATEGORIES]);
        void this._refreshAfterStateChange({ context: 'external' });
    }
    _renderWindow() {
        if (!this._window) {
            this._window = document.getElementById(this._getWindowId());
        }
        if (!this._window) {
            console.error(
                `[PhotosWindow] Cannot render: window element missing (${this._getWindowId()})`
            );
            return;
        }
        this._window.innerHTML = renderPhotosWindowShell();
        this._titlebar = this._window.querySelector('#photosTitlebar');
        this._photosBody = this._window.querySelector('#photosBody');
        this._photosBody?.style.setProperty('--photos-card-min-width', `${this._cardMinWidth}px`);
        this._events.add(window, 'languageChanged', () => {
            initHtmlI18n(this._window);
        });
        this._events.add(window, 'background:applied', (e) => {
            const nextId = e?.detail?.background?.id ?? null;
            this._currentBackgroundId = nextId ? String(nextId) : null;
            this._syncCurrentWallpaperCards();
        });
        this._events.add(window, 'background:localfiles-changed', (e) => {
            if (!this._isOpen) return;
            if (e?.detail?.origin === 'photos-window') return;
            if (this._hotReloadInFlight > 0 || this._isWindowDragging) {
                this._queueExternalRefresh();
                return;
            }
            const detail = e?.detail || {};
            const action = detail.action;
            const id = detail.id;
            if (!action) {
                void this._refreshAfterStateChange({ context: 'external' });
                return;
            }
            if (action === 'delete' && id) {
                void this._refreshAfterLocalRemoval();
                return;
            }
            if (action === 'restore' && id) {
                if (['local', 'all', 'favorites'].includes(this._currentCategory)) {
                    void this._refreshAfterStateChange({ context: 'external' });
                } else {
                    this._scheduleCountRefresh();
                }
                return;
            }
            if (action === 'add') {
                const shouldShowLocal =
                    this._currentCategory === 'local' || this._currentCategory === 'all';
                if (shouldShowLocal) {
                    void this._refreshAfterStateChange({ context: 'external' });
                    return;
                }
                this._scheduleCountRefresh();
                return;
            }
            void this._refreshAfterStateChange({ context: 'external' });
        });
        this._currentCategory = 'all';
    }
    async _renderCategory(category) {
        if (!this._photosBody || this.isDestroyed) return;
        const token = ++this._renderToken;
        this._renderPendingToken = token;
        this._cancelThumbnailLoads();
        this._currentItems = [];
        this._currentCategory = category;

        const scrollBody = this._window?.querySelector('.photos-content-body');
        if (scrollBody) {
            scrollBody.scrollTop = 0;
        }
        this._window?.querySelector('.photos-content')?.classList.remove('is-scrolled');

        const uploadBtn = this._window?.querySelector('#photosUploadBtn');
        if (uploadBtn) {
            uploadBtn.style.display = category === 'local' ? '' : 'none';
        }
        const titleEl = this._window.querySelector('#photosTitle');
        if (titleEl) {
            const { i18nKey, title } = getCategoryTitleMeta(category);
            if (i18nKey) {
                titleEl.dataset.i18n = i18nKey;
            } else {
                delete titleEl.dataset.i18n;
            }
            titleEl.textContent = title;
        }
        const menuItems = this._window.querySelectorAll('.mac-menu-item');
        menuItems.forEach((item) => {
            const isActive = item.dataset.category === category;
            item.classList.toggle('active', isActive);
            item.setAttribute('aria-selected', String(isActive));
        });
        const cacheKey = category;
        const cached = this._categoryCache.get(cacheKey);
        const now = Date.now();
        let items = [];
        let useCache = false;
        // Only provider categories have no render-owned Blob URLs.
        const cacheable = this._isRemoteProviderCategory(category);
        if (cacheable && cached && now - cached.timestamp < this._categoryCacheExpiry) {
            items = cached.items;
            useCache = true;
        }
        if (!useCache) {
            this._photosBody.innerHTML =
                '<div class="photos-loading"><div class="photos-loading-spinner"></div></div>';
        }
        const nextLocalScope =
            category === 'all' || category === 'favorites' || category === 'local'
                ? `photos-render-${token}`
                : null;
        let adoptedLocalScope = false;
        try {
            if (useCache && items.length > 0) {
                if (token !== this._renderToken) return;
                this._currentItems = items;
                const prevScope = this._activeLocalBlobScope;
                this._activeLocalBlobScope = null;
                this._clearElement(this._photosBody);
                this._releaseLocalScope(prevScope);
                this._initIntersectionObserver();
                await this._renderItemsInBatches(items, token);
                if (token !== this._renderToken) return;
                this._requestIdle(
                    async () => {
                        await this._refreshCategoryDataInBackground(category, token);
                    },
                    { timeout: 1000 }
                );
            } else {
                items = await this._getItemsForCategory(category, { localScope: nextLocalScope });
                if (token !== this._renderToken) return;
                if (cacheable) this._categoryCache.set(cacheKey, { items, timestamp: now });
                if (items.length === 0) {
                    this._currentItems = [];
                    const prevScope = this._activeLocalBlobScope;
                    this._activeLocalBlobScope = null;
                    this._renderEmptyState(category);
                    this._releaseLocalScope(prevScope);
                } else {
                    this._currentItems = items;
                    const prevScope = this._activeLocalBlobScope;
                    this._activeLocalBlobScope = nextLocalScope;
                    adoptedLocalScope = true;
                    this._clearElement(this._photosBody);
                    this._releaseLocalScope(prevScope);
                    this._initIntersectionObserver();
                    await this._renderItemsInBatches(items, token);
                }
            }
            if (token === this._renderToken) {
                this._requestIdle(() => void this._updateAllCounts(), { timeout: 800 });
            }
        } catch (error) {
            if (token !== this._renderToken) return;
            console.error('[PhotosWindow] Failed to render category:', error);
            if (this._photosBody) {
                this._clearElement(this._photosBody);
                const errorWrap = document.createElement('div');
                errorWrap.className = 'photos-empty';
                const errorIcon = document.createElement('div');
                errorIcon.className = 'photos-empty-icon';
                errorIcon.innerHTML =
                    '<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';
                const errorTitle = document.createElement('div');
                errorTitle.className = 'photos-empty-title';
                errorTitle.textContent = t('photosLoadError');
                errorWrap.appendChild(errorIcon);
                errorWrap.appendChild(errorTitle);
                this._photosBody.appendChild(errorWrap);
            }
        } finally {
            if (this._renderPendingToken === token) this._renderPendingToken = null;
            if (!adoptedLocalScope) this._releaseLocalScope(nextLocalScope);
        }
    }
    async _refreshCategoryDataInBackground(category, token) {
        try {
            const freshItems = await this._getItemsForCategory(category);
            if (token !== this._renderToken || this._currentCategory !== category) return;
            this._categoryCache.set(category, { items: freshItems, timestamp: Date.now() });
            const currentIds = Array.from(
                this._photosBody?.querySelectorAll('.photos-card') || []
            ).map((card) => String(card?.dataset?.wallpaperId || ''));
            const freshIds = freshItems.map((item) => String(item?.id || ''));
            if (
                currentIds.length === freshIds.length &&
                currentIds.every((id, index) => id === freshIds[index])
            ) {
                return;
            }
            this._invalidateCategoryCache([
                category,
                'favorites',
                'all',
                ...REMOTE_PROVIDER_CATEGORIES
            ]);
            this._scheduleCountRefresh();
        } catch {}
    }
    async _renderItemsInBatches(items, token) {
        if (!this._photosBody) return;
        const firstBatchSize = 32;
        const batchSize = 16;
        let index = 0;
        return await new Promise((resolve) => {
            const step = (deadline) => {
                if (token !== this._renderToken) {
                    resolve();
                    return;
                }
                const frag = document.createDocumentFragment();
                const batchCards = [];
                let appended = 0;
                const currentBatchSize = index === 0 ? firstBatchSize : batchSize;
                while (index < items.length && appended < currentBatchSize) {
                    if (
                        deadline &&
                        !deadline.didTimeout &&
                        typeof deadline.timeRemaining === 'function' &&
                        deadline.timeRemaining() <= 0
                    )
                        break;
                    const card = this._createWallpaperItemElement(items[index]);
                    card.dataset.observed = '1';
                    batchCards.push(card);
                    frag.appendChild(card);
                    index++;
                    appended++;
                }
                this._photosBody.appendChild(frag);
                for (const card of batchCards) {
                    this._observeCard(card);
                }
                if (index < items.length) {
                    this._requestIdle(step, { timeout: 300, onCancel: resolve });
                } else {
                    resolve();
                }
            };
            this._requestIdle(step, { timeout: 100, onCancel: resolve });
        });
    }
    _renderEmptyState(category) {
        if (!this._photosBody) return;
        this._clearElement(this._photosBody);
        const wrap = document.createElement('div');
        wrap.className = 'photos-empty';
        const icon = document.createElement('div');
        icon.className = 'photos-empty-icon';
        const title = document.createElement('div');
        title.className = 'photos-empty-title';
        const hint = document.createElement('div');
        hint.className = 'photos-empty-hint';
        wrap.appendChild(icon);
        wrap.appendChild(title);
        icon.innerHTML = getEmptyStateIcon(category);
        switch (category) {
            case 'favorites':
            case 'unsplash':
            case 'pixabay':
            case 'pexels':
            case 'bing':
                title.dataset.i18n = 'photosNoFavorites';
                title.textContent = t('photosNoFavorites');
                hint.dataset.i18n = 'photosNoFavoritesHint';
                hint.textContent = t('photosNoFavoritesHint');
                if (hint.textContent) wrap.appendChild(hint);
                break;
            case 'local':
                title.dataset.i18n = 'photosNoLocalFiles';
                title.textContent = t('photosNoLocalFiles');
                hint.dataset.i18n = 'photosNoLocalFilesHint';
                hint.textContent = t('photosNoLocalFilesHint');
                if (hint.textContent) wrap.appendChild(hint);
                break;
            case 'all':
            default:
                title.dataset.i18n = 'photosNoItems';
                title.textContent = t('photosNoItems');
                hint.dataset.i18n = 'photosNoItemsHint';
                hint.textContent = t('photosNoItemsHint');
                if (hint.textContent) wrap.appendChild(hint);
                break;
        }
        this._photosBody.appendChild(wrap);
    }
    _maybeInsertLibraryCard(libItem) {
        if (!libItem?.id) return;
        if (!this._photosBody) return;
        const category = this._currentCategory;
        const provider = String(libItem.provider || '');
        const shouldShowInCategory =
            category === 'favorites' ||
            category === 'all' ||
            (this._isRemoteProviderCategory(category) && provider === category);
        if (!shouldShowInCategory) return;
        if (this._renderPendingToken !== null || libItem.kind !== 'remote') {
            this._queueExternalRefresh();
            return;
        }
        const mapped = this._libraryRemoteToWallpaperItem(libItem);
        this._currentItems = this._currentItems.filter(
            (item) => item.id !== mapped.id || item.source === 'local'
        );
        const existing = this._getCardElementsById(libItem.id).find(
            (card) => card?.dataset?.source !== 'local'
        );
        if (existing) {
            // Undo can occur while the old card is still in its original DOM slot.
            const visibleCards = [...this._photosBody.querySelectorAll('.photos-card')].filter(
                (card) => card === existing || !card.hasAttribute('inert')
            );
            this._currentItems.splice(visibleCards.indexOf(existing), 0, mapped);
            return;
        }
        this._currentItems.unshift(mapped);
        if (this._photosBody.querySelector('.photos-empty')) {
            this._clearElement(this._photosBody);
        }
        const card = this._createWallpaperItemElement(mapped);
        this._photosBody.prepend(card);
        this._observeOrEnqueueCard(card);
    }
    _cssEscape(value) {
        const v = String(value ?? '');
        if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(v);
        return v.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
    }
    _getCardElementsById(id) {
        if (!this._window) return [];
        const selector = `.photos-card[data-wallpaper-id="${this._cssEscape(id)}"]`;
        return Array.from(this._window.querySelectorAll(selector));
    }
    _updateGridCardFavoriteState(id, isFavorited) {
        const cards = this._getCardElementsById(id);
        for (const card of cards) {
            if (card?.dataset?.source === 'local') continue;
            if (isFavorited) this._cancelCardRemoval(card);
            card.classList.toggle('is-favorite', Boolean(isFavorited));
            const btn = card.querySelector('button[data-action="toggle"]');
            if (!btn) continue;
            btn.classList.toggle('is-active', Boolean(isFavorited));
            btn.innerHTML = isFavorited ? ICONS.heartFillSmall : ICONS.heartSmall;
            btn.title = isFavorited ? t('ariaUnfavorite') : t('ariaFavorite');
        }
        const shouldRemoveOnUnfavorite =
            this._currentCategory === 'favorites' ||
            this._isRemoteProviderCategory(this._currentCategory) ||
            this._currentCategory === 'all';
        if (shouldRemoveOnUnfavorite && !isFavorited) {
            if (this._renderPendingToken !== null) this._queueExternalRefresh();
            this._currentItems = this._currentItems.filter(
                (item) => String(item.id) !== String(id) || item.source === 'local'
            );
            for (const card of cards) {
                if (card?.dataset?.source === 'local') continue;
                this._animateCardRemoval(card);
            }
        }
        this._invalidateCategoryCache(
            isFavorited
                ? null
                : ['favorites', 'all', ...REMOTE_PROVIDER_CATEGORIES, this._currentCategory]
        );
    }
    _animateCardRemoval(card) {
        if (!card || this._cardRemovalTimers.has(card)) return;
        const token = this._renderToken;
        card.setAttribute('inert', '');
        card.style.transition = 'opacity 0.3s ease-out, transform 0.3s ease-out';
        card.style.opacity = '0';
        card.style.transform = 'scale(0.95)';
        const timer = setTimeout(() => {
            this._cardRemovalTimers.delete(card);
            if (token !== this._renderToken) return;
            this._thumbIntersectionObserver?.unobserve(card);
            card.remove();
            if (this._photosBody && this._photosBody.children.length === 0) {
                this._renderEmptyState(this._currentCategory);
            }
        }, 300);
        this._cardRemovalTimers.set(card, timer);
    }
    _cancelCardRemoval(card) {
        const timer = this._cardRemovalTimers.get(card);
        if (timer === undefined) return;
        this._cardRemovalTimers.delete(card);
        clearTimeout(timer);
        card.removeAttribute('inert');
        card.style.removeProperty('transition');
        card.style.removeProperty('opacity');
        card.style.removeProperty('transform');
    }
    _invalidateCategoryCache(categories = null) {
        if (categories === null) {
            this._categoryCache.clear();
        } else {
            for (const cat of categories) {
                this._categoryCache.delete(cat);
            }
        }
    }
    async _refreshAfterLocalRemoval() {
        if (!this._isOpen) return;
        if (['local', 'all', 'favorites'].includes(this._currentCategory)) {
            // A single file can also appear as a favorite, including in a pending batch.
            await this._refreshAfterStateChange({ context: 'external' });
        } else {
            this._scheduleCountRefresh();
        }
    }
    async _syncImmersiveAfterStateChange() {
        await this._immersiveViewer.syncAfterStateChange();
    }
    _updateCountDisplay(elementId, count) {
        const el = this._window?.querySelector(`#${elementId}`);
        if (el) {
            el.textContent = count > 0 ? count : '';
        }
    }
    _refreshCurrentBackgroundId() {
        const current = this._backgroundSystem?.getCurrentBackground?.();
        if (current?.id) {
            this._currentBackgroundId = String(current.id);
            this._syncCurrentWallpaperCards();
            return;
        }
        void import('../backgrounds/controller.js')
            .then((bgModule) => {
                if (!this._backgroundSystem) {
                    this._backgroundSystem = bgModule.backgroundSystem;
                }
                const bg = this._backgroundSystem?.getCurrentBackground?.();
                this._currentBackgroundId = bg?.id ? String(bg.id) : null;
                this._syncCurrentWallpaperCards();
            })
            .catch(() => {});
    }
    _syncCurrentWallpaperCards() {
        if (!this._photosBody) return;
        const cards = this._photosBody.querySelectorAll('.photos-card');
        cards.forEach((card) => {
            if (!(card instanceof HTMLElement)) return;
            const id = card.dataset.wallpaperId || '';
            const isCurrent = Boolean(
                this._currentBackgroundId && id === String(this._currentBackgroundId)
            );
            card.classList.toggle('is-current-wallpaper', isCurrent);
        });
    }
    _createWallpaperItemElement(wallpaper) {
        const isLocal = wallpaper?.source === 'local';
        const isFavorited = wallpaper?.isFavorited === true;
        const isLocalPresent = wallpaper?.isLocalPresent !== false;
        const id = String(wallpaper?.id ?? '');
        const source = String(wallpaper?.source ?? 'unsplash');
        const authorName = String(wallpaper?.username || wallpaper?.favoriteData?.username || '');
        const isCurrent = Boolean(
            this._currentBackgroundId && id === String(this._currentBackgroundId)
        );
        const el = document.createElement('article');
        el.className = `photos-card${isFavorited ? ' is-favorite' : ''}${isLocal ? ' is-local' : ''}${isCurrent ? ' is-current-wallpaper' : ''}`;
        el.dataset.wallpaperId = id;
        el.dataset.source = source;
        const image = document.createElement('button');
        image.type = 'button';
        image.className = 'photos-card-image';
        image.dataset.action = 'preview';
        image.setAttribute('aria-label', String(wallpaper?.name || t('photos')));
        const skeleton = document.createElement('span');
        skeleton.className = 'photos-card-skeleton';
        image.appendChild(skeleton);
        const safeThumb = this._safeUrl(String(wallpaper?.thumbnail ?? ''), {
            allowBlob: true,
            allowExtension: true
        });
        const img = document.createElement('img');
        img.className = 'photos-card-img';
        img.alt = isLocal ? '' : String(wallpaper?.name ?? ''); // Local images don't show alt to avoid flickering
        img.loading = 'lazy';
        img.decoding = 'async';
        img.draggable = false;
        img.fetchPriority = 'low';
        if (safeThumb) {
            img.dataset.src = safeThumb;
            const isLocalBlob = safeThumb.startsWith('blob:');
            if (!isLocalBlob && this._thumbLoadedCache.has(safeThumb)) {
                img.src = safeThumb;
                img.dataset.thumbLoaded = '1';
                el.classList.add('is-loaded');
            }
        }
        image.appendChild(img);
        el.appendChild(image);
        const overlay = document.createElement('div');
        overlay.className = 'photos-card-overlay';
        if (authorName) {
            const author = document.createElement('span');
            author.className = 'photos-card-author';
            author.textContent = `@${authorName}`;
            overlay.appendChild(author);
        }
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'photos-card-apply';
        applyBtn.dataset.action = 'apply';
        applyBtn.dataset.wallpaperId = id;
        applyBtn.dataset.source = source;
        applyBtn.title = t('photosDetailApply');
        applyBtn.setAttribute('aria-label', t('photosDetailApply'));
        applyBtn.innerHTML = ICONS.apply;
        overlay.appendChild(applyBtn);
        el.appendChild(overlay);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.action = 'toggle';
        btn.dataset.wallpaperId = id;
        btn.dataset.source = source;
        if (isLocal) {
            btn.className = `photos-card-btn photos-card-btn--local photos-card-badge photos-card-badge--local${isLocalPresent ? ' is-active' : ''}`;
            btn.innerHTML = isLocalPresent ? ICONS.cloudFillSmall : ICONS.cloudSmall;
            btn.title = isLocalPresent ? t('photosLocalRemove') : t('photosLocalRestore');
        } else {
            btn.className = `photos-card-btn photos-card-btn--favorite photos-card-badge photos-card-badge--heart${isFavorited ? ' is-active' : ''}`;
            btn.innerHTML = isFavorited ? ICONS.heartFillSmall : ICONS.heartSmall;
            btn.title = isFavorited ? t('ariaUnfavorite') : t('ariaFavorite');
        }
        el.appendChild(btn);
        return el;
    }
    _bindPhotosEvents() {
        if (!this._window) return;
        const uploadBtn = this._window.querySelector('#photosUploadBtn');
        const uploadInput = this._window.querySelector('#photosUploadInput');
        if (uploadBtn && uploadInput) {
            this._events.add(uploadBtn, 'click', () => uploadInput.click());
            this._events.add(uploadInput, 'change', async (e) => {
                const files = e?.target?.files;
                if (files?.length > 0) {
                    await this._handleLocalFilesUpload(files);
                }
                uploadInput.value = '';
            });
        }
        const densitySlider = this._window.querySelector('#photosDensitySlider');
        if (densitySlider) {
            densitySlider.value = String(this._cardMinWidth);
            this._events.add(densitySlider, 'input', (e) => {
                const value = Number.parseInt(String(e.target?.value || ''), 10);
                if (!Number.isFinite(value)) return;
                const clamped = Math.max(140, Math.min(280, value));
                this._cardMinWidth = clamped;

                if (typeof requestAnimationFrame !== 'function') {
                    this._photosBody?.style.setProperty('--photos-card-min-width', `${clamped}px`);
                    return;
                }

                // Leading-edge commit applies immediately on the first event, while rapid
                // slider drags within the same frame coalesce to a single trailing rAF commit.
                if (!this._densitySliderRaf) {
                    this._photosBody?.style.setProperty('--photos-card-min-width', `${clamped}px`);
                    this._densitySliderPendingWidth = null;
                    this._densitySliderRaf = requestAnimationFrame(() => {
                        this._densitySliderRaf = null;
                        const pending = this._densitySliderPendingWidth;
                        this._densitySliderPendingWidth = null;
                        if (pending != null) {
                            this._photosBody?.style.setProperty(
                                '--photos-card-min-width',
                                `${pending}px`
                            );
                        }
                    });
                } else {
                    this._densitySliderPendingWidth = clamped;
                }
            });
        }
        const storageClearBtn = this._window.querySelector('#photosStorageClear');
        if (storageClearBtn) {
            this._events.add(storageClearBtn, 'click', async () => {
                await this._clearAssetsCache();
            });
        }
        const menu = this._window.querySelector('.photos-sidebar-menu');
        if (menu) {
            this._events.add(menu, 'click', (e) => {
                const item = e.target.closest('.mac-menu-item');
                if (item && item.dataset.category) {
                    this._renderCategory(item.dataset.category);
                }
            });
            this._bindSidebarKeyboardNav(menu, '.mac-menu-item', (item) => {
                if (item.dataset.category) {
                    this._renderCategory(item.dataset.category);
                }
            });
        }
        const scrollBody = this._window.querySelector('.photos-content-body');
        const contentRoot = this._window.querySelector('.photos-content');
        this._bindScrollEdge(scrollBody, contentRoot);
        const gallery = this._window.querySelector('.photos-gallery');
        if (gallery) {
            this._events.add(gallery, 'click', (e) => {
                const applyBtn = e.target.closest('button[data-action="apply"]');
                if (applyBtn) {
                    e.preventDefault();
                    e.stopPropagation();
                    const id = applyBtn.dataset.wallpaperId;
                    const source =
                        applyBtn.dataset.source || applyBtn.closest('.photos-card')?.dataset.source;
                    if (id && source) {
                        void this._applyWallpaper(id, source);
                    }
                    return;
                }
                const toggleBtn = e.target.closest('button[data-action="toggle"]');
                if (toggleBtn) {
                    e.preventDefault();
                    e.stopPropagation();
                    const id = toggleBtn.dataset.wallpaperId;
                    const source =
                        toggleBtn.dataset.source ||
                        toggleBtn.closest('.photos-card')?.dataset.source;
                    if (id && source) {
                        this._toggleItemFromGrid(id, source);
                    }
                    return;
                }
                const item = e.target.closest('.photos-card');
                if (item && item.dataset.wallpaperId) {
                    void this._immersiveViewer.show(
                        item.dataset.wallpaperId,
                        item.dataset.source,
                        item.querySelector('[data-action="preview"]')
                    );
                }
            });
        }
        this._immersiveViewer.bindEvents();
    }
    async _refreshAfterStateChange({ context } = {}) {
        if (context === 'external') {
            if (!this._isOpen || this.isDestroyed) return;
            const render = this._renderCategory(this._currentCategory);
            const token = this._renderToken;
            await render;
            if (token === this._renderToken) await this._syncImmersiveAfterStateChange();
            return;
        }
        await this._syncImmersiveAfterStateChange();
    }
    _scheduleCountRefresh() {
        this._timers.setTimeout(
            'photos.countRefresh',
            () => {
                void this._updateAllCounts();
            },
            300
        );
    }
}

Object.assign(
    PhotosWindow.prototype,
    PHOTOS_THUMBNAIL_METHODS,
    PHOTOS_DATA_METHODS,
    PHOTOS_ACTION_METHODS
);

let _instance = null;
export function getPhotosWindow() {
    if (!_instance) {
        _instance = new PhotosWindow();
    }
    return _instance;
}
export const photosWindow = {
    get isOpen() {
        return _instance?.isOpen ?? false;
    },
    open() {
        getPhotosWindow().open();
    },
    close() {
        _instance?.close();
    },
    toggle() {
        getPhotosWindow().toggle();
    }
};
