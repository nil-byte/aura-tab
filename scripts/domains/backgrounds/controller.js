import { t } from '../../platform/i18n.js';
import { runWithTimeout } from '../../shared/net.js';
import { getErrorMessage, isRecoverableError, logWithDedup } from '../../shared/error-utils.js';
import {
    applyBackgroundMethodsTo,
    runBackgroundTransition,
    analyzeCropForBackground,
    clearCropAnalysisCache,
    getCropFallbackPosition,
    blobUrlManager,
    needsBackgroundChange,
    showNotification
} from './image-pipeline.js';
import {
    getApplyOptions as getBackgroundApplyOptions,
    isOnlineBackgroundType,
    releasePreloadedUrlsWith,
    shouldPreloadNextBackground,
    BackgroundMetadataCache,
    Mutex,
    textureManager
} from './controller-actions.js';
import {
    popPrewarmedBackground,
    requestSwPrewarmRefill,
    resolveDisplayTargetWidth
} from './prewarm-pool.js';
import { localFilesManager } from './source-local.js';
import { getProvider } from './source-remote.js';
import { DEFAULT_SETTINGS } from './types.js';
import { computeCoverPosition } from './smart-crop.js';
import { syncFirstPaintFilters } from './first-paint-snapshot.js';
import { resolveEffectiveFrequency } from './refresh-policy.js';
import { BACKGROUND_SYNC_METHODS, RUNTIME_KEYS } from './controller-sync.js';
import { browserServices } from '../../platform/browser-services.js';

class BackgroundSystem {
    constructor() {
        this.settings = { ...DEFAULT_SETTINGS };
        this.currentBackground = null;
        this.nextBackground = null;
        this._localFilesManager = localFilesManager;

        this.wrapper = null;
        this.mediaContainer = null;
        this.colorContainer = null;
        this.textureContainer = null;

        this.initialized = false;
        this._instanceId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        this._loadMutex = new Mutex();
        this._loadGeneration = 0;
        this._storageApplyGeneration = 0;

        this._metadataCache = new BackgroundMetadataCache();

        this._readyResolve = null;
        this._readyPromise = new Promise((resolve) => {
            this._readyResolve = resolve;
        });

        this.localDefaultPath = 'assets/backgrounds/Background1.jpg';

        this._visibilityHandler = null;
        this._startupPhaseResetTimer = null;
        this._pendingStartupRefreshOnVisible = false;
        this._runtimeMessageHandler = null;
        this._storageChangeHandler = null;
        this._lastStorageWrite = 0;
        this._storageWriteDebounce = 100;
        this._pendingBackgroundState = null;
        this._backgroundStateSaveTimeout = null;
        this._initPromise = null;
        this._pendingRefreshRequest = null;
        this._lastHandledRefreshRequestId = null;
        this._pendingSyncedBackground = null;
        this._startupPreloadTimer = null;
        this._viewportResizeHandler = null;
        this._viewportResizeFrame = null;
        this._mountedWallpaper = null;
    }

    async init() {
        if (this.initialized) return;
        if (this._initPromise) return this._initPromise;

        this._initPromise = this._initOnce();
        try {
            await this._initPromise;
        } finally {
            this._initPromise = null;
        }
    }

