import { MacWindowBase } from '../../platform/mac-window-base.js';
import { t, initHtmlI18n } from '../../platform/i18n.js';
import { modalLayer } from '../../platform/modal-layer.js';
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

export class PhotosWindow extends MacWindowBase {
    constructor() {
        super();
        this._backgroundSystem = null;
        this._immersiveViewer = new ImmersiveViewer(this);
        this._pendingFavoriteRemoves = new Map();
        this._pendingLocalDeletes = new Map();
        this._hotReloadInFlight = 0;
        this._renderToken = 0;
        this._wheelThrottled = false;
        this._isWindowDragging = false;
        this._pendingExternalRefresh = false;
        this._thumbLoadGeneration = 0;
        this._thumbLoadPaused = false;
        this._thumbLoadQueue = [];
        this._thumbInFlight = 0;
        this._thumbMaxConcurrency = 6; // Increase concurrency to speed up first screen loading
        this._thumbIntersectionObserver = null; // Viewport observer
        this._thumbLoadedCache = new Set(); // Loaded thumbnail cache
        this._thumbUpgradeAttempted = new Set(); // Guard against repeated v1->v2 upgrades
        this._categoryCache = new Map();
        this._categoryCacheExpiry = 30000; // Cache expiration 30 seconds
        this._libraryItemsStorageHandler = null;
        this._idleTasks = new Set();
        this._cardMinWidth = 196;
        this._currentBackgroundId = null;
        this._immersiveDragController = null;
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
    _onAfterOpen() {
        this._refreshCurrentBackgroundId();
        void this._renderCategory(this._currentCategory || 'all');
        if (this._immersiveViewer.currentDetailItem) {
            const viewer = this._window?.querySelector('#photosImmersiveViewer');
            if (viewer) {
                viewer.classList.add('is-visible');
            }
        }
        this._requestIdle(() => void this._updateStorageStats(), { timeout: 1000 });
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
    }
    _onBeforeClose() {
        this._timers.clearTimeout('photos.toolbarHide');
        this._cancelIdleTasks();
        this._renderToken++;
        this._setWindowDragging(false);
        if (this._thumbIntersectionObserver) {
            this._thumbIntersectionObserver.disconnect();
            this._thumbIntersectionObserver = null;
        }
        this._thumbLoadGeneration++;
        this._thumbLoadQueue.length = 0;
        this._thumbInFlight = 0;
        this._immersiveViewer.hide();
        this._categoryCache.clear();
        void import('../backgrounds/image-pipeline.js')
            .then(({ blobUrlManager }) => {
                blobUrlManager.releaseScope('photos-window');
            })
            .catch(() => {
                /* ignore */
            });
        assetsStore.releaseAllObjectUrls();
    }
    _resetState() {
        this._currentCategory = 'all';
        this._isExpanded = false;
        this._window?.classList.remove('is-expanded');
        this._pendingLocalDeletes.clear();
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
    _requestIdle(callback, { timeout = 250 } = {}) {
        const task = { handle: null, cancel: null };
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
        this._events.add(window, 'background:localfiles-changed', async (e) => {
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
                this._removeGridCard(id);
                this._syncImmersiveAfterStateChange();
                this._scheduleCountRefresh();
                return;
            }
            if (action === 'restore' && id) {
                const shouldShowLocal =
                    this._currentCategory === 'local' || this._currentCategory === 'all';
                if (!shouldShowLocal) {
                    this._scheduleCountRefresh();
                    return;
                }
                try {
                    const { localFilesManager } = await import('../backgrounds/source-local.js');
                    await localFilesManager.init();
                    const file = await localFilesManager.getFile(id, this._thumbScope, {
                        releaseOld: false,
                        includeFull: false,
                        includeSmall: true
                    });
                    if (!file) {
                        void this._refreshAfterStateChange({ context: 'external' });
                        return;
                    }
                    if (this._photosBody?.querySelector('.photos-empty')) {
                        this._clearElement(this._photosBody);
                    }
                    const alreadyExists = this._getCardElementsById(id).some(
                        (card) => card?.dataset?.source === 'local'
                    );
                    if (!alreadyExists && this._photosBody) {
                        this._photosBody.prepend(
                            this._createWallpaperItemElement({
                                id: file.id,
                                name: file.name || 'Local Image',
                                thumbnail: file.urls?.small || file.urls?.full,
                                fullImage: file.urls?.full,
                                source: 'local',
                                provider: 'local',
                                isFavorited: false
                            })
                        );
                        this._drainThumbQueue();
                    }
                    this._scheduleCountRefresh();
                    return;
                } catch {
                    void this._refreshAfterStateChange({ context: 'external' });
                    return;
                }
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
        if (!this._photosBody) return;
        const token = ++this._renderToken;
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
        const hasLocalImages = category === 'local' || category === 'all';
        if (!hasLocalImages && cached && now - cached.timestamp < this._categoryCacheExpiry) {
            items = cached.items;
            useCache = true;
        }
        if (!useCache) {
            this._photosBody.innerHTML =
                '<div class="photos-loading"><div class="photos-loading-spinner"></div></div>';
        }
        try {
            if (useCache && items.length > 0) {
                if (token !== this._renderToken) return;
                this._clearElement(this._photosBody);
                this._thumbLoadGeneration++;
                this._thumbLoadQueue.length = 0;
                this._thumbInFlight = 0;
                this._initIntersectionObserver();
                await this._renderItemsInBatches(items, token);
                this._requestIdle(
                    async () => {
                        await this._refreshCategoryDataInBackground(category);
                    },
                    { timeout: 1000 }
                );
            } else {
                items = await this._getItemsForCategory(category);
                this._categoryCache.set(cacheKey, { items, timestamp: now });
                if (items.length === 0) {
                    if (token !== this._renderToken) return;
                    this._renderEmptyState(category);
                } else {
                    if (token !== this._renderToken) return;
                    this._clearElement(this._photosBody);
                    this._thumbLoadGeneration++;
                    this._thumbLoadQueue.length = 0;
                    this._thumbInFlight = 0;
                    this._initIntersectionObserver();
                    await this._renderItemsInBatches(items, token);
                }
            }
            this._requestIdle(() => void this._updateAllCounts(), { timeout: 800 });
        } catch (error) {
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
        }
    }
    async _refreshCategoryDataInBackground(category) {
        try {
            const freshItems = await this._getItemsForCategory(category);
            this._categoryCache.set(category, { items: freshItems, timestamp: Date.now() });
            if (this._currentCategory !== category) return;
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
                let appended = 0;
                const currentBatchSize = index === 0 ? firstBatchSize : batchSize;
                while (index < items.length && appended < currentBatchSize) {
                    if (
                        deadline &&
                        typeof deadline.timeRemaining === 'function' &&
                        deadline.timeRemaining() <= 0
                    )
                        break;
                    const card = this._createWallpaperItemElement(items[index]);
                    frag.appendChild(card);
                    index++;
                    appended++;
                }
                this._photosBody.appendChild(frag);
                const newCards = this._photosBody.querySelectorAll(
                    '.photos-card:not([data-observed])'
                );
                newCards.forEach((card) => {
                    card.dataset.observed = '1';
                    this._observeCard(card);
                });
                if (index < items.length) {
                    this._requestIdle(step, { timeout: 300 });
                } else {
                    resolve();
                }
            };
            this._requestIdle(step, { timeout: 100 });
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
        const alreadyExists = this._getCardElementsById(libItem.id).some(
            (card) => card?.dataset?.source !== 'local'
        );
        if (alreadyExists) return;
        if (this._photosBody.querySelector('.photos-empty')) {
            this._clearElement(this._photosBody);
        }
        if (libItem.kind === 'remote') {
            this._photosBody.prepend(
                this._createWallpaperItemElement(this._libraryRemoteToWallpaperItem(libItem))
            );
            this._drainThumbQueue();
        }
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
        if (!card) return;
        card.style.transition = 'opacity 0.3s ease-out, transform 0.3s ease-out';
        card.style.opacity = '0';
        card.style.transform = 'scale(0.95)';
        setTimeout(() => {
            card.remove();
            if (this._photosBody && this._photosBody.children.length === 0) {
                this._renderEmptyState(this._currentCategory);
            }
        }, 300);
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
    _removeGridCard(id, { source, animate = true } = {}) {
        const cards = this._getCardElementsById(id);
        for (const card of cards) {
            if (source && card?.dataset?.source !== source) continue;
            if (animate) {
                this._animateCardRemoval(card);
            } else {
                card.remove();
            }
        }
        this._invalidateCategoryCache(['local', 'all', this._currentCategory]);
        if (!animate && this._photosBody && this._photosBody.children.length === 0) {
            this._renderEmptyState(this._currentCategory);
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
        const image = document.createElement('div');
        image.className = 'photos-card-image';
        const skeleton = document.createElement('div');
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
            } else {
                this._enqueueThumbnail(img);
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
                this._cardMinWidth = Math.max(140, Math.min(280, value));
                this._photosBody?.style.setProperty(
                    '--photos-card-min-width',
                    `${this._cardMinWidth}px`
                );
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
                    this._immersiveViewer.show(item.dataset.wallpaperId, item.dataset.source);
                }
            });
        }
        this._immersiveViewer.bindEvents();
    }
    async _refreshAfterStateChange({ context } = {}) {
        if (context === 'external') {
            await this._renderCategory(this._currentCategory);
            await this._syncImmersiveAfterStateChange();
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
