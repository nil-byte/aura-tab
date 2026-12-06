import { t } from '../../platform/i18n.js';
import { assetsStore } from '../backgrounds/assets-store.js';
import { blobUrlManager } from '../backgrounds/blob-url-manager.js';
import { CACHE_CONFIG } from '../backgrounds/types.js';
import { restoreFocus } from '../../shared/focus-restoration.js';
import { fetchBlobWithTimeout } from '../../shared/net.js';
import { ICONS } from './icons.js';

const IMAGE_EXTENSIONS = new Map([
    ['image/avif', 'avif'],
    ['image/bmp', 'bmp'],
    ['image/gif', 'gif'],
    ['image/png', 'png'],
    ['image/webp', 'webp']
]);

let nextScopeId = 0;

export class ImmersiveViewer {
    constructor(host) {
        this._host = host;

        this._loadSeq = 0;
        this._sharpCleanupTimer = null;
        this._preloadCache = new Map();
        this._cacheScope = `photos-immersive-${++nextScopeId}`;
        this._listScope = null;
        this._listRequest = 0;
        this._localImageUrls = null;
        this._cacheWindowSize = 2;
        this._preloadWorkers = new Map();

        this._currentImageList = [];
        this._currentImageIndex = 0;
        this._currentDetailItem = null;

        this._wheelThrottled = false;
        this._isInfoPanelVisible = false;
        this._applyInProgress = false;
        this._previousBodyOverflow = null;
        this._galleryFocus = null;

        this._isDestroyed = false;
    }

    get currentDetailItem() {
        return this._currentDetailItem;
    }

    bindEvents() {
        const viewer = this._host._window?.querySelector('#photosImmersiveViewer');
        if (!viewer) return;

        const backdrop = viewer.querySelector('#immersiveBackdrop');
        if (backdrop) {
            this._host._events.add(backdrop, 'click', () => this.hide());
        }

        const imageContainer = viewer.querySelector('.immersive-image-container');
        if (imageContainer) {
            this._host._events.add(imageContainer, 'click', (e) => {
                if (e.target === imageContainer) {
                    this.hide();
                }
            });
        }

        const closeBtn = viewer.querySelector('#immersiveClose');
        if (closeBtn) {
            this._host._events.add(closeBtn, 'click', () => this.hide());
        }

        const toolbarPrevBtn = viewer.querySelector('#immersiveToolbarPrev');
        const toolbarNextBtn = viewer.querySelector('#immersiveToolbarNext');
        if (toolbarPrevBtn) {
            this._host._events.add(toolbarPrevBtn, 'click', () => this._navigate(-1));
        }
        if (toolbarNextBtn) {
            this._host._events.add(toolbarNextBtn, 'click', () => this._navigate(1));
        }

        const infoBtn = viewer.querySelector('#immersiveInfo');
        if (infoBtn) {
            this._host._events.add(infoBtn, 'click', () => this._toggleInfoPanel());
        }

        const favoriteBtn = viewer.querySelector('#immersiveFavorite');
        if (favoriteBtn) {
            this._host._events.add(favoriteBtn, 'click', () => this._toggleFavorite());
        }

        const downloadBtn = viewer.querySelector('#immersiveDownload');
        if (downloadBtn) {
            this._host._events.add(downloadBtn, 'click', () => this._downloadCurrent());
        }

        const applyBtn = viewer.querySelector('#immersiveApply');
        if (applyBtn) {
            this._host._events.add(applyBtn, 'click', () => this._applyCurrent());
        }

        const retryBtn = viewer.querySelector('#immersiveRetry');
        if (retryBtn) {
            this._host._events.add(retryBtn, 'click', () => this._loadCurrentImage());
        }

        this._host._events.add(
            viewer,
            'wheel',
            (e) => {
                if (!viewer.classList.contains('is-visible')) return;
                e.preventDefault();

                if (this._wheelThrottled) return;
                this._wheelThrottled = true;

                if (e.deltaY > 0) {
                    this._navigate(1);
                } else if (e.deltaY < 0) {
                    this._navigate(-1);
                }

                this._host._timers.setTimeout(
                    'photos.previewWheel',
                    () => {
                        this._wheelThrottled = false;
                    },
                    200
                );
            },
            { passive: false }
        );

        this._host._events.add(viewer, 'mousemove', () => {
            if (!viewer.classList.contains('is-visible')) return;
            viewer.classList.remove('toolbar-hidden');
            this._resetToolbarTimer();
        });

        this._host._events.add(viewer, 'focusin', () => {
            if (viewer.classList.contains('is-visible')) this._resetToolbarTimer();
        });
        this._host._events.add(viewer, 'focusout', (e) => {
            if (viewer.classList.contains('is-visible')) this._resetToolbarTimer(e.relatedTarget);
        });
        this._host._events.add(viewer, 'keydown', (e) => {
            if (
                !viewer.classList.contains('is-visible') ||
                this._host._window?.dataset.windowActive === 'false' ||
                e.defaultPrevented ||
                e.ctrlKey ||
                e.metaKey ||
                e.altKey
            )
                return;

            switch (e.key) {
                case 'Escape':
                    e.preventDefault();
                    this.hide();
                    break;
                case 'ArrowLeft':
                    e.preventDefault();
                    this._navigate(-1);
                    break;
                case 'ArrowRight':
                    e.preventDefault();
                    this._navigate(1);
                    break;
                case 'f':
                case 'F':
                    e.preventDefault();
                    this._toggleFavorite();
                    break;
                case 'd':
                case 'D':
                    e.preventDefault();
                    this._downloadCurrent();
                    break;
                case 'Enter':
                    if (e.target instanceof Element && e.target.closest('button, a[href]')) break;
                    e.preventDefault();
                    this._applyCurrent();
                    break;
                case 'i':
                case 'I':
                    e.preventDefault();
                    this._toggleInfoPanel();
                    break;
            }
        });
    }

