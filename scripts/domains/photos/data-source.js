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

    async _getItemsForCategory(category) {
        switch (category) {
            case 'all':
                return this._getAllItems();
            case 'favorites':
                return this._getFavoriteItems();
            case 'local':
                return this._getLocalItems();
            default:
                if (this._isRemoteProviderCategory(category)) {
                    return this._getFavoriteItems(category);
                }
                return [];
        }
    },

    async _getAllItems() {
        const favorites = await this._getFavoriteItems();
        const local = await this._getLocalItems();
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

    async _getFavoriteItems(provider = null) {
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
                const { localFilesManager } = await import('../backgrounds/source-local.js');
                await localFilesManager.init();
                const files = await localFilesManager.getAllFiles('photos-window', true, {
                    includeFull: false,
                    includeSmall: true
                });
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

    async _getLocalItems() {
        try {
            const { localFilesManager } = await import('../backgrounds/source-local.js');
            await localFilesManager.init();
            const files = await localFilesManager.getAllFiles('photos-window', true, {
                includeFull: false,
                includeSmall: true
            });
            return files.map((file) => ({
                id: file.id,
                name: 'Local Image',
                thumbnail: file.urls.small,
                fullImage: file.urls.full || null,
                source: 'local',
                localData: file,
                isLocalPresent: true
            }));
        } catch (error) {
            console.warn('[PhotosWindow] Failed to load local files:', error);
            return [];
        }
    },

    async _handleLocalFilesUpload(files) {
        if (!files || files.length === 0) return;
        try {
            const { localFilesManager } = await import('../backgrounds/source-local.js');
            await localFilesManager.init();
            await localFilesManager.addFiles(files, { origin: 'photos-window' });
            await this._renderCategory(this._currentCategory || 'local');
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
            const localIds = await localFilesManager.getAllFileIds();
            const counts = {
                all: 0,
                favorites: allFavorites.length,
                local: localIds.length,
                ...createRemoteProviderCounts()
            };
            for (const fav of allFavorites) {
                const provider = fav?.provider;
                if (provider && Object.hasOwn(counts, provider)) {
                    counts[provider]++;
                }
            }
            const seen = new Set();
            let uniqueCount = 0;
            for (const item of allFavorites) {
                const id = item?.id;
                if (id && !seen.has(id)) {
                    seen.add(id);
                    uniqueCount++;
                }
            }
            for (const id of localIds) {
                if (!seen.has(id)) {
                    seen.add(id);
                    uniqueCount++;
                }
            }
            counts.all = uniqueCount;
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
                    try {
                        await assetsStore.clear();
                        toast(t('photosStorageCleared'));
                        await this._updateStorageStats();
                        this._thumbLoadedCache.clear();
                        this._invalidateCategoryCache(null);
                    } catch (error) {
                        console.error('[PhotosWindow] Failed to clear cache:', error);
                        toast(t('photosStorageClearFailed'));
                    }
                }
            }
        });
    }
};