    async _initOnce() {
        if (this.initialized) return;
        if (document.readyState === 'loading') {
            await new Promise((resolve) => {
                document.addEventListener('DOMContentLoaded', resolve, { once: true });
            });
        }

        this.createDOMStructure();
        this._initViewportResizeListener();

        // Listen before the initial reads. Replay changes after the warm layer is mounted.
        const startupGeneration = this._loadGeneration;
        this._startupStorageChanges = [];
        this.initStorageListener();
        await this.loadSettings();
        // Kick off local-files metadata init early so it can overlap with startup work.
        const localFilesInitPromise = localFilesManager.init();
        if (this.settings.type === 'files') {
            await localFilesInitPromise;
        }

        textureManager.init(this.textureContainer);
        this.applyFilters();

        const sessionSyncPromise = Promise.resolve()
            .then(() =>
                browserServices.storage.session?.set({
                    [RUNTIME_KEYS.overlay]: this.settings.overlay,
                    [RUNTIME_KEYS.blur]: this.settings.blur,
                    [RUNTIME_KEYS.brightness]: this.settings.brightness
                })
            )
            .catch((e) => {
                console.warn('[Background] Session storage unavailable:', e.message);
            });

        textureManager.apply(this.settings.texture);
        const startupNeedRefresh = needsBackgroundChange(
            this.settings.frequency,
            this.lastChange,
            this.settings.type
        );
        const hasStoredStartupBackground =
            this.settings.type !== 'color' && Boolean(this.currentBackground);
        let shouldRefreshAfterInit = false;

        if (hasStoredStartupBackground) {
            try {
                const startupEffectiveFreq = this._getEffectiveFrequency(
                    this.settings.type,
                    this.settings.frequency
                );
                let usedPrewarmedOnStartup = false;
                if (
                    startupGeneration === this._loadGeneration &&
                    startupNeedRefresh &&
                    startupEffectiveFreq === 'tabs' &&
                    isOnlineBackgroundType(this.settings.type)
                ) {
                    const prewarmed = await popPrewarmedBackground(this.settings.type).catch(
                        () => null
                    );
                    if (prewarmed && startupGeneration === this._loadGeneration) {
                        usedPrewarmedOnStartup = Boolean(
                            await runBackgroundTransition(this, {
                                background: prewarmed,
                                type: this.settings.type,
                                basePrepareTimeoutMs: 140,
                                updateTimestamp: true,
                                save: true,
                                preload: false,
                                phase: 'startup'
                            })
                        );
                        if (usedPrewarmedOnStartup) {
                            void requestSwPrewarmRefill({
                                source: this.settings.type,
                                targetWidth: resolveDisplayTargetWidth()
                            });
                        }
                    }
                }
                if (!usedPrewarmedOnStartup && startupGeneration === this._loadGeneration) {
                    const startupType = this.currentBackground?.file ? 'files' : this.settings.type;
                    await runBackgroundTransition(this, {
                        background: this.currentBackground,
                        type: startupType,
                        basePrepareTimeoutMs: 80,
                        updateTimestamp: false,
                        save: false,
                        preload: false,
                        phase: 'startup'
                    });
                    shouldRefreshAfterInit = startupNeedRefresh;
                } else if (!usedPrewarmedOnStartup) {
                    // A newer selection arrived before we could use the stored
                    // wallpaper. Replay it below without publishing the old one.
                    releasePreloadedUrlsWith(blobUrlManager, this.currentBackground);
                    this.currentBackground = null;
                }
            } catch (error) {
                logWithDedup(
                    'warn',
                    '[Background] Startup warm background apply failed, falling back to normal load:',
                    error,
                    {
                        dedupeKey: 'background.startup.warm-failure',
                        skipIfRecoverable: true
                    }
                );
                await this.loadBackground({
                    phase: 'startup',
                    suppressRecoverableErrors: true
                });
            }
        } else if (this.settings.type === 'color' || startupGeneration === this._loadGeneration) {
            await this.loadBackground({
                phase: 'startup',
                suppressRecoverableErrors: true
            });
        }

        await Promise.all([localFilesInitPromise, sessionSyncPromise]);

        this.initMessageListener();
        this.initVisibilityListener();
        const startupChanges = this._startupStorageChanges;
        this._startupStorageChanges = null;
        await Promise.all(
            startupChanges.map(([changes, area]) => this._storageChangeHandler(changes, area))
        );
        if (
            !this.currentBackground &&
            this.settings.type !== 'color' &&
            startupGeneration !== this._loadGeneration &&
            startupChanges.some(
                ([changes, area]) => area === 'local' && changes.currentBackground?.newValue
            )
        ) {
            // The newer stored selection could no longer be hydrated.
            await this.loadBackground({ phase: 'startup', suppressRecoverableErrors: true });
        }

        this.initialized = true;
        if (this._readyResolve) {
            this._readyResolve();
        }

        const handledPendingRefreshRequest = await this._handlePendingRefreshRequest();

        if (shouldRefreshAfterInit && !handledPendingRefreshRequest) {
            if (document.hidden) {
                this._pendingStartupRefreshOnVisible = true;
            } else {
                this._scheduleStartupRefresh();
            }
        } else if (!handledPendingRefreshRequest && this.settings.type !== 'color') {
            if (shouldPreloadNextBackground(this.settings, this.settings.type)) {
                this._scheduleStartupPreload();
            }
            if (isOnlineBackgroundType(this.settings.type) && this.settings.type !== 'bing') {
                void requestSwPrewarmRefill({
                    source: this.settings.type,
                    targetWidth: resolveDisplayTargetWidth()
                });
            }
        }
    }