    async show(wallpaperId, source = 'system', opener = null) {
        const viewer = this._host._window?.querySelector('#photosImmersiveViewer');
        if (!viewer || this._isDestroyed) return;
        const seq = ++this._loadSeq;
        this._abortPreloaders();
        this._listRequest++;

        if (Array.isArray(this._host._currentItems) && this._host._currentItems.length > 0) {
            this._currentImageList = [...this._host._currentItems];
        } else {
            if (!(await this._buildImageList())) return;
        }
        if (seq !== this._loadSeq || this._currentImageList.length === 0) return;

        this._currentImageIndex = this._currentImageList.findIndex(
            (item) => item.id === wallpaperId && item.source === source
        );

        if (this._currentImageIndex === -1) {
            this._currentImageIndex = 0;
        }

        const initialItem = this._currentImageList[this._currentImageIndex] || null;
        if (initialItem) {
            this._currentDetailItem = initialItem;
            const imageEl = viewer.querySelector('#immersiveImage');
            const cardImg = this._host
                ._getCardElementsById(initialItem.id)
                ?.find((c) => c?.dataset?.source === initialItem.source)
                ?.querySelector('.photos-card-img');
            const cacheKey = `${initialItem.source}:${initialItem.id}`;
            const cachedPreviewUrl = this._preloadCache.get(cacheKey);
            const quickPreview =
                cachedPreviewUrl ||
                cardImg?.currentSrc ||
                cardImg?.src ||
                initialItem.thumbnail ||
                '';
            if (imageEl) {
                if (cachedPreviewUrl) {
                    this._clearImageVisualStates(imageEl);
                    imageEl.src = cachedPreviewUrl;
                } else if (quickPreview) {
                    imageEl.classList.add('is-blur-placeholder');
                    imageEl.classList.remove('is-transitioning', 'is-sharp');
                    imageEl.src = quickPreview;
                } else {
                    this._clearImageVisualStates(imageEl);
                }
            }
        }

        if (!viewer.classList.contains('is-visible')) {
            this._galleryFocus = opener || document.activeElement;
            this._setGalleryInert(true);
        }
        viewer.removeAttribute('inert');
        viewer.classList.add('is-visible');
        viewer.focus({ preventScroll: true });
        if (this._previousBodyOverflow === null) {
            this._previousBodyOverflow = document.body.style.overflow;
            document.body.style.overflow = 'hidden';
        }
        this._resetToolbarTimer();

        await this._loadCurrentImage();
    }

    dismiss() {
        if (
            !this._host._window
                ?.querySelector('#photosImmersiveViewer')
                ?.classList.contains('is-visible')
        ) {
            return false;
        }
        this.hide();
        return true;
    }

    _setGalleryInert(inert) {
        for (const section of this._host._window?.querySelectorAll(
            '.photos-sidebar, .photos-content'
        ) || []) {
            section.toggleAttribute('inert', inert);
        }
    }

