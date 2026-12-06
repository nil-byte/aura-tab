import { t } from '../../platform/i18n.js';
import { toast } from '../../shared/toast.js';
import { assetsStore } from '../backgrounds/assets-store.js';
import { resolveDisplayTargetWidth } from '../backgrounds/controller-actions.js';

async function getLocalWallpaper(id) {
    const { localFilesManager } = await import('../backgrounds/source-local.js');
    const file = await localFilesManager.getFile(id, undefined, {
        releaseOld: false,
        includeFull: true,
        includeSmall: false
    });
    if (!file) throw new Error(`Local wallpaper not found: ${id}`);
    return file;
}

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
                        backgroundImage = await getLocalWallpaper(fav.localFileId || fav.id);
                        break;
                    }
                    const remote = fav.remote || {};
                    const rawFull =
                        remote.downloadUrl ||
                        remote.rawUrl ||
                        fav.urls?.raw ||
                        fav.urls?.full ||
                        fav.fullImage;
                    const provider = fav.provider || '';
                    const targetWidth = resolveDisplayTargetWidth();
                    let displayFull = rawFull;
                    if (this._isAppendableRemoteUrl(rawFull)) {
                        if (provider === 'unsplash' || rawFull.includes('unsplash.com')) {
                            displayFull = this._buildUrlWithParams(rawFull, {
                                w: targetWidth,
                                fit: 'max',
                                auto: 'format',
                                fm: 'webp',
                                q: '82'
                            });
                        } else if (provider === 'pexels' || rawFull.includes('pexels.com')) {
                            displayFull = this._buildUrlWithParams(rawFull, {
                                w: targetWidth,
                                fit: 'max',
                                auto: 'compress',
                                cs: 'tinysrgb',
                                fm: 'webp',
                                q: '82'
                            });
                        }
                    }
                    const smallUrl =
                        remote.smallUrl ||
                        fav.urls?.small ||
                        (this._isAppendableRemoteUrl(rawFull)
                            ? this._buildUrlWithParams(rawFull, {
                                  w: 1280,
                                  auto: 'format',
                                  fm: 'webp',
                                  q: 72
                              })
                            : rawFull);
                    backgroundImage = {
                        format: 'image',
                        id: fav.id,
                        urls: {
                            full: displayFull,
                            small: smallUrl
                        },
                        downloadUrl: remote.downloadUrl || fav.downloadUrl || rawFull,
                        username: fav.username,
                        page: fav.userUrl || fav.page,
                        color: fav.color
                    };
                    break;
                }
                case 'local': {
                    backgroundImage = await getLocalWallpaper(wallpaperId);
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

    _offerFavoriteUndo(id, entry, libraryStore, message = 'photosUnfavorited') {
        const duration = 2200;
        entry.dismiss?.();
        entry.dismiss = toast(t(message), {
            duration,
            action: {
                label: t('photosUndo'),
                onClick: () => void this._restorePendingFavorite(id, entry, libraryStore)
            }
        });
        this._timers.setTimeout(
            entry.timerName,
            async () => {
                if (this._pendingFavoriteRemoves.get(id) !== entry || entry.restoring) return;
                this._pendingFavoriteRemoves.delete(id);
                if (libraryStore.has(id)) return;
                await assetsStore.delete(id);
                if (this._isOpen) {
                    this._requestIdle(() => void this._updateStorageStats(), { timeout: 1200 });
                }
            },
            duration + 500
        );
    },

    async _restorePendingFavorite(id, entry, libraryStore) {
        if (
            !entry ||
            this.isDestroyed ||
            this._pendingFavoriteRemoves.get(id) !== entry ||
            entry.restoring
        )
            return;
        entry.restoring = true;
        entry.dismiss?.();
        this._timers.clearTimeout(entry.timerName);
        this._hotReloadInFlight++;
        try {
            const existing = libraryStore.get(id);
            const item = existing || entry.item;
            if (!existing && !(await libraryStore.upsert(item))) {
                throw new Error('Could not restore the favorite');
            }
            this._pendingFavoriteRemoves.delete(id);
            if (!existing && item.kind === 'remote' && item.downloadState === 'pending') {
                void libraryStore.enqueueDownload(id).catch((error) => {
                    console.warn('[PhotosWindow] Failed to queue restored favorite:', error);
                });
            }
            if (!this.isDestroyed) {
                toast(t('photosFavorited'));
                if (this._isOpen) {
                    this._maybeInsertLibraryCard(item);
                    this._updateGridCardFavoriteState(id, true);
                    this._scheduleCountRefresh();
                }
            }
        } catch (error) {
            console.error('[PhotosWindow] Favorite restore failed:', error);
            if (this._pendingFavoriteRemoves.get(id) === entry && !this.isDestroyed) {
                entry.restoring = false;
                this._offerFavoriteUndo(id, entry, libraryStore, 'webdavRestoreFailed');
            }
        } finally {
            this._finishHotReload();
        }
        await this._syncImmersiveAfterStateChange();
    },

    async _toggleFavoriteById(id) {
        if (this.isDestroyed || this._favoriteMutationsInFlight.has(id)) return;
        this._favoriteMutationsInFlight.add(id);
        try {
            const { libraryStore } = await import('../backgrounds/library-store.js');
            await libraryStore.init();
            if (this.isDestroyed) return;
            const pendingEntry = this._pendingFavoriteRemoves.get(id);
            if (pendingEntry?.restoring) return;
            const snapshot = libraryStore.get(id);
            if (!snapshot) {
                if (pendingEntry) {
                    await this._restorePendingFavorite(id, pendingEntry, libraryStore);
                } else {
                    toast(t('photosFavoriteHint'));
                }
                return;
            }
            this._hotReloadInFlight++;
            try {
                if (!(await libraryStore.remove(id))) {
                    if (this._isOpen) this._queueExternalRefresh();
                    return;
                }
                if (this.isDestroyed) return;
                const entry = { item: snapshot, timerName: `photos.favoriteCleanup.${id}` };
                this._pendingFavoriteRemoves.set(id, entry);
                this._offerFavoriteUndo(id, entry, libraryStore);
                if (this._isOpen) {
                    this._updateGridCardFavoriteState(id, false);
                    this._scheduleCountRefresh();
                }
            } finally {
                this._finishHotReload();
            }
            await this._syncImmersiveAfterStateChange();
        } catch (error) {
            console.error('[PhotosWindow] Favorite change failed:', error);
            if (!this.isDestroyed) toast(t('bgDeleteFailed'));
        } finally {
            this._favoriteMutationsInFlight.delete(id);
        }
    },

    _offerLocalUndo(id, entry, localFilesManager, message = 'photosLocalRemoved') {
        const duration = 5000;
        entry.dismiss = toast(t(message), {
            duration,
            action: {
                label: t('photosUndo'),
                onClick: () => void this._restorePendingLocalFile(id, entry, localFilesManager)
            }
        });
        this._timers.setTimeout(
            entry.timerName,
            () => {
                if (this._pendingLocalDeletes.get(id) === entry) {
                    this._pendingLocalDeletes.delete(id);
                }
            },
            duration + 500
        );
    },

    async _restorePendingLocalFile(id, entry, localFilesManager) {
        if (
            !entry ||
            this.isDestroyed ||
            this._pendingLocalDeletes.get(id) !== entry ||
            entry.restoring
        )
            return;
        entry.restoring = true;
        entry.dismiss?.();
        this._timers.clearTimeout(entry.timerName);
        this._hotReloadInFlight++;
        let restored = false;
        try {
            restored = await localFilesManager.restoreExportedFile(entry.exported);
        } catch (error) {
            console.error('[PhotosWindow] Local restore failed:', error);
        } finally {
            if (this._pendingLocalDeletes.get(id) === entry && !this.isDestroyed) {
                if (restored) {
                    this._pendingLocalDeletes.delete(id);
                    toast(t('photosLocalRestored'));
                    if (this._isOpen) this._queueExternalRefresh();
                } else {
                    entry.restoring = false;
                    this._offerLocalUndo(id, entry, localFilesManager, 'webdavRestoreFailed');
                }
            }
            this._finishHotReload();
        }
    },

    async _toggleLocalById(id) {
        if (this.isDestroyed || this._localDeletesInFlight.has(id)) return;
        this._localDeletesInFlight.add(id);
        try {
            const { localFilesManager } = await import('../backgrounds/source-local.js');
            await localFilesManager.init();
            const pending = this._pendingLocalDeletes.get(id);
            if (pending) {
                await this._restorePendingLocalFile(id, pending, localFilesManager);
                return;
            }
            const exported = await localFilesManager.exportFileForUndo(id);
            if (!exported) {
                toast(t('bgDeleteFailed'));
                return;
            }
            this._hotReloadInFlight++;
            let deleted;
            try {
                await localFilesManager.deleteFile(id, { silent: true, origin: 'photos-window' });
                deleted = !(await localFilesManager.getAllFileIds()).includes(id);
            } finally {
                this._finishHotReload();
            }
            if (!deleted) {
                toast(t('bgDeleteFailed'));
                return;
            }
            if (this.isDestroyed) return;
            const entry = {
                exported,
                timerName: `photos.localCleanup.${id}`,
                restoring: false,
                dismiss: null
            };
            this._pendingLocalDeletes.set(id, entry);
            this._offerLocalUndo(id, entry, localFilesManager);

            await this._refreshAfterLocalRemoval();
        } catch (error) {
            console.error('[PhotosWindow] Local delete failed:', error);
            if (!this.isDestroyed) toast(t('bgDeleteFailed'));
        } finally {
            this._localDeletesInFlight.delete(id);
        }
    }
};