    _scheduleStartupPreload() {
        if (this._startupPreloadTimer) return;
        const run = () => {
            this._startupPreloadTimer = null;
            if (!this.initialized || this.nextBackground || this.settings.type === 'color') return;
            if (!shouldPreloadNextBackground(this.settings, this.settings.type)) return;
            void this.preloadNextBackground();
        };
        if (typeof requestIdleCallback === 'function') {
            const handle = requestIdleCallback(() => run(), { timeout: 1200 });
            this._startupPreloadTimer = { kind: 'idle', handle };
        } else {
            const handle = setTimeout(run, 150);
            this._startupPreloadTimer = { kind: 'timeout', handle };
        }
    }

    whenReady(timeout = 10000) {
        if (this.initialized) return Promise.resolve();

        let timer = null;
        return Promise.race([
            this._readyPromise,
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('Background system initialization timeout'));
                }, timeout);
            })
        ]).finally(() => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        });
    }

    createDOMStructure() {
        const existingWrapper = document.getElementById('background-wrapper');
        if (existingWrapper) {
            this.wrapper = existingWrapper;

            const ensureLayer = (id) => {
                let layer = this.wrapper.querySelector(`#${id}`);
                if (!layer) {
                    layer = document.createElement('div');
                    layer.id = id;
                    this.wrapper.appendChild(layer);
                }
                return layer;
            };

            this.mediaContainer = ensureLayer('background-media');
            this.colorContainer = ensureLayer('background-color');
            this.textureContainer = ensureLayer('background-texture');
            return;
        }

        this.wrapper = document.createElement('div');
        this.wrapper.id = 'background-wrapper';
        // No 'hidden' class — color layer is visible immediately via CSS defaults.
        this.wrapper.dataset.type = 'files';
        this.wrapper.dataset.texture = 'none';
        this.wrapper.dataset.phase = 'normal';

        this.wrapper.innerHTML = `
            <div id="background-media"></div>
            <div id="background-color"></div>
            <div id="background-texture"></div>
        `;

        document.body.insertBefore(this.wrapper, document.body.firstChild);

        this.mediaContainer = document.getElementById('background-media');
        this.colorContainer = document.getElementById('background-color');
        this.textureContainer = document.getElementById('background-texture');
    }

    _initViewportResizeListener() {
        if (this._viewportResizeHandler) return;
        this._viewportResizeHandler = () => {
            if (this._viewportResizeFrame !== null) return;
            this._viewportResizeFrame = requestAnimationFrame(() => {
                this._viewportResizeFrame = null;
                this._refreshMountedWallpaperGeometry?.();
            });
        };
        window.addEventListener('resize', this._viewportResizeHandler);
    }

    applyFilters() {
        const root = document.documentElement;
        root.style.setProperty('--bg-blur', `${this.settings.blur}px`);
        root.style.setProperty('--bg-brightness', (this.settings.brightness / 100).toString());
        root.style.setProperty('--bg-overlay', (this.settings.overlay / 100).toString());
        root.style.setProperty('--bg-fade-in', `${this.settings.fadein}ms`);
        this._syncFilterAttributes({
            blur: this.settings.blur,
            brightness: this.settings.brightness / 100,
            overlay: this.settings.overlay / 100
        });
    }

    applyRuntimeValues(values) {
        const root = document.documentElement;
        const nextFilters = {};
        if (typeof values.blur === 'number' && Number.isFinite(values.blur)) {
            root.style.setProperty('--bg-blur', `${values.blur}px`);
            nextFilters.blur = values.blur;
        }
        if (typeof values.brightness === 'number' && Number.isFinite(values.brightness)) {
            const ratio = values.brightness / 100;
            root.style.setProperty('--bg-brightness', ratio.toString());
            nextFilters.brightness = ratio;
        }
        if (typeof values.overlay === 'number' && Number.isFinite(values.overlay)) {
            const ratio = values.overlay / 100;
            root.style.setProperty('--bg-overlay', ratio.toString());
            nextFilters.overlay = ratio;
        }
        this._syncFilterAttributes(nextFilters);
    }

    _syncFilterAttributes({ blur, brightness, overlay } = {}) {
        const rootStyle = document.documentElement?.style;
        const effectiveBlur =
            typeof blur === 'number' && Number.isFinite(blur)
                ? blur
                : Number.parseFloat(rootStyle?.getPropertyValue('--bg-blur') || '0') || 0;
        const effectiveBrightness =
            typeof brightness === 'number' && Number.isFinite(brightness)
                ? brightness
                : Number.parseFloat(rootStyle?.getPropertyValue('--bg-brightness') || '1') || 1;
        const effectiveOverlay =
            typeof overlay === 'number' && Number.isFinite(overlay)
                ? overlay
                : Number.parseFloat(rootStyle?.getPropertyValue('--bg-overlay') || '0') || 0;

        if (this.wrapper) {
            const isFiltered = effectiveBlur > 0 || Math.abs(effectiveBrightness - 1) > 0.001;
            this.wrapper.dataset.filtered = isFiltered ? 'true' : 'false';
        }

        this._applyRootZoneTones?.(this._lastZoneColors, effectiveOverlay);

        syncFirstPaintFilters({
            blur: effectiveBlur,
            brightness: effectiveBrightness,
            overlay: effectiveOverlay
        });
        window.dispatchEvent(
            new CustomEvent('background:filters-changed', {
                detail: { overlay: effectiveOverlay }
            })
        );
    }

    _normalizeLoadBackgroundOptions(forceOrOptions = false) {
        if (typeof forceOrOptions === 'boolean') {
            return {
                force: forceOrOptions,
                phase: 'normal',
                suppressRecoverableErrors: false
            };
        }
        if (forceOrOptions && typeof forceOrOptions === 'object') {
            return {
                force: Boolean(forceOrOptions.force),
                phase: forceOrOptions.phase === 'startup' ? 'startup' : 'normal',
                suppressRecoverableErrors: Boolean(forceOrOptions.suppressRecoverableErrors)
            };
        }
        return {
            force: false,
            phase: 'normal',
            suppressRecoverableErrors: false
        };
    }

    async loadBackground(forceOrOptions = false) {
        const loadGeneration = ++this._loadGeneration;

        const { force, phase, suppressRecoverableErrors } =
            this._normalizeLoadBackgroundOptions(forceOrOptions);

        await this._loadMutex.acquire();

        try {
            if (loadGeneration !== this._loadGeneration) return;

            const requestedType = this.settings.type;
            if (requestedType === 'color') {
                this.applyColorBackground(this.settings.color);
                return;
            }
            const needNew =
                force ||
                needsBackgroundChange(this.settings.frequency, this.lastChange, requestedType);

            if (needNew) {
                this._ensurePlaceholderBackground();
            }

            if (!needNew && this.currentBackground) {
                await runBackgroundTransition(this, {
                    background: this.currentBackground,
                    type: requestedType,
                    basePrepareTimeoutMs: 140,
                    updateTimestamp: false,
                    save: false,
                    preload: false,
                    ...(phase === 'startup' ? { phase } : {})
                });
                return;
            }

            let background = null;

            switch (requestedType) {
                case 'files':
                    background = await this.getLocalFileBackground();
                    break;
                case 'unsplash':
                case 'pixabay':
                case 'pexels':
                case 'bing':
                    background = await this.getProviderBackground(requestedType, {
                        suppressRecoverableErrors
                    });
                    break;
                default:
                    background = await this.getLocalFileBackground();
            }

            if (loadGeneration !== this._loadGeneration || requestedType !== this.settings.type) {
                releasePreloadedUrlsWith(blobUrlManager, background);
                return;
            }
            if (background) {
                const isProviderFallback =
                    isOnlineBackgroundType(requestedType) &&
                    (background.file || background.id === 'default');
                await runBackgroundTransition(this, {
                    background,
                    type: requestedType,
                    basePrepareTimeoutMs: 140,
                    updateTimestamp: !isProviderFallback,
                    save: true,
                    preload: true,
                    ...(phase === 'startup' ? { phase } : {})
                });
            }
        } catch (error) {
            if (loadGeneration !== this._loadGeneration) return;
            logWithDedup('error', '[Background] Failed to load:', error, {
                skipIfRecoverable: suppressRecoverableErrors
            });

            if (!(suppressRecoverableErrors && isRecoverableError(error))) {
                showNotification(getErrorMessage(error, t('bgLoadFailed')), 'error');
            }
            try {
                await this.applyDefaultBackground();
            } catch (fallbackError) {
                logWithDedup(
                    'error',
                    '[Background] Default background fallback failed:',
                    fallbackError,
                    {
                        skipIfRecoverable: suppressRecoverableErrors
                    }
                );
                this.applyColorBackground(this.settings.color || DEFAULT_SETTINGS.color);
            }
        } finally {
            this._loadMutex.release();
        }
    }

    async getLocalFileBackground() {
        await localFilesManager.init();
        const localFile =
            (await localFilesManager.getSelectedFile()) ||
            (await localFilesManager.getRandomFile());

        if (localFile) {
            return localFile;
        }

        return {
            format: 'image',
            id: 'default',
            urls: {
                full: browserServices.runtime.getUrl(this.localDefaultPath),
                small: browserServices.runtime.getUrl(this.localDefaultPath)
            }
        };
    }

    async getProviderBackground(type, { suppressRecoverableErrors = false } = {}) {
        const provider = getProvider(type);
        if (!provider) {
            throw new Error(t('bgUnknownProvider'));
        }

        const apiKey = this.settings.apiKeys[type] || '';
        const requiresApiKey = provider.requiresApiKey !== false;

        if (requiresApiKey && !apiKey) {
            showNotification(t('bgApiKeyRequiredWithSource', { source: provider.name }), 'error');
            return this.getLocalFileBackground();
        }

        const targetWidth = resolveDisplayTargetWidth();
        try {
            const prewarmed = await popPrewarmedBackground(type).catch(() => null);
            if (prewarmed) {
                return prewarmed;
            }

            const cachedMeta = this._metadataCache.pop(type);
            if (cachedMeta) {
                return cachedMeta;
            }

            return await provider.fetchRandom(apiKey, '', { targetWidth });
        } catch (error) {
            logWithDedup('error', `[Background] ${type} fetch error:`, error, {
                skipIfRecoverable: true
            });
            if (!(suppressRecoverableErrors && isRecoverableError(error))) {
                showNotification(getErrorMessage(error, t('bgLoadFailed')), 'error');
            }
            return this.getLocalFileBackground();
        } finally {
            if (type !== 'bing' && this._getEffectiveFrequency(type) !== 'never') {
                void requestSwPrewarmRefill({ source: type, targetWidth });
            }
        }
    }

    _getViewportAspect() {
        const width = Math.max(window.innerWidth || 1, 1);
        const height = Math.max(window.innerHeight || 1, 1);
        return width / height;
    }

    _isOnlineBackgroundType(type = this.settings.type) {
        return isOnlineBackgroundType(type);
    }

    _getApplyOptions(type = this.settings.type, overrides = {}) {
        return { ...getBackgroundApplyOptions(this.settings, type), ...overrides };
    }

    _getEffectiveFrequency(type = this.settings.type, frequency = this.settings.frequency) {
        return resolveEffectiveFrequency(type, frequency);
    }

    async _prepareBackgroundForDisplay(background, { timeoutMs = 140 } = {}) {
        if (!background || typeof background !== 'object') return background;
        if (this.settings.type === 'color') return background;
        if (this.settings.smartCropEnabled === false) return background;

        if (background.file?.position) return background;

        const analysisUrl = background.urls?.small || background.urls?.full;
        if (!analysisUrl) return background;

        const viewportAspect = this._getViewportAspect();
        const viewportAspectKey = viewportAspect.toFixed(3);
        const hasPosition = Boolean(background.position?.x && background.position?.y);
        const cropMeta = background.cropMeta;
        const canReusePosition =
            hasPosition &&
            cropMeta?.analysisUrl === analysisUrl &&
            cropMeta?.viewportAspect === viewportAspectKey;

        if (canReusePosition) return background;

        // Zero-decode fast path when focalPoint and source dimensions are already known.
        if (
            background.focalPoint &&
            Number.isFinite(background.width) &&
            Number.isFinite(background.height) &&
            (!cropMeta?.analysisUrl || cropMeta.analysisUrl === analysisUrl)
        ) {
            background.position = computeCoverPosition(
                background.focalPoint,
                background.width,
                background.height,
                viewportAspect
            );
            background.cropMeta = {
                analysisUrl,
                viewportAspect: viewportAspectKey
            };
            return background;
        }

        if (hasPosition) {
            delete background.position;
            delete background.focalPoint;
        }

        const abortController =
            typeof AbortController === 'function' ? new AbortController() : null;

        try {
            const { timedOut, result } = await runWithTimeout(
                analyzeCropForBackground(analysisUrl, viewportAspect, {
                    signal: abortController?.signal
                }),
                timeoutMs,
                { onTimeout: () => abortController?.abort() }
            );

            if (timedOut) {
                return background;
            }

            if (!result?.position) {
                background.position = getCropFallbackPosition();
                background.cropMeta = {
                    analysisUrl,
                    viewportAspect: viewportAspectKey
                };
                return background;
            }

            background.position = result.position;
            background.focalPoint = result.focalPoint || null;
            background.cropMeta = {
                analysisUrl,
                viewportAspect: viewportAspectKey
            };

            if (Number.isFinite(result.width)) {
                background.width = result.width;
            }
            if (Number.isFinite(result.height)) {
                background.height = result.height;
            }

            return background;
        } catch {
            background.position = getCropFallbackPosition();
            background.cropMeta = {
                analysisUrl,
                viewportAspect: viewportAspectKey
            };
            return background;
        }
    }

    async addLocalFiles(files, { origin } = {}) {
        const results = await localFilesManager.addFiles(files, { origin });

        if (results.length > 0 && this.settings.type === 'files') {
            await this._loadMutex.acquire();
            try {
                if (this.settings.type !== 'files') return results;
                await runBackgroundTransition(this, {
                    background: results[0],
                    type: 'files',
                    basePrepareTimeoutMs: 140,
                    updateTimestamp: true,
                    save: true,
                    preload: true,
                    afterApply: async (prepared) => {
                        if (prepared?.id) {
                            await localFilesManager.selectFile(prepared.id);
                        }
                    }
                });
            } finally {
                this._loadMutex.release();
            }
        }

        return results;
    }

    async deleteLocalFile(id, { origin } = {}) {
        await localFilesManager.deleteFile(id, { origin });

        if (this.currentBackground?.id === id) {
            await this.loadBackground(true);
        }
    }

    async getLocalFiles() {
        return localFilesManager.getAllFiles();
    }

    async applyBackground(background) {
        if (!background) return;

        await this._loadMutex.acquire();
        try {
            const applyType = background.file ? 'files' : this.settings.type;
            await runBackgroundTransition(this, {
                background,
                type: applyType,
                basePrepareTimeoutMs: 180,
                updateTimestamp: true,
                save: true,
                preload: false,
                afterApply: async (prepared) => {
                    if (prepared.file && prepared.id) {
                        await localFilesManager.selectFile(prepared.id);
                    }
                }
            });
        } finally {
            this._loadMutex.release();
        }
    }

    getCurrentBackground() {
        return this.currentBackground;
    }

    getSystemBackgrounds() {
        return [
            {
                format: 'image',
                id: 'default',
                isSystem: true,
                urls: {
                    full: browserServices.runtime.getUrl(this.localDefaultPath),
                    small: browserServices.runtime.getUrl(this.localDefaultPath)
                },
                file: {
                    name: 'System Default'
                }
            }
        ];
    }

    destroy() {
        this._startupRefreshToken = null;
        this._preloadToken = null;
        this._loadGeneration += 1;
        this._storageApplyGeneration += 1;
        releasePreloadedUrlsWith(blobUrlManager, this.nextBackground);
        this.nextBackground = null;
        this._discardPendingSyncedBackground();
        if (this._viewportResizeHandler) {
            window.removeEventListener('resize', this._viewportResizeHandler);
            this._viewportResizeHandler = null;
        }
        if (this._viewportResizeFrame !== null) {
            cancelAnimationFrame(this._viewportResizeFrame);
            this._viewportResizeFrame = null;
        }
        this._mountedWallpaper = null;
        if (this._startupPreloadTimer) {
            if (
                this._startupPreloadTimer.kind === 'idle' &&
                typeof cancelIdleCallback === 'function'
            ) {
                cancelIdleCallback(this._startupPreloadTimer.handle);
            } else if (this._startupPreloadTimer.kind === 'timeout') {
                clearTimeout(this._startupPreloadTimer.handle);
            }
            this._startupPreloadTimer = null;
        }
        blobUrlManager.releaseAll();
        this._metadataCache.clear();
        clearCropAnalysisCache();

        if (this._startupPhaseResetTimer) {
            clearTimeout(this._startupPhaseResetTimer);
            this._startupPhaseResetTimer = null;
        }
        this._pendingStartupRefreshOnVisible = false;
        this._pendingRefreshRequest = null;

        if (this._runtimeMessageHandler) {
            browserServices.runtime.onMessage?.removeListener?.(this._runtimeMessageHandler);
            this._runtimeMessageHandler = null;
        }
        if (this._backgroundStateSaveTimeout) {
            clearTimeout(this._backgroundStateSaveTimeout);
            this._backgroundStateSaveTimeout = null;
        }
        this._pendingBackgroundState = null;
        if (this._visibilityHandler) {
            document.removeEventListener('visibilitychange', this._visibilityHandler);
            this._visibilityHandler = null;
        }
        if (this._storageChangeHandler) {
            browserServices.storage.removeChangeListener(this._storageChangeHandler);
            this._storageChangeHandler = null;
        }
        this.initialized = false;
        this._readyPromise = new Promise((resolve) => {
            this._readyResolve = resolve;
        });
    }
}

applyBackgroundMethodsTo(BackgroundSystem);
Object.assign(BackgroundSystem.prototype, BACKGROUND_SYNC_METHODS);

export const backgroundSystem = new BackgroundSystem();
let _backgroundUnloadHookInstalled = false;

export async function initBackgroundSystem() {
    if (!_backgroundUnloadHookInstalled) {
        _backgroundUnloadHookInstalled = true;
        window.addEventListener('pagehide', (event) => {
            if (!event?.persisted) {
                backgroundSystem.destroy();
            }
        });
    }

    await backgroundSystem.init();
    return backgroundSystem;
}
