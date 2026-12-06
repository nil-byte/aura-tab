import { t } from '../../platform/i18n.js';
import { toast } from '../../shared/toast.js';
import { assetsStore } from '../backgrounds/assets-store.js';
import { libraryRemoteToWallpaperItem } from './mappers.js';
import {
    REMOTE_PROVIDER_CATEGORIES,
    REMOTE_PROVIDER_CATEGORY_SET,
    createRemoteProviderCounts
} from './template.js';

export const PHOTOS_DATA_METHODS = {
    _libraryRemoteToWallpaperItem(lib) {
        return libraryRemoteToWallpaperItem(lib, {
            isAppendableRemoteUrl: (url) => this._isAppendableRemoteUrl(url),
            buildUrlWithParams: (url, params) => this._buildUrlWithParams(url, params)
        });
    },

    _isRemoteProviderCategory(category) {
        return REMOTE_PROVIDER_CATEGORY_SET.has(category);
    },

    _sortLibraryFavoritesByRecent(libItems = []) {
        const toTimestamp = (item) => {
            const ts = Date.parse(String(item?.favoritedAt || ''));
            return Number.isFinite(ts) ? ts : Number.NEGATIVE_INFINITY;
        };
        return [...libItems].sort((a, b) => {
            const delta = toTimestamp(b) - toTimestamp(a);
            if (delta !== 0) return delta;
            return String(a?.id || '').localeCompare(String(b?.id || ''));
        });
    },

    async _getItemsForCategory(category, options = {}) {
        switch (category) {
            case 'all':
                return this._getAllItems(options);
            case 'favorites':
                return this._getFavoriteItems(null, options);
            case 'local':
                return this._getLocalItems(options);
            default:
                if (this._isRemoteProviderCategory(category)) {
                    return this._getFavoriteItems(category, options);
                }
                return [];
        }
    },

    async _getAllItems(options = {}) {
        const rawLocalFiles = await this._readLocalFiles(options?.localScope);
        const favorites = await this._getFavoriteItems(null, {
            ...options,
            prefetchedLocalFiles: rawLocalFiles
        });
        const local = rawLocalFiles.map((file) => ({
            id: file.id,
            name: 'Local Image',
            thumbnail: file.urls.small,
            fullImage: file.urls.full || null,
            source: 'local',
            localData: file,
            isLocalPresent: true
        }));
        const seen = new Set();
        const all = [];
        for (const item of [...favorites, ...local]) {
            if (!seen.has(item.id)) {
                seen.add(item.id);
                all.push(item);
            }
        }
        return all;
    },

    async _getFavoriteItems(provider = null, options = {}) {
        try {
            const { libraryStore } = await import('../backgrounds/library-store.js');
            await libraryStore.init();
            const libItems = this._sortLibraryFavoritesByRecent(
                libraryStore.getAll({ provider: provider || undefined })
            );
            const remotes = libItems.filter((it) => it.kind === 'remote');
            if (provider) {
                return remotes.map((it) => this._libraryRemoteToWallpaperItem(it));
            }
            const localFavoriteIds = libItems
                .filter((it) => it.kind === 'local')
                .map((it) => it.localFileId || it.id)
                .filter(Boolean);
            const localIdSet = new Set(localFavoriteIds);
            const localCardsById = new Map();
            if (localIdSet.size > 0) {
                let files = options?.prefetchedLocalFiles;
                if (!Array.isArray(files)) {
                    files = await this._readLocalFiles(options?.localScope);
                }
                for (const file of files) {
                    if (!localIdSet.has(file.id)) continue;
                    localCardsById.set(file.id, {
                        id: file.id,
                        name: 'Local Image',
                        thumbnail: file.urls.small,
                        fullImage: file.urls.full || null,
                        source: 'favorite',
                        provider: 'files',
                        kind: 'local',
                        localFileId: file.id,
                        isFavorited: true
                    });
                }
            }
            const orderedCards = [];
            for (const libItem of libItems) {
                if (libItem.kind === 'remote') {
                    orderedCards.push(this._libraryRemoteToWallpaperItem(libItem));
                    continue;
                }
                if (libItem.kind === 'local') {
                    const localId = libItem.localFileId || libItem.id;
                    const localCard = localCardsById.get(localId);
                    if (localCard) orderedCards.push(localCard);
                }
            }
            return orderedCards;
        } catch (error) {
            console.warn('[PhotosWindow] Failed to load favorites:', error);
            return [];
        }
    },

    async _readLocalFiles(scope = 'photos-window') {
        try {
            const { localFilesManager } = await import('../backgrounds/source-local.js');
            await localFilesManager.init();
            return await localFilesManager.getAllFiles(scope, false, {
                includeFull: false,
                includeSmall: true
            });
        } catch (error) {
            console.warn('[PhotosWindow] Failed to load local files:', error);
            return [];
        }
    },

    async _getLocalItems(options = {}) {
        const files = await this._readLocalFiles(options?.localScope);
        return files.map((file) => ({
            id: file.id,
            name: 'Local Image',
            thumbnail: file.urls.small,
            fullImage: file.urls.full || null,
            source: 'local',
            localData: file,
            isLocalPresent: true
        }));
    },

    async _handleLocalFilesUpload(files) {
        if (!files || files.length === 0) return;
        try {
            const { localFilesManager } = await import('../backgrounds/source-local.js');
            await localFilesManager.init();
            await localFilesManager.addFiles(files, { origin: 'photos-window' });
            if (!this._isOpen) return;
            if (['all', 'local'].includes(this._currentCategory)) {
                await this._refreshAfterStateChange({ context: 'external' });
            } else {
                this._scheduleCountRefresh();
            }
        } catch (error) {
            console.error('[PhotosWindow] Failed to upload local files:', error);
            toast(t('bgUploadFailed') + ': ' + (error.message || t('unknownError')));
        }
    },

    async _updateAllCounts() {
        try {
            const { libraryStore } = await import('../backgrounds/library-store.js');
            const { localFilesManager } = await import('../backgrounds/source-local.js');
            await Promise.all([libraryStore.init(), localFilesManager.init()]);
            const allFavorites = libraryStore.getAll();
            const localIds = new Set(await localFilesManager.getAllFileIds());
            const allIds = new Set(localIds);
            const counts = {
                all: 0,
                favorites: 0,
                local: localIds.size,
                ...createRemoteProviderCounts()
            };
            for (const fav of allFavorites) {
                if (fav.kind === 'local') {
                    if (!localIds.has(fav.localFileId || fav.id)) continue;
                } else if (fav.kind === 'remote') {
                    allIds.add(fav.id);
                    if (this._isRemoteProviderCategory(fav.provider)) counts[fav.provider]++;
                } else {
                    continue;
                }
                counts.favorites++;
            }
            counts.all = allIds.size;
            this._updateCountDisplay('count-all', counts.all);
            this._updateCountDisplay('count-favorites', counts.favorites);
            this._updateCountDisplay('count-local', counts.local);
            for (const provider of REMOTE_PROVIDER_CATEGORIES) {
                this._updateCountDisplay(`count-${provider}`, counts[provider]);
            }
        } catch (error) {
            console.warn('[PhotosWindow] Failed to update counts:', error);
        }
    },

    async _updateStorageStats() {
        if (assetsStore.isDegraded()) {
            const statsEl = this._window?.querySelector('#photosStorageStats');
            if (statsEl) statsEl.style.display = 'none';
            return;
        }
        try {
            const stats = await assetsStore.getStats();
            const totalSize = stats.thumbnailSize + stats.fullSize;
            const usedEl = this._window?.querySelector('#photosStorageUsed');
            if (usedEl) {
                usedEl.textContent = this._formatBytes(totalSize);
            }
            const statsEl = this._window?.querySelector('#photosStorageStats');
            if (statsEl) statsEl.style.display = '';
        } catch (error) {
            console.warn('[PhotosWindow] Failed to update storage stats:', error);
        }
    },

    _formatBytes(bytes) {
        if (bytes === 0) return '0 MB';
        const mb = bytes / (1024 * 1024);
        const gb = mb / 1024;
        if (gb >= 1) {
            return `${gb.toFixed(1)} GB`;
        }
        if (mb < 1) {
            return `${(bytes / 1024).toFixed(1)} KB`;
        }
        return `${mb.toFixed(1)} MB`;
    },

    async _clearAssetsCache() {
        const confirmText = t('photosStorageClearConfirm');
        toast(confirmText, {
            duration: 5000,
            action: {
                label: t('photosStorageClearAction'),
                onClick: async () => {
                    if (this.isDestroyed || this._clearingAssetsCache) return;
                    this._clearingAssetsCache = true;
                    this._assetCacheEpoch++;
                    try {
                        if ((await assetsStore.clear()) === false) {
                            throw new Error('Could not clear the image cache');
                        }
                        toast(t('photosStorageCleared'));
                        await this._updateStorageStats();
                        this._thumbLoadedCache.clear();
                        this._thumbUpgradeAttempted.clear();
                        this._invalidateCategoryCache(null);
                    } catch (error) {
                        console.error('[PhotosWindow] Failed to clear cache:', error);
                        toast(t('photosStorageClearFailed'));
                    } finally {
                        this._assetCacheEpoch++;
                        this._clearingAssetsCache = false;
                    }
                }
            }
        });
    }
};