    hide({ restoreGalleryFocus = true } = {}) {
        const viewer = this._host._window?.querySelector('#photosImmersiveViewer');
        const hadFocus = viewer?.contains(document.activeElement);
        const wasVisible = viewer?.classList.contains('is-visible');
        if (viewer) {
            viewer.classList.remove('is-visible');
            viewer.classList.remove('toolbar-hidden');
            viewer.setAttribute('inert', '');
        }
        if (wasVisible) {
            this._setGalleryInert(false);
            if (hadFocus && restoreGalleryFocus) {
                restoreFocus(this._galleryFocus, {
                    excludeRoot: viewer,
                    fallbackElement: this._host._window.querySelector('.mac-menu-item.active')
                });
            }
        }
        this._galleryFocus = null;

        clearTimeout(this._sharpCleanupTimer);
        this._sharpCleanupTimer = null;
        this._loadSeq++;
        this._clearImageVisualStates(viewer?.querySelector('#immersiveImage'));
        this._abortPreloaders();
        for (const url of this._preloadCache.values()) {
            blobUrlManager.release(url, true);
        }
        this._preloadCache.clear();
        this._releaseLocalUrls(this._localImageUrls);
        this._localImageUrls = null;
        blobUrlManager.releaseScope(this._cacheScope);
        blobUrlManager.releaseScope(this._listScope);
        this._cacheScope = `photos-immersive-${++nextScopeId}`;
        this._listScope = null;
        this._listRequest++;
        this._currentImageList = [];
        const image = viewer?.querySelector('#immersiveImage');
        image?.removeAttribute('src');
        const loading = viewer?.querySelector('#immersiveLoading');
        if (loading) loading.style.display = 'none';

        const infoPanel = this._host._window?.querySelector('#immersiveInfoPanel');
        if (infoPanel) {
            infoPanel.classList.remove('is-visible');
        }
        this._isInfoPanelVisible = false;

        const infoBtn = this._host._window?.querySelector('#immersiveInfo');
        if (infoBtn) {
            infoBtn.classList.remove('is-active');
        }

        if (this._previousBodyOverflow !== null) {
            if (document.body.style.overflow === 'hidden') {
                document.body.style.overflow = this._previousBodyOverflow;
            }
            this._previousBodyOverflow = null;
        }
        this._currentDetailItem = null;

        this._host._timers.clearTimeout('photos.toolbarHide');
        this._host._timers.clearTimeout('photos.previewWheel');
        this._wheelThrottled = false;
    }

    async syncAfterStateChange() {
        if (!this._currentDetailItem) return;
        if (!(await this._buildImageList())) return;
        const item = this._currentDetailItem;
        if (!item) return;

        const newIndex = this._currentImageList.findIndex(
            (i) => i.id === item.id && i.source === item.source
        );

        if (newIndex === -1) {
            if (this._currentImageList.length > 0) {
                this._currentImageIndex = Math.min(
                    this._currentImageIndex,
                    this._currentImageList.length - 1
                );
                await this._loadCurrentImage();
            } else {
                this.hide();
            }
        } else {
            this._currentImageIndex = newIndex;
            this._updateSelectionUi();
        }
    }

    _abortPreloaders() {
        for (const cancel of this._preloadWorkers.values()) cancel();
    }

    destroy() {
        if (this._isDestroyed) return;
        this.hide();
        this._isDestroyed = true;
    }

    async _buildImageList() {
        const request = ++this._listRequest;
        const category = this._host._currentCategory;
        const scope = `photos-viewer-list-${++nextScopeId}`;
        const options = { localScope: scope };
        let items;
        let adopted = false;
        try {
            switch (category) {
                case 'all':
                    items = await this._host._getAllItems(options);
                    break;
                case 'favorites':
                    items = await this._host._getFavoriteItems(null, options);
                    break;
                case 'local':
                    items = await this._host._getLocalItems(options);
                    break;
                default:
                    items = await this._host._getFavoriteItems(category, options);
            }
            if (
                request !== this._listRequest ||
                category !== this._host._currentCategory ||
                this._isDestroyed
            )
                return false;
            blobUrlManager.releaseScope(this._listScope);
            this._listScope = scope;
            this._currentImageList = items;
            adopted = true;
            return true;
        } catch (error) {
            console.warn('[ImmersiveViewer] Could not refresh the preview list:', error);
            return false;
        } finally {
            if (!adopted) blobUrlManager.releaseScope(scope);
        }
    }

    _releaseLocalUrls(urls) {
        if (urls?.full) blobUrlManager.release(urls.full, true);
        if (urls?.small) blobUrlManager.release(urls.small, true);
    }

    async _readLocalImage(fileId, seq, includeSmall) {
        const scope = this._cacheScope;
        const { localFilesManager } = await import('../backgrounds/source-local.js');
        if (seq !== this._loadSeq) return null;
        const result = await localFilesManager.getFile(fileId, scope, {
            releaseOld: false,
            includeFull: true,
            includeSmall
        });
        if (seq !== this._loadSeq) {
            this._releaseLocalUrls(result?.urls);
            return null;
        }
        return result;
    }

    _resolveViewerUrls(detailItem) {
        const fullBase =
            detailItem?.urls?.raw ||
            detailItem?.urls?.full ||
            detailItem?.fullImage ||
            detailItem?.thumbnail ||
            '';

        const thumbnailUrl =
            detailItem?.source === 'local' || detailItem?.kind === 'local'
                ? detailItem?.urls?.small || detailItem?.thumbnail || ''
                : detailItem?.thumbnail || detailItem?.urls?.small || detailItem?.urls?.thumb || '';

        if (!fullBase) {
            return { primaryUrl: '', fallbackUrl: '', thumbnailUrl: '' };
        }

        let primaryUrl = fullBase;

        if (this._host._isAppendableRemoteUrl(fullBase)) {
            const provider = detailItem?.provider || detailItem?.favoriteData?.provider || '';
            let host;
            try {
                host = new URL(fullBase).host;
            } catch {
                host = '';
            }

            const isUnsplash = provider === 'unsplash' || host.includes('unsplash.com');
            const isPexels = provider === 'pexels' || host.includes('pexels.com');

            if (isUnsplash) {
                primaryUrl = this._host._buildUrlWithParams(fullBase, {
                    auto: 'format',
                    fit: 'max',
                    w: 2400,
                    q: 90
                });
            } else if (isPexels) {
                primaryUrl = this._host._buildUrlWithParams(fullBase, {
                    auto: 'compress',
                    cs: 'tinysrgb',
                    fit: 'max',
                    w: 2400,
                    q: 90,
                    fm: 'webp'
                });
            }
        }

        const fallbackUrl = thumbnailUrl || fullBase;
        return { primaryUrl, fallbackUrl, thumbnailUrl };
    }

