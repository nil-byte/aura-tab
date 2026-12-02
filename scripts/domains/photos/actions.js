import { t } from '../../platform/i18n.js';
import { toast } from '../../shared/toast.js';

export const PHOTOS_ACTION_METHODS = {
    async _applyWallpaper(wallpaperId, source, itemData = null) {
        try {
            if (!this._backgroundSystem) {
                const bgModule = await import('../backgrounds/controller.js');
                this._backgroundSystem = bgModule.backgroundSystem;
            }
            if (!this._backgroundSystem) {
                console.error('[PhotosWindow] Background system not available');
                return;
            }
            let backgroundImage = null;
            switch (source) {
                case 'favorite': {
                    let fav = itemData;
                    if (!fav) {
                        try {
                            const { libraryStore } =
                                await import('../backgrounds/library-store.js');
                            await libraryStore.init();
                            fav = libraryStore.get(wallpaperId);
                        } catch {
                            fav = null;
                        }
                    }
                    if (!fav) {
                        console.warn('[PhotosWindow] Favorite not found:', wallpaperId);
                        return;
                    }
                    if (fav.kind === 'local' || fav.provider === 'files' || fav.localFileId) {
                        const { localFilesManager } =
                            await import('../backgrounds/source-local.js');
                        await localFilesManager.init();
                        await localFilesManager.selectFile(fav.localFileId || fav.id);
                        const selected = await localFilesManager.getSelectedFile();
                        if (!selected) {
                            console.warn('[PhotosWindow] Local file not found:', wallpaperId);
                            return;
                        }
                        backgroundImage = selected;
                        break;
                    }
                    const remote = fav.remote || {};
                    const full =
                        remote.downloadUrl ||
                        remote.rawUrl ||
                        fav.urls?.raw ||
                        fav.urls?.full ||
                        fav.fullImage;
                    const thumbParams =
                        remote.thumbParams || fav.urls?.thumbParams || '?w=400&q=70';
                    backgroundImage = {
                        format: 'image',
                        id: fav.id,
                        urls: {
                            full: full,
                            small: full + thumbParams
                        },
                        downloadUrl: remote.downloadUrl || fav.downloadUrl,
                        username: fav.username,
                        page: fav.userUrl || fav.page,
                        color: fav.color
                    };
                    break;
                }
                case 'local': {
                    const { localFilesManager } = await import('../backgrounds/source-local.js');
                    await localFilesManager.init();
                    await localFilesManager.selectFile(wallpaperId);
                    const selected = await localFilesManager.getSelectedFile();
                    if (!selected) {
                        console.warn('[PhotosWindow] Local file not found:', wallpaperId);
                        return;
                    }
                    backgroundImage = selected;
                    break;
                }
                default:
                    console.warn('[PhotosWindow] Unknown source:', source);
                    break;
            }
            if (backgroundImage) {
                await this._backgroundSystem.applyBackground(backgroundImage);
                toast(t('photosApplied'));
            }
        } catch (error) {
            console.error('[PhotosWindow] Failed to apply wallpaper:', error);
            toast(t('photosApplyError'));
        }
    },

    async _toggleItemFromGrid(id, source) {
        if (source === 'local') {
            await this._toggleLocalById(id);
            return;
        }
        await this._toggleFavoriteById(id);
    },

    async _restorePendingFavorite(id, entry, libraryStore) {
        const itemToRestore = entry?.item || null;
        if (itemToRestore) {
            if (entry?.timerName) {
                this._timers.clearTimeout(entry.timerName);
            }
            this._hotReloadInFlight++;
            try {
                const ok = await libraryStore.upsert(itemToRestore);
                if (
                    ok &&
                    itemToRestore?.kind === 'remote' &&
                    itemToRestore?.downloadState === 'pending'
                ) {
                    await libraryStore.enqueueDownload(id);
                }
            } finally {
                this._finishHotReload();
            }
            this._pendingFavoriteRemoves.delete(id);
            toast(t('photosFavorited'));
            this._maybeInsertLibraryCard(itemToRestore);
        }
        this._updateGridCardFavoriteState(id, true);
        this._requestIdle(() => void this._updateAllCounts(), { timeout: 800 });
        await this._syncImmersiveAfterStateChange();
    },

    async _toggleFavoriteById(id) {
        const { libraryStore } = await import('../backgrounds/library-store.js');
        await libraryStore.init();
        const isFavorited = libraryStore.has(id);
        const pendingEntry = this._pendingFavoriteRemoves.get(id);
        if (!isFavorited && pendingEntry?.item) {
            await this._restorePendingFavorite(id, pendingEntry, libraryStore);
            return;
        }
        if (isFavorited) {
            const snapshot = libraryStore.get(id);
            const undoDurationMs = 2200;
            const timerName = `photos.favoriteCleanup.${id}`;
            if (snapshot) {
                this._pendingFavoriteRemoves.set(id, { item: snapshot, timerName });
            }
            this._hotReloadInFlight++;
            try {
                await libraryStore.remove(id);
            } finally {
                this._finishHotReload();
            }
            this._timers.setTimeout(
                timerName,
                async () => {
                    const entry = this._pendingFavoriteRemoves.get(id);
                    if (!entry || entry.timerName !== timerName) return;
                    try {
                        await libraryStore.init();
                        if (libraryStore.has(id)) {
                            this._pendingFavoriteRemoves.delete(id);
                            return;
                        }
                    } catch {}
                    try {
                        const { assetsStore } = await import('../backgrounds/assets-store.js');
                        await assetsStore.delete(id);
                    } catch {}
                    this._pendingFavoriteRemoves.delete(id);
                    if (this._isOpen) {
                        this._requestIdle(() => void this._updateStorageStats(), { timeout: 1200 });
                    }
                },
                undoDurationMs
            );
            toast(t('photosUnfavorited'), {
                duration: undoDurationMs,
                action: {
                    label: t('photosUndo'),
                    onClick: async () => {
                        await this._restorePendingFavorite(
                            id,
                            this._pendingFavoriteRemoves.get(id),
                            libraryStore
                        );
                    }
                }
            });
            this._updateGridCardFavoriteState(id, false);
            this._requestIdle(() => void this._updateAllCounts(), { timeout: 800 });
            await this._syncImmersiveAfterStateChange();
            return;
        }
        toast(t('photosFavoriteHint'));
    },

    async _restorePendingLocalFile(id, exported, localFilesManager) {
        this._hotReloadInFlight++;
        try {
            const ok = await localFilesManager.restoreExportedFile(exported);
            if (ok) {
                this._pendingLocalDeletes.delete(id);
                toast(t('photosLocalRestored'));
            }
        } finally {
            this._finishHotReload();
        }
        if (this._currentCategory === 'local' || this._currentCategory === 'all') {
            try {
                const file = await localFilesManager.getFile(id, 'photos-window', {
                    releaseOld: false,
                    includeFull: false,
                    includeSmall: true
                });
                if (file?.urls?.small && this._photosBody) {
                    const item = {
                        id: file.id,
                        name: 'Local Image',
                        thumbnail: file.urls.small,
                        fullImage: null,
                        source: 'local',
                        localData: file,
                        isLocalPresent: true
                    };
                    if (this._photosBody.querySelector('.photos-empty')) {
                        this._clearElement(this._photosBody);
                    }
                    this._photosBody.prepend(this._createWallpaperItemElement(item));
                    this._drainThumbQueue();
                }
            } catch {}
        }
        this._requestIdle(() => void this._updateAllCounts(), { timeout: 800 });
        await this._syncImmersiveAfterStateChange();
    },

    async _toggleLocalById(id) {
        const { localFilesManager } = await import('../backgrounds/source-local.js');
        await localFilesManager.init();
        const pending = this._pendingLocalDeletes.get(id);
        if (pending?.exported) {
            await this._restorePendingLocalFile(id, pending.exported, localFilesManager);
            return;
        }
        const exported = await localFilesManager.exportFileForUndo(id);
        if (!exported) {
            toast(t('bgDeleteFailed'));
            return;
        }
        const items = await this._getLocalItems();
        const current = items.find((it) => it.id === id && it.source === 'local');
        const urls = {
            full: current?.fullImage || current?.urls?.full || null,
            small: current?.thumbnail || current?.urls?.small || null
        };
        this._pendingLocalDeletes.set(id, { exported, urls });
        try {
            const { blobUrlManager } = await import('../backgrounds/image-pipeline.js');
            if (urls.full) blobUrlManager.release(urls.full, true);
            if (urls.small) blobUrlManager.release(urls.small, true);
        } catch {}
        this._hotReloadInFlight++;
        try {
            await localFilesManager.deleteFile(id, { silent: true, origin: 'photos-window' });
        } finally {
            this._finishHotReload();
        }
        this._removeGridCard(id, { source: 'local' });
        this._requestIdle(() => void this._updateAllCounts(), { timeout: 800 });
        await this._syncImmersiveAfterStateChange();
        toast(t('photosLocalRemoved'), {
            action: {
                label: t('photosUndo'),
                onClick: async () => {
                    const entry = this._pendingLocalDeletes.get(id);
                    if (!entry) return;
                    await this._restorePendingLocalFile(id, entry.exported, localFilesManager);
                }
            }
        });
    }
};
