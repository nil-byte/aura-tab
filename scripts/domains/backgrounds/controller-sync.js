import { logWithDedup } from '../../shared/error-utils.js';
import { blobUrlManager, needsBackgroundChange } from './image-pipeline.js';
import { releasePreloadedUrlsWith, textureManager } from './controller-actions.js';
import { localFilesManager } from './source-local.js';
import { DEFAULT_SETTINGS } from './types.js';
import {
    BACKGROUND_REFRESH_REQUEST_KEY,
    getBackgroundRefreshRequestId
} from './refresh-request.js';
import { browserServices } from '../../platform/browser-services.js';
import { IS_SAFARI } from '../../platform/target.js';

const REFRESH_BACKGROUND_MESSAGE = 'refreshBackground';

export const RUNTIME_KEYS = {
    overlay: 'bgRuntimeOverlay',
    blur: 'bgRuntimeBlur',
    brightness: 'bgRuntimeBrightness'
};

/** Settings persistence, hydration, runtime messaging, and visibility/storage sync methods for BackgroundSystem. */
export const BACKGROUND_SYNC_METHODS = {
    async loadSettings() {
        try {
            const [syncResult, localResult] = await Promise.all([
                browserServices.storage
                    .readRawBackgroundSettings()
                    .then((raw) => ({ ok: true, raw }))
                    .catch((syncError) => ({ ok: false, error: syncError })),
                browserServices.storage.local
                    .get({
                        currentBackground: null,
                        lastBackgroundChange: null,
                        lastBackgroundColor: null
                    })
                    .catch((localError) => {
                        console.error('[Background] Failed to load local state:', localError);
                        return {};
                    })
            ]);

            let backgroundSettings = undefined;
            let hasBackgroundSettings = false;
            let syncReadFailed = false;

            if (syncResult.ok) {
                backgroundSettings = syncResult.raw.value;
                hasBackgroundSettings = syncResult.raw.exists;
            } else {
                syncReadFailed = true;
                console.error(
                    '[Background] Failed to read sync backgroundSettings:',
                    syncResult.error
                );
            }

            if (
                hasBackgroundSettings &&
                backgroundSettings &&
                typeof backgroundSettings === 'object' &&
                !Array.isArray(backgroundSettings)
            ) {
                this.settings = {
                    ...DEFAULT_SETTINGS,
                    ...backgroundSettings,
                    texture: {
                        ...DEFAULT_SETTINGS.texture,
                        ...(backgroundSettings.texture || {})
                    },
                    apiKeys: {
                        ...DEFAULT_SETTINGS.apiKeys,
                        ...(backgroundSettings.apiKeys || {})
                    }
                };
            } else {
                this.settings = { ...DEFAULT_SETTINGS };
                if (!hasBackgroundSettings && !syncReadFailed) {
                    await this.saveSettings();
                }
            }

            const localData = localResult || {};
            if (localData.lastBackgroundColor && typeof document !== 'undefined') {
                const firstPaint = globalThis.__AURA_FIRST_PAINT__;
                if (typeof firstPaint?.applyFallbackColor === 'function') {
                    firstPaint.applyFallbackColor(localData.lastBackgroundColor);
                } else {
                    document.documentElement.style.setProperty(
                        '--solid-background',
                        localData.lastBackgroundColor
                    );
                }
            }

            if (localData.currentBackground) {
                this.currentBackground = await this._hydrateStoredBackground(
                    localData.currentBackground
                );
            }

            this.lastChange = localData.lastBackgroundChange;
        } catch (error) {
            console.error('[Background] Failed to load settings:', error);
            this.settings = { ...DEFAULT_SETTINGS };
        }
    },

    _serializeBackgroundForStorage(background) {
        if (!background || typeof background !== 'object') return null;

        // Reusable crop data payload shared by both local-file and remote branches.
        const cropData = {};
        if (background.position) cropData.position = background.position;
        if (background.focalPoint) cropData.focalPoint = background.focalPoint;
        if (background.cropMeta) cropData.cropMeta = background.cropMeta;
        if (Number.isFinite(background.width)) cropData.width = background.width;
        if (Number.isFinite(background.height)) cropData.height = background.height;

        if (background.file && background.id) {
            return {
                format: background.format || 'image',
                id: background.id,
                file: background.file,
                color: background.color || null,
                ...cropData
            };
        }

        const serialized = { ...background };
        if (serialized.urls) {
            serialized.urls = {
                full: serialized.urls.full?.startsWith('blob:') ? null : serialized.urls.full,
                small: serialized.urls.small?.startsWith('blob:') ? null : serialized.urls.small
            };
        }
        return serialized;
    },

    async _hydrateStoredBackground(stored) {
        if (!stored || typeof stored !== 'object') return null;

        if (stored.id === 'default') {
            const defaultUrl = browserServices.runtime.getUrl(this.localDefaultPath);
            return {
                ...stored,
                format: stored.format || 'image',
                id: 'default',
                urls: {
                    full: defaultUrl,
                    small: defaultUrl
                }
            };
        }

        const scope = `hydrate-${stored.id || Date.now()}`;

        if (stored.file && stored.id) {
            try {
                const hydrated = await localFilesManager.getFile(stored.id, scope, {
                    includeFull: true,
                    includeSmall: true
                });

                if (!hydrated) {
                    blobUrlManager.releaseScope(scope);
                    return null;
                }

                return {
                    ...hydrated,
                    color: stored.color || null,
                    // Restore persisted crop data so _prepareBackgroundForDisplay() can skip re-analysis.
                    ...(stored.position && { position: stored.position }),
                    ...(stored.focalPoint && { focalPoint: stored.focalPoint }),
                    ...(stored.cropMeta && { cropMeta: stored.cropMeta }),
                    ...(Number.isFinite(stored.width) && { width: stored.width }),
                    ...(Number.isFinite(stored.height) && { height: stored.height })
                };
            } catch {
                blobUrlManager.releaseScope(scope);
                return null;
            }
        }

        return stored;
    },

    async saveSettings() {
        try {
            const settingsToSave = {
                type: this.settings.type,
                frequency: this.settings.frequency,
                fadein: this.settings.fadein,
                brightness: this.settings.brightness,
                blur: this.settings.blur,
                overlay: this.settings.overlay,
                color: this.settings.color,
                texture: { ...this.settings.texture },
                showRefreshButton: this.settings.showRefreshButton,
                showPhotoInfo: this.settings.showPhotoInfo,
                smartCropEnabled: this.settings.smartCropEnabled,
                apiKeys: { ...this.settings.apiKeys }
            };

            await browserServices.storage.sync.set({
                backgroundSettings: settingsToSave
            });
        } catch (error) {
            console.error('[Background] Failed to save settings:', error);
        }
    },

    async _saveBackgroundState(background) {
        // A locally committed background is newer than any storage event still hydrating.
        this._storageApplyGeneration += 1;
        this._discardPendingSyncedBackground();
        // Safari coalesces bursts of state writes; Chrome persists every save immediately.
        if (IS_SAFARI) {
            const now = Date.now();
            if (now - this._lastStorageWrite < this._storageWriteDebounce) {
                this._pendingBackgroundState = background;
                if (!this._backgroundStateSaveTimeout) {
                    const delay = Math.max(
                        0,
                        this._storageWriteDebounce - (now - this._lastStorageWrite)
                    );
                    this._backgroundStateSaveTimeout = setTimeout(() => {
                        this._backgroundStateSaveTimeout = null;
                        const pending = this._pendingBackgroundState;
                        this._pendingBackgroundState = null;
                        if (pending) {
                            void this._saveBackgroundState(pending);
                        }
                    }, delay);
                }
                return;
            }
            this._lastStorageWrite = now;
            this._pendingBackgroundState = null;
        }
        try {
            await browserServices.storage.local.set({
                currentBackground: this._serializeBackgroundForStorage(background),
                lastBackgroundChange: this.lastChange,
                lastBackgroundColor: background.color || null,
                _writeSource: this._instanceId
            });
        } catch (error) {
            console.error('[Background] Failed to save state:', error);
        }
    },

    initMessageListener() {
        if (this._runtimeMessageHandler) return;
        this._runtimeMessageHandler = (message) => {
            if (message?.type !== REFRESH_BACKGROUND_MESSAGE) return false;
            void this.refresh();
            return false;
        };
        // Chrome's service worker pushes refresh messages; Safari writes a refresh request into storage.
        browserServices.runtime.onMessage?.addListener?.(this._runtimeMessageHandler);
    },

    async _handlePendingRefreshRequest() {
        try {
            const data = await browserServices.storage.local.get({
                [BACKGROUND_REFRESH_REQUEST_KEY]: null
            });
            return await this._handleRefreshRequest(data?.[BACKGROUND_REFRESH_REQUEST_KEY]);
        } catch (error) {
            logWithDedup('warn', '[Background] Failed to read pending refresh request:', error, {
                skipIfRecoverable: true
            });
            return false;
        }
    },

    async _handleRefreshRequest(request) {
        const requestId = getBackgroundRefreshRequestId(request);
        if (!requestId) return false;
        if (requestId === this._lastHandledRefreshRequestId) return true;

        const effectiveFrequency = this._getEffectiveFrequency();
        if (this.settings.type === 'files' || effectiveFrequency === 'never') {
            this._lastHandledRefreshRequestId = requestId;
            this._pendingRefreshRequest = null;
            await this._clearRefreshRequest(requestId);
            return true;
        }

        if (document.hidden || document.visibilityState !== 'visible') {
            this._pendingRefreshRequest = request;
            return true;
        }

        this._pendingRefreshRequest = null;
        this._pendingStartupRefreshOnVisible = false;
        this._lastHandledRefreshRequestId = requestId;

        try {
            await this.refresh();
        } catch (error) {
            logWithDedup('error', '[Background] Failed to handle refresh request:', error, {
                skipIfRecoverable: true
            });
        } finally {
            await this._clearRefreshRequest(requestId);
        }

        return true;
    },

    async _clearRefreshRequest(requestId) {
        try {
            const data = await browserServices.storage.local.get({
                [BACKGROUND_REFRESH_REQUEST_KEY]: null
            });
            if (
                getBackgroundRefreshRequestId(data?.[BACKGROUND_REFRESH_REQUEST_KEY]) === requestId
            ) {
                await browserServices.storage.local.remove(BACKGROUND_REFRESH_REQUEST_KEY);
            }
        } catch (error) {
            logWithDedup('warn', '[Background] Failed to clear refresh request:', error, {
                skipIfRecoverable: true
            });
        }
    },

    initVisibilityListener() {
        if (this._visibilityHandler) return;
        this._visibilityHandler = () => {
            if (document.visibilityState !== 'visible' || !this.initialized) {
                return;
            }

            if (this._pendingRefreshRequest) {
                void this._handleRefreshRequest(this._pendingRefreshRequest);
                return;
            }

            if (this._pendingSyncedBackground) {
                const { background, generation } = this._pendingSyncedBackground;
                this._pendingSyncedBackground = null;
                void this._applySyncedBackground(background, generation).then(() => {
                    if (
                        this.initialized &&
                        document.visibilityState === 'visible' &&
                        this._pendingStartupRefreshOnVisible
                    ) {
                        this._scheduleStartupRefresh();
                    }
                });
                return;
            }

            if (this._pendingStartupRefreshOnVisible) {
                this._scheduleStartupRefresh();
                return;
            }

            if (this._shouldAutoRefreshOnVisibility()) {
                void this.loadBackground();
            }
        };
        document.addEventListener('visibilitychange', this._visibilityHandler);
    },

    _scheduleStartupRefresh() {
        this._pendingStartupRefreshOnVisible = false;
        const token = Symbol();
        this._startupRefreshToken = token;
        const refreshInBackground = () => {
            if (token !== this._startupRefreshToken) return;
            if (document.hidden || document.visibilityState !== 'visible') {
                this._pendingStartupRefreshOnVisible = true;
                return;
            }
            const fpState = document.documentElement?.dataset?.firstPaint;
            if (fpState === 'armed' || fpState === 'disarming') {
                setTimeout(refreshInBackground, 180);
                return;
            }
            if (this._getEffectiveFrequency() === 'tabs') {
                void this.refresh();
                return;
            }
            if (this._shouldAutoRefreshOnVisibility()) {
                void this.loadBackground();
            }
        };
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(
                () => {
                    refreshInBackground();
                },
                { timeout: 450 }
            );
        } else {
            setTimeout(refreshInBackground, 0);
        }
    },

    _shouldAutoRefreshOnVisibility() {
        if (this.settings.type === 'color') return false;
        const effectiveFrequency = this._getEffectiveFrequency();
        if (effectiveFrequency === 'tabs') return false;
        if (effectiveFrequency === 'never') return false;
        return needsBackgroundChange(this.settings.frequency, this.lastChange, this.settings.type);
    },

    initStorageListener() {
        if (this._storageChangeHandler) return;

        this._storageChangeHandler = (changes, areaName) => {
            if (this._startupStorageChanges) {
                if (
                    areaName === 'local' &&
                    changes.currentBackground?.newValue &&
                    changes._writeSource?.newValue !== this._instanceId
                ) {
                    this._loadGeneration += 1;
                }
                this._startupStorageChanges.push([changes, areaName]);
                return;
            }
            if (areaName === 'session') {
                const runtime = {};
                if (changes[RUNTIME_KEYS.overlay]) {
                    runtime.overlay = changes[RUNTIME_KEYS.overlay].newValue;
                }
                if (changes[RUNTIME_KEYS.blur]) {
                    runtime.blur = changes[RUNTIME_KEYS.blur].newValue;
                }
                if (changes[RUNTIME_KEYS.brightness]) {
                    runtime.brightness = changes[RUNTIME_KEYS.brightness].newValue;
                }
                if (Object.keys(runtime).length > 0) {
                    this.applyRuntimeValues(runtime);
                }
                return;
            }

            if (areaName === 'sync' && changes.backgroundSettings) {
                this._handleSettingsChange(changes.backgroundSettings.newValue);
                return;
            }

            if (areaName === 'local') {
                return this._handleLocalStorageChange(changes).catch((error) => {
                    logWithDedup(
                        'error',
                        '[Background] Failed to handle local storage change:',
                        error,
                        {
                            skipIfRecoverable: true
                        }
                    );
                });
            }
        };
        browserServices.storage.addChangeListener(this._storageChangeHandler);
    },

    _handleSettingsChange(newValue) {
        if (!newValue || typeof newValue !== 'object') return;

        const oldType = this.settings.type;
        const oldTexture = this.settings.texture;
        const oldColor = this.settings.color;
        const oldFilters = {
            blur: this.settings.blur,
            overlay: this.settings.overlay,
            brightness: this.settings.brightness,
            fadein: this.settings.fadein
        };

        this.settings = {
            ...DEFAULT_SETTINGS,
            ...newValue,
            texture: { ...DEFAULT_SETTINGS.texture, ...(newValue.texture || {}) },
            apiKeys: { ...DEFAULT_SETTINGS.apiKeys, ...(newValue.apiKeys || {}) }
        };
        const effectiveFrequency = this._getEffectiveFrequency(
            this.settings.type,
            this.settings.frequency
        );
        if (this.settings.type === 'color' || effectiveFrequency !== 'tabs') {
            this._pendingStartupRefreshOnVisible = false;
        }

        const filtersChanged =
            oldFilters.blur !== this.settings.blur ||
            oldFilters.overlay !== this.settings.overlay ||
            oldFilters.brightness !== this.settings.brightness ||
            oldFilters.fadein !== this.settings.fadein;

        if (filtersChanged) {
            this.applyFilters();
        }

        const textureChanged = JSON.stringify(oldTexture) !== JSON.stringify(this.settings.texture);
        if (textureChanged) {
            textureManager.apply(this.settings.texture);
        }

        const typeChanged = oldType !== this.settings.type;
        if (typeChanged) {
            this._loadGeneration += 1;
            this._preloadToken = null;
            releasePreloadedUrlsWith(blobUrlManager, this.nextBackground);
            this.nextBackground = null;
            this._storageApplyGeneration += 1;
            this._discardPendingSyncedBackground();
        }

        if (this.settings.type === 'color') {
            if (typeChanged || oldColor !== this.settings.color) {
                this.applyColorBackground(this.settings.color);
            }
            return;
        }

        if (typeChanged) {
            const isOnlineSource = this._isOnlineBackgroundType(this.settings.type);
            if (!isOnlineSource) {
                this.loadBackground(true);
            }
        }
    },

    _discardPendingSyncedBackground() {
        const pending = this._pendingSyncedBackground;
        this._pendingSyncedBackground = null;
        if (pending) releasePreloadedUrlsWith(blobUrlManager, pending.background);
    },

    async _applySyncedBackground(hydrated, applyGeneration) {
        await this._loadMutex.acquire();
        const loadGeneration = this._loadGeneration;
        const isCurrent = () =>
            applyGeneration === this._storageApplyGeneration &&
            loadGeneration === this._loadGeneration;
        try {
            if (!isCurrent()) {
                releasePreloadedUrlsWith(blobUrlManager, hydrated);
                return;
            }
            if (this.settings.type === 'color') {
                this.currentBackground = hydrated;
                return;
            }
            if (document.hidden) {
                this._pendingSyncedBackground = {
                    background: hydrated,
                    generation: applyGeneration
                };
                return;
            }

            const applyType = hydrated.file ? 'files' : this.settings.type;
            await this._applyBackgroundInternal(
                hydrated,
                this._getApplyOptions(applyType, { isCurrent })
            );
            if (isCurrent()) this.currentBackground = hydrated;
        } catch (error) {
            logWithDedup('warn', '[Background] Failed to apply synced background change:', error, {
                skipIfRecoverable: true
            });
        } finally {
            this._loadMutex.release();
        }
    },

    async _handleLocalStorageChange(changes) {
        const refreshRequestChange = changes[BACKGROUND_REFRESH_REQUEST_KEY];
        if (refreshRequestChange?.newValue) {
            await this._handleRefreshRequest(refreshRequestChange.newValue);
        } else if (
            refreshRequestChange &&
            getBackgroundRefreshRequestId(this._pendingRefreshRequest) ===
                getBackgroundRefreshRequestId(refreshRequestChange.oldValue)
        ) {
            this._pendingRefreshRequest = null;
        }

        if (changes._writeSource?.newValue === this._instanceId) {
            return;
        }

        if (changes.currentBackground) {
            const applyGeneration = ++this._storageApplyGeneration;
            this._discardPendingSyncedBackground();
            const hydrated = await this._hydrateStoredBackground(
                changes.currentBackground.newValue
            );
            if (!hydrated) return;
            if (applyGeneration !== this._storageApplyGeneration) {
                releasePreloadedUrlsWith(blobUrlManager, hydrated);
                return;
            }

            if (changes.lastBackgroundChange?.newValue) {
                this.lastChange = changes.lastBackgroundChange.newValue;
            }

            if (document.hidden && this.settings.type !== 'color') {
                this._pendingSyncedBackground = {
                    background: hydrated,
                    generation: applyGeneration
                };
                return;
            }

            await this._applySyncedBackground(hydrated, applyGeneration);
        }

        if (changes.lastBackgroundChange && !changes.currentBackground) {
            this.lastChange = changes.lastBackgroundChange.newValue;
        }
    }
};