    _clearImageVisualStates(imageEl) {
        if (!imageEl) return;
        imageEl.classList.remove('is-transitioning', 'is-blur-placeholder', 'is-sharp');
    }

    _revealLoadedImage(imageEl, seq, hadBlurPlaceholder) {
        if (!imageEl || seq !== this._loadSeq) return;
        if (!hadBlurPlaceholder && !imageEl.classList.contains('is-blur-placeholder')) {
            this._clearImageVisualStates(imageEl);
            return;
        }
        imageEl.classList.remove('is-transitioning');
        imageEl.classList.add('is-sharp');
        clearTimeout(this._sharpCleanupTimer);
        this._sharpCleanupTimer = setTimeout(() => {
            if (seq === this._loadSeq) {
                this._clearImageVisualStates(imageEl);
            }
        }, 520);
    }

    _showLoadError(imageEl, loadingEl, errorEl, errorTextEl, seq) {
        if (seq !== this._loadSeq) return;
        this._clearImageVisualStates(imageEl);
        imageEl?.removeAttribute('src');
        if (loadingEl) loadingEl.style.display = 'none';
        if (errorEl) {
            if (errorTextEl) errorTextEl.textContent = t('downloadFailed');
            errorEl.style.display = 'flex';
        }
    }

    _preloadImage(url, { lowPriority = false } = {}) {
        const preloader = new Image();
        preloader.decoding = 'async';
        if (lowPriority) preloader.fetchPriority = 'low';
        return new Promise((resolve) => {
            const settle = (loaded, abort = false) => {
                if (!this._preloadWorkers.delete(preloader)) return;
                preloader.onload = null;
                preloader.onerror = null;
                if (abort) preloader.src = '';
                resolve(loaded);
            };
            this._preloadWorkers.set(preloader, () => settle(false, true));
            preloader.onload = async () => {
                try {
                    if (typeof preloader.decode === 'function') await preloader.decode();
                    settle(true);
                } catch {
                    settle(false);
                }
            };
            preloader.onerror = () => settle(false);
            preloader.src = url;
        });
    }

    async _preloadAndSwapImage(url, imageEl, seq) {
        if (!url || !imageEl || seq !== this._loadSeq) return false;
        if (!(await this._preloadImage(url)) || seq !== this._loadSeq) return false;
        imageEl.src = url;
        return true;
    }

    async _loadCurrentImage() {
        if (this._isDestroyed || this._currentImageList.length === 0) return;

        const item = this._currentImageList[this._currentImageIndex];
        if (!item) return;

        const imageEl = this._host._window?.querySelector('#immersiveImage');
        const loadingEl = this._host._window?.querySelector('#immersiveLoading');
        const errorEl = this._host._window?.querySelector('#immersiveError');
        const errorTextEl = this._host._window?.querySelector('#immersiveErrorText');

        if (!imageEl) return;

        const cacheKey = `${item.source}:${item.id}`;
        const cacheEpoch = this._host._assetCacheEpoch;
        let cachedUrl = this._preloadCache.get(cacheKey);
        clearTimeout(this._sharpCleanupTimer);
        this._sharpCleanupTimer = null;
        const seq = ++this._loadSeq;
        this._abortPreloaders();
        this._releaseLocalUrls(this._localImageUrls);
        this._localImageUrls = null;
        if (errorEl) errorEl.style.display = 'none';
        if (loadingEl) loadingEl.style.display = 'none';
        this._currentDetailItem = item;
        this._updateSelectionUi();

        let itemData = null;
        try {
            switch (item.source) {
                case 'favorite': {
                    try {
                        const { libraryStore } = await import('../backgrounds/library-store.js');
                        await libraryStore.init();
                        const lib = libraryStore.get(item.id);
                        if (lib) {
                            if (lib.kind === 'local' && lib.localFileId) {
                                if (cachedUrl) {
                                    itemData = {
                                        ...lib,
                                        thumbnail: item.thumbnail || '',
                                        fullImage: cachedUrl,
                                        urls: { full: cachedUrl, small: item.thumbnail || '' }
                                    };
                                } else {
                                    const fileData = await this._readLocalImage(
                                        lib.localFileId,
                                        seq,
                                        true
                                    );
                                    if (seq !== this._loadSeq) {
                                        this._releaseLocalUrls(fileData?.urls);
                                        return;
                                    }
                                    this._localImageUrls = fileData?.urls || null;
                                    if (fileData?.urls?.full || fileData?.urls?.small) {
                                        itemData = {
                                            ...lib,
                                            thumbnail: fileData.urls.small || '',
                                            fullImage: fileData.urls.full || '',
                                            urls: {
                                                full: fileData.urls.full || '',
                                                small: fileData.urls.small || ''
                                            }
                                        };
                                    } else {
                                        itemData = lib;
                                    }
                                }
                            } else if (lib.kind === 'remote') {
                                const remote = lib.remote || {};
                                itemData = {
                                    ...lib,
                                    urls: {
                                        raw: remote.downloadUrl || remote.rawUrl || '',
                                        thumbParams: remote.thumbParams || ''
                                    },
                                    downloadUrl: remote.downloadUrl || remote.rawUrl || ''
                                };
                            } else {
                                itemData = lib;
                            }
                        }
                    } catch {
                        itemData = null;
                    }
                    break;
                }
                case 'local': {
                    if (cachedUrl) {
                        itemData = {
                            ...item,
                            fullImage: cachedUrl,
                            urls: {
                                full: cachedUrl,
                                small: item.thumbnail || ''
                            }
                        };
                    } else {
                        itemData = await this._readLocalImage(item.id, seq, true);
                        if (seq !== this._loadSeq) {
                            this._releaseLocalUrls(itemData?.urls);
                            return;
                        }
                        this._localImageUrls = itemData?.urls || null;
                    }
                    break;
                }
                default:
                    console.warn('[ImmersiveViewer] Unknown source:', item.source);
                    break;
            }
        } catch (error) {
            console.error('[ImmersiveViewer] Failed to load image data:', error);
        }

        if (seq !== this._loadSeq) return;

        if (!itemData) {
            itemData = item;
        }

        this._currentDetailItem = { ...itemData, ...item, source: item.source };
        this._updateSelectionUi();

        const { primaryUrl, fallbackUrl, thumbnailUrl } = this._resolveViewerUrls(
            this._currentDetailItem
        );
        if (!primaryUrl) {
            console.warn('[ImmersiveViewer] No image URL available');
            this._showLoadError(imageEl, loadingEl, errorEl, errorTextEl, seq);
            return;
        }

        if (item.source === 'favorite' && !cachedUrl) {
            try {
                const fullBlob = await assetsStore.getFullImage(item.id);
                if (fullBlob && seq === this._loadSeq) {
                    const objectUrl = URL.createObjectURL(fullBlob);
                    this._preloadCache.set(cacheKey, objectUrl);
                    cachedUrl = objectUrl;
                }
            } catch {}
            if (seq !== this._loadSeq) return;
            if (!cachedUrl) {
                void import('../backgrounds/library-store.js')
                    .then(({ libraryStore }) => {
                        void libraryStore.enqueueDownload(item.id);
                    })
                    .catch(() => {});
            }
        }

        if (seq !== this._loadSeq) return;

        if (thumbnailUrl && !cachedUrl) {
            imageEl.classList.add('is-blur-placeholder');
            imageEl.classList.remove('is-transitioning', 'is-sharp');
            imageEl.src = thumbnailUrl;

            const loadingTimeout = setTimeout(() => {
                if (seq === this._loadSeq && loadingEl) {
                    loadingEl.style.display = 'block';
                }
            }, 300);

            const hdLoaded = await this._preloadAndSwapImage(primaryUrl, imageEl, seq);

            clearTimeout(loadingTimeout);
            if (seq !== this._loadSeq) return;

            if (hdLoaded) {
                this._revealLoadedImage(imageEl, seq, true);

                if (
                    item.source === 'favorite' &&
                    item.kind !== 'local' &&
                    primaryUrl &&
                    !assetsStore.isDegraded()
                ) {
                    this._cacheFullImageInBackground(item.id, primaryUrl, cacheEpoch);
                }
            } else {
                const fallbackOk = await this._preloadAndSwapImage(fallbackUrl, imageEl, seq);
                if (seq !== this._loadSeq) return;
                if (fallbackOk) {
                    this._revealLoadedImage(imageEl, seq, true);
                } else {
                    this._showLoadError(imageEl, loadingEl, errorEl, errorTextEl, seq);
                    return;
                }
            }
        } else {
            const hadBlurPlaceholder = imageEl.classList.contains('is-blur-placeholder');
            if (!hadBlurPlaceholder) {
                imageEl.classList.add('is-transitioning');
            }
            const loadingTimeout = setTimeout(
                () => {
                    if (seq === this._loadSeq && loadingEl) {
                        loadingEl.style.display = 'block';
                    }
                },
                cachedUrl ? 120 : 0
            );

            let ok = await this._preloadAndSwapImage(cachedUrl || primaryUrl, imageEl, seq);
            if (seq !== this._loadSeq) {
                clearTimeout(loadingTimeout);
                return;
            }

            if (!ok && fallbackUrl) {
                ok = await this._preloadAndSwapImage(fallbackUrl, imageEl, seq);
            }

            clearTimeout(loadingTimeout);
            if (seq !== this._loadSeq) return;

            if (!ok) {
                this._showLoadError(imageEl, loadingEl, errorEl, errorTextEl, seq);
                return;
            }

            this._revealLoadedImage(imageEl, seq, hadBlurPlaceholder);

            if (
                !cachedUrl &&
                item.source === 'favorite' &&
                item.kind !== 'local' &&
                primaryUrl &&
                !assetsStore.isDegraded()
            ) {
                this._cacheFullImageInBackground(item.id, primaryUrl, cacheEpoch);
            }
        }

        if (seq !== this._loadSeq) return;

        if (loadingEl) loadingEl.style.display = 'none';

        this._preloadAdjacentImages();
    }

    _updateSelectionUi() {
        const counterEl = this._host._window?.querySelector('#immersiveCounter');
        if (counterEl) {
            counterEl.textContent = `${this._currentImageIndex + 1} / ${this._currentImageList.length}`;
        }

        const topbarMetaEl = this._host._window?.querySelector('#immersiveTopbarMeta');
        if (topbarMetaEl) {
            const detail = this._currentDetailItem;
            topbarMetaEl.textContent = detail?.username
                ? `@${detail.username}`
                : detail?.provider
                  ? String(detail.provider)
                  : '';
        }

        this._updateNavButtons();
        this._updateFavoriteButton();
        this._renderInfoPanel();
    }

    _cacheFullImageInBackground(id, url, epoch) {
        if (!id || !url || !/^https?:\/\//i.test(url)) return;
        const canWrite = () => this._host._canWriteCachedAsset(epoch);
        this._host._requestIdle(
            async () => {
                try {
                    if (!canWrite() || (await assetsStore.hasFullImage(id))) return;
                    if (!canWrite()) return;
                    const fetched = await fetchBlobWithTimeout(url, {}, 30000);
                    if (!fetched.ok || !fetched.blob || fetched.blob.size === 0 || !canWrite())
                        return;
                    if (!(await assetsStore.hasThumbnail(id))) {
                        if (!canWrite()) return;
                        const thumbBlob = await assetsStore.compressBlobToThumbnail(fetched.blob);
                        if (thumbBlob && canWrite()) {
                            await assetsStore.saveThumbnail(id, thumbBlob, {
                                provider: 'favorite',
                                sourceUrl: url
                            });
                        }
                    }
                    if (canWrite()) await assetsStore.saveFullImage(id, fetched.blob);
                } catch {}
            },
            { timeout: 1000 }
        );
    }

    _preloadAdjacentImages() {
        const seq = this._loadSeq;
        this._host._requestIdle(
            async () => {
                if (seq !== this._loadSeq) return;
                const candidates = [];
                for (let i = 1; i <= this._cacheWindowSize; i++) {
                    for (const idx of [this._currentImageIndex + i, this._currentImageIndex - i]) {
                        const item = this._currentImageList[idx];
                        if (item) candidates.push(item);
                    }
                }
                this._manageCache();
                let cursor = 0;
                const worker = async () => {
                    while (cursor < candidates.length && seq === this._loadSeq) {
                        const item = candidates[cursor++];
                        const key = `${item.source}:${item.id}`;
                        if (this._preloadCache.has(key)) continue;
                        let local;
                        try {
                            if (item.source === 'local' || item.kind === 'local') {
                                local = await this._readLocalImage(
                                    item.localFileId || item.id,
                                    seq,
                                    false
                                );
                                const url = local?.urls?.full;
                                if (seq !== this._loadSeq || !url) continue;
                                if (
                                    (await this._preloadImage(url, { lowPriority: true })) &&
                                    seq === this._loadSeq
                                ) {
                                    this._preloadCache.set(key, url);
                                    local = null;
                                }
                            } else {
                                const blob =
                                    item.source === 'favorite'
                                        ? await assetsStore.getFullImage(item.id).catch(() => null)
                                        : null;
                                if (seq !== this._loadSeq) continue;
                                if (blob) {
                                    this._preloadCache.set(key, URL.createObjectURL(blob));
                                    continue;
                                }
                                const { primaryUrl } = this._resolveViewerUrls(item);
                                if (
                                    !this._host._isSafeUrl(primaryUrl, {
                                        allowBlob: true,
                                        allowExtension: true
                                    })
                                )
                                    continue;
                                if (
                                    (await this._preloadImage(primaryUrl, { lowPriority: true })) &&
                                    seq === this._loadSeq
                                )
                                    this._preloadCache.set(key, primaryUrl);
                            }
                        } catch {
                            // Neighbor preloads are optional.
                        } finally {
                            this._releaseLocalUrls(local?.urls);
                        }
                    }
                };
                await Promise.all([worker(), worker()]);
            },
            { timeout: 300 }
        );
    }

    _manageCache() {
        const size = this._cacheWindowSize;
        const start = Math.max(0, this._currentImageIndex - size);
        const end = Math.min(this._currentImageList.length - 1, this._currentImageIndex + size);

        const activeKeys = new Set();
        for (let i = start; i <= end; i++) {
            const item = this._currentImageList[i];
            if (item) {
                activeKeys.add(`${item.source}:${item.id}`);
            }
        }

        for (const [key, url] of this._preloadCache.entries()) {
            if (!activeKeys.has(key)) {
                this._preloadCache.delete(key);
                blobUrlManager.release(url, true);
            }
        }
    }

    _navigate(direction) {
        const newIndex = this._currentImageIndex + direction;
        if (newIndex < 0 || newIndex >= this._currentImageList.length) return;

        this._currentImageIndex = newIndex;
        this._loadCurrentImage();
        this._resetToolbarTimer();
    }

    _updateNavButtons() {
        const toolbarPrevBtn = this._host._window?.querySelector('#immersiveToolbarPrev');
        const toolbarNextBtn = this._host._window?.querySelector('#immersiveToolbarNext');

        const isFirst = this._currentImageIndex <= 0;
        const isLast = this._currentImageIndex >= this._currentImageList.length - 1;

        if (toolbarPrevBtn) toolbarPrevBtn.disabled = isFirst;
        if (toolbarNextBtn) toolbarNextBtn.disabled = isLast;
    }

    _resetToolbarTimer(focus = document.activeElement) {
        if (
            this._isInfoPanelVisible ||
            (focus instanceof Element && focus.closest('.immersive-toolbar, .immersive-topbar'))
        ) {
            this._host._timers.clearTimeout('photos.toolbarHide');
            const viewer = this._host._window?.querySelector('#photosImmersiveViewer');
            viewer?.classList.remove('toolbar-hidden');
            return;
        }
        this._host._timers.setTimeout(
            'photos.toolbarHide',
            () => {
                const viewer = this._host._window?.querySelector('#photosImmersiveViewer');
                if (viewer?.classList.contains('is-visible') && !this._isInfoPanelVisible) {
                    viewer.classList.add('toolbar-hidden');
                }
            },
            3000
        );
    }

    _toggleInfoPanel() {
        const infoPanel = this._host._window?.querySelector('#immersiveInfoPanel');
        const infoBtn = this._host._window?.querySelector('#immersiveInfo');

        if (!infoPanel) return;

        this._isInfoPanelVisible = !this._isInfoPanelVisible;

        if (this._isInfoPanelVisible) {
            infoPanel.classList.add('is-visible');
            infoBtn?.classList.add('is-active');
        } else {
            infoPanel.classList.remove('is-visible');
            infoBtn?.classList.remove('is-active');
        }

        this._resetToolbarTimer();
    }

    _renderInfoPanel() {
        const infoPanel = this._host._window?.querySelector('#immersiveInfoPanel');
        if (!infoPanel || !this._currentDetailItem) return;

        const item = this._currentDetailItem;
        this._host._clearElement(infoPanel);

        const addRow = (labelText, valueNodeOrText) => {
            const row = document.createElement('div');
            row.className = 'immersive-info-row';
            const label = document.createElement('span');
            label.className = 'immersive-info-label';
            label.textContent = labelText;
            const value = document.createElement('span');
            value.className = 'immersive-info-value';
            if (valueNodeOrText instanceof Node) {
                value.appendChild(valueNodeOrText);
            } else {
                value.textContent = String(valueNodeOrText ?? '');
            }
            row.appendChild(label);
            row.appendChild(value);
            infoPanel.appendChild(row);
        };

        if (item.description) {
            addRow(t('photosDetailDescription'), item.description);
        }

        if (item.username) {
            const safeUserUrl = this._host._safeUrl(item.userUrl, {
                allowBlob: false,
                allowExtension: false
            });
            if (safeUserUrl) {
                const a = document.createElement('a');
                a.href = safeUserUrl;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = `@${item.username}`;
                addRow(t('photosDetailAuthor'), a);
            } else {
                addRow(t('photosDetailAuthor'), `@${item.username}`);
            }
        }

        if (item.width && item.height) {
            addRow(t('photosDetailDimensions'), `${item.width} × ${item.height}`);
        }

        if (item.provider) {
            const candidate = item.page || item.userUrl || '';
            const safeSourceUrl = this._host._safeUrl(candidate, {
                allowBlob: false,
                allowExtension: false
            });
            if (safeSourceUrl) {
                const a = document.createElement('a');
                a.href = safeSourceUrl;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = String(item.provider);
                addRow(t('photosDetailSource'), a);
            } else {
                addRow(t('photosDetailSource'), String(item.provider));
            }
        }

        if (typeof item.likes === 'number' && Number.isFinite(item.likes)) {
            addRow(t('photosDetailLikes'), item.likes.toLocaleString());
        }

        if (item.favoritedAt) {
            const date = new Date(item.favoritedAt);
            if (!Number.isNaN(date.getTime())) {
                addRow(t('photosDetailFavoritedOn'), date.toLocaleDateString());
            }
        }

        if (!infoPanel.firstChild) {
            addRow(t('photosDetailName'), item.name || 'Wallpaper');
        }
    }

    _updateFavoriteButton() {
        const favoriteBtn = this._host._window?.querySelector('#immersiveFavorite');
        if (!favoriteBtn || !this._currentDetailItem) return;

        const isLocal = this._currentDetailItem.source === 'local';

        favoriteBtn.classList.remove('is-favorited');
        favoriteBtn.classList.remove('is-local-present');

        if (isLocal) {
            const isLocalPresent = !this._host._pendingLocalDeletes.has(this._currentDetailItem.id);
            favoriteBtn.classList.toggle('is-local-present', isLocalPresent);
            favoriteBtn.innerHTML = isLocalPresent ? ICONS.cloudFill : ICONS.cloudOutline;
            favoriteBtn.title = isLocalPresent ? t('photosLocalRemove') : t('photosLocalRestore');
            return;
        }

        const isFavorited = this._currentDetailItem.isFavorited === true;
        favoriteBtn.classList.toggle('is-favorited', isFavorited);
        favoriteBtn.innerHTML = isFavorited ? ICONS.heartFill : ICONS.heart;
        favoriteBtn.title = isFavorited ? t('ariaUnfavorite') : t('ariaFavorite');
    }

    async _toggleFavorite() {
        if (!this._currentDetailItem) return;

        if (this._currentDetailItem.source === 'local') {
            await this._host._toggleLocalById(this._currentDetailItem.id);
            return;
        }

        await this._host._toggleFavoriteById(this._currentDetailItem.id);
    }

    async _downloadCurrent() {
        const item = this._currentDetailItem;
        if (!item) return;

        const { toast } = await import('../../shared/toast.js');
        const scope = `photos-download-${++nextScopeId}`;
        try {
            let url;
            if (item.source === 'local' || item.kind === 'local' || item.localFileId) {
                const { localFilesManager } = await import('../backgrounds/source-local.js');
                const file = await localFilesManager.getFile(item.localFileId || item.id, scope, {
                    releaseOld: false,
                    includeFull: true,
                    includeSmall: false
                });
                url = file?.urls?.full;
            } else {
                url =
                    item.remote?.downloadUrl ||
                    item.downloadUrl ||
                    item.favoriteData?.downloadUrl ||
                    item.urls?.raw ||
                    item.urls?.full ||
                    item.fullImage ||
                    item.thumbnail ||
                    item.urls?.small;
            }
            const safeUrl = this._host._safeUrl(url, { allowBlob: true, allowExtension: true });
            if (!safeUrl) {
                toast(t('downloadFailed'));
                return;
            }

            let blob = null;
            if (!blob && typeof caches !== 'undefined' && /^https?:\/\//i.test(safeUrl)) {
                try {
                    const cache = await caches.open(CACHE_CONFIG.name);
                    const match = await cache.match(safeUrl);
                    if (match && match.ok && match.type !== 'opaque') {
                        blob = await match.blob();
                    }
                } catch {}
            }
            if (!blob) {
                const fetched = await fetchBlobWithTimeout(safeUrl, {}, 30000);
                if (!fetched.ok || !fetched.blob) {
                    throw new Error(`HTTP ${fetched.status}`);
                }
                blob = fetched.blob;
            }
            const ext = IMAGE_EXTENSIONS.get(blob.type) || 'jpg';
            const objectUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = objectUrl;
            a.download = `${this._host._safeFilenamePart(`wallpaper-${item.id}`)}.${ext}`;
            setTimeout(() => {
                try {
                    URL.revokeObjectURL(objectUrl);
                } catch {}
            }, 1500);
            a.click();
            toast(t('downloadStarted'));
        } catch (e) {
            console.error('[ImmersiveViewer] Download failed:', e);
            toast(t('downloadFailed'));
        } finally {
            blobUrlManager.releaseScope(scope);
        }
    }

    async _applyCurrent() {
        if (!this._currentDetailItem) return;
        if (this._applyInProgress) return;

        const applyBtn = this._host._window?.querySelector('#immersiveApply');
        const prevHtml = applyBtn?.innerHTML;
        const prevTitle = applyBtn?.title;

        try {
            this._applyInProgress = true;
            if (applyBtn) {
                applyBtn.disabled = true;
                applyBtn.classList.add('is-loading');
                applyBtn.innerHTML = ICONS.spinner;
                applyBtn.title = t('photosApplying');
            }

            await this._host._applyWallpaper(
                this._currentDetailItem.id,
                this._currentDetailItem.source,
                this._currentDetailItem
            );
        } finally {
            this._applyInProgress = false;
            if (applyBtn) {
                applyBtn.disabled = false;
                applyBtn.classList.remove('is-loading');
                if (typeof prevHtml === 'string') applyBtn.innerHTML = prevHtml;
                if (typeof prevTitle === 'string') applyBtn.title = prevTitle;
            }
        }
    }
}
