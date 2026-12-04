import { t } from '../../platform/i18n.js';
import { toast } from '../../shared/toast.js';
import { logWithDedup } from '../../shared/error-utils.js';
import { browserServices } from '../../platform/browser-services.js';
import { getProvider } from './source-remote.js';
import {
    getApplyOptions,
    getPrepareTimeoutMs,
    resolveRenderMode,
    shouldPreloadNextBackground
} from './controller-actions.js';
import { shouldRefreshBackground } from './refresh-policy.js';
import { blobUrlManager } from './blob-url-manager.js';
import { persistFirstPaintColor, queueFirstPaintSnapshot } from './first-paint-snapshot.js';
import { getCachedObjectUrl, fetchAndCacheObjectUrl, warmCacheUrl } from './image-cache.js';
import { detectBackgroundSize, preloadImage } from './image-utils.js';
import { getAverageColor } from './smart-crop.js';

function isLocalMediaUrl(url) {
    if (typeof url !== 'string') return false;
    return /^(?:blob:|data:|chrome-extension:|safari-web-extension:)/i.test(url);
}

function trackBackgroundSource(system) {
    const source = system.settings.type;
    const generation = system._loadGeneration;
    return () => source === system.settings.type && generation === system._loadGeneration;
}

function releasePreloadedUrls(background) {
    for (const url of new Set(Object.values(background?.urls || {}))) {
        if (url?.startsWith('blob:')) blobUrlManager.release(url, true);
    }
}

function canFetchFromProvider(provider, apiKey) {
    return Boolean(provider) && (provider.requiresApiKey === false || Boolean(apiKey));
}

export function needsBackgroundChange(frequency, lastChange, type = '') {
    return shouldRefreshBackground(type, frequency, lastChange);
}

export function showNotification(message, type = 'info', duration = 3000) {
    toast(message, { type, duration });
}

/**
 * @param {object} system
 * @param {{
 *   background: object,
 *   type?: string,
 *   basePrepareTimeoutMs?: number,
 *   updateTimestamp?: boolean,
 *   save?: boolean,
 *   preload?: boolean,
 *   phase?: 'startup' | 'normal',
 *   imageLoadTimeoutMs?: number,
 *   previewLoadTimeoutMs?: number,
 *   afterApply?: ((prepared: object) => Promise<void> | void) | null
 * }} options
 */
export async function runBackgroundTransition(system, options = {}) {
    const {
        background,
        type = system?.settings?.type,
        basePrepareTimeoutMs = 140,
        updateTimestamp = true,
        save = true,
        preload = false,
        phase = 'normal',
        imageLoadTimeoutMs,
        previewLoadTimeoutMs,
        afterApply = null
    } = options;

    if (!system || !background) return null;

    const isCurrent = trackBackgroundSource(system);
    const timeoutMs = getPrepareTimeoutMs(system.settings, basePrepareTimeoutMs, type);
    const prepared = await system._prepareBackgroundForDisplay(background, {
        timeoutMs
    });
    if (!isCurrent()) return null;
    const applyOptions = {
        ...getApplyOptions(system.settings, type),
        ...(Number.isFinite(imageLoadTimeoutMs) && imageLoadTimeoutMs > 0
            ? { imageLoadTimeoutMs: Math.floor(imageLoadTimeoutMs) }
            : {}),
        ...(Number.isFinite(previewLoadTimeoutMs) && previewLoadTimeoutMs > 0
            ? { previewLoadTimeoutMs: Math.floor(previewLoadTimeoutMs) }
            : {}),
        ...(phase === 'startup' ? { phase: 'startup' } : {})
    };
    await system._applyBackgroundInternal(prepared, applyOptions);

    if (!isCurrent()) return null;
    system.currentBackground = prepared;

    if (updateTimestamp) {
        system.lastChange = new Date().toISOString();
    }

    if (typeof afterApply === 'function') {
        await afterApply(prepared);
        if (!isCurrent()) return null;
    }

    if (save) {
        await system._saveBackgroundState(prepared);
    }

    if (preload && shouldPreloadNextBackground(system.settings, type)) {
        system.preloadNextBackground();
    }

    return prepared;
}

export const backgroundApplyMethods = {
    async _applyBackgroundInternal(background, options = {}) {
        const isCurrent = trackBackgroundSource(this);
        const baseScope = `bg-${background.id || Date.now()}`;
        const applyToken =
            globalThis.crypto?.randomUUID?.() ??
            `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const primaryScope = `${baseScope}-p-${applyToken}`;
        const size = detectBackgroundSize();
        const primaryUrl = background.urls[size] || background.urls.full;
        const fallbackUrl = background.urls.small || background.urls.full;
        const renderMode = options?.renderMode === 'single-stage' ? 'single-stage' : 'progressive';
        const phase = options?.phase === 'startup' ? 'startup' : 'normal';
        const imageLoadTimeoutMs =
            Number.isFinite(options?.imageLoadTimeoutMs) && options.imageLoadTimeoutMs > 0
                ? Math.floor(options.imageLoadTimeoutMs)
                : phase === 'startup'
                  ? 6500
                  : 45000;
        const previewLoadTimeoutMs =
            Number.isFinite(options?.previewLoadTimeoutMs) && options.previewLoadTimeoutMs > 0
                ? Math.floor(options.previewLoadTimeoutMs)
                : Math.min(imageLoadTimeoutMs, 5000);

        if (this.wrapper) {
            this.wrapper.dataset.phase = phase;
        }

        const getBlobUrl = async (targetUrl, scope) => {
            if (!/^https?:\/\//i.test(targetUrl)) return targetUrl;
            try {
                return await fetchAndCacheObjectUrl(targetUrl, scope);
            } catch {
                return targetUrl;
            }
        };

        const mountLayer = (url, scope, sourceImg = null) => {
            if (!isCurrent()) {
                blobUrlManager.releaseScope(scope);
                return null;
            }
            const item = this.createImageElement(url, background);
            this._attachBlobMetadata(item, url, scope);
            this._commitBackgroundLayer(item, background, phase, sourceImg);
            return item;
        };

        // Keep progressive rendering as two layers so fallback cleanup/transition
        // is handled by _cleanupOldBackgrounds() with independent blob scopes.
        let previewItem = null;
        let primaryBlobUrl = null;
        let pendingPreview;
        let primaryMounted = false;
        const isProgressive = renderMode === 'progressive' && primaryUrl !== fallbackUrl;
        let useProgressive = isProgressive;

        const mountPreview = async () => {
            const scope = `${baseScope}-f-${applyToken}`;
            let url;
            try {
                url = await getBlobUrl(fallbackUrl, scope);
                const img = await preloadImage(url, previewLoadTimeoutMs);
                if (primaryMounted) {
                    blobUrlManager.releaseScope(scope);
                    return null;
                }
                return mountLayer(url, scope, img);
            } catch (error) {
                if (url?.startsWith('blob:')) blobUrlManager.release(url, true);
                blobUrlManager.releaseScope(scope);
                logWithDedup('warn', '[Background] Preview load failed:', error, {
                    skipIfRecoverable: true,
                    dedupeKey: 'background.preview-load-failed'
                });
                return null;
            }
        };

        try {
            const primaryIsRemote = /^https?:\/\//i.test(primaryUrl);
            let precheckedPrimaryBlob = null;

            if (useProgressive && phase === 'startup' && isLocalMediaUrl(primaryUrl)) {
                useProgressive = false;
            }

            if (useProgressive && primaryIsRemote) {
                try {
                    precheckedPrimaryBlob = await getCachedObjectUrl(primaryUrl, primaryScope);
                } catch {
                    precheckedPrimaryBlob = null;
                }
                if (precheckedPrimaryBlob) {
                    useProgressive = false;
                } else {
                    pendingPreview = mountPreview();
                }
            }

            if (useProgressive && !pendingPreview) {
                previewItem = await mountPreview();
            }

            primaryBlobUrl = precheckedPrimaryBlob || (await getBlobUrl(primaryUrl, primaryScope));
            const img = await preloadImage(primaryBlobUrl, imageLoadTimeoutMs);

            // Extract average color if missing.
            if (!background.color && img.complete) {
                try {
                    background.color = getAverageColor(img);
                } catch {}
            }

            mountLayer(primaryBlobUrl, primaryScope, img);
            primaryMounted = true;
        } catch (error) {
            if (primaryBlobUrl?.startsWith('blob:')) {
                blobUrlManager.release(primaryBlobUrl, true);
            }
            if (!isCurrent()) return;
            if (pendingPreview) previewItem = await pendingPreview;

            // Skipping the preview is a fast path, not a reason to drop the fallback.
            if (isProgressive && !useProgressive) previewItem = await mountPreview();

            // If preview is already visible, keep it and suppress the error.
            if (previewItem && this.mediaContainer && this.mediaContainer.contains(previewItem)) {
                logWithDedup(
                    'warn',
                    '[Background] Primary image failed, maintaining fallback preview.',
                    error,
                    {
                        skipIfRecoverable: true,
                        dedupeKey: 'background.primary-load-failed-with-preview'
                    }
                );
                return;
            }
            throw error;
        }
    },

    _attachBlobMetadata(item, url, scope) {
        if (!url?.startsWith('blob:')) return;
        item.dataset.blobUrl = url;
        item.dataset.blobScope = scope;
    },

    _commitBackgroundLayer(item, background, phase = 'normal', sourceImg = null) {
        this.mediaContainer.append(item);
        if (this.wrapper) {
            this.wrapper.dataset.type = this.settings.type;
            this.wrapper.dataset.phase = phase;
        }

        let fpState;
        let hasFirstPaintOverlay;
        try {
            fpState = document.documentElement?.dataset?.firstPaint;
            hasFirstPaintOverlay = Boolean(document.getElementById('first-paint-overlay'));
        } catch {
            fpState = undefined;
            hasFirstPaintOverlay = false;
        }
        const isFirstPaintMasked =
            phase === 'startup' &&
            hasFirstPaintOverlay &&
            (fpState === 'armed' || fpState === 'disarming');

        if (isFirstPaintMasked || Number(this.settings.fadein) === 0) {
            item.classList.add('ready');
        } else {
            // Flush initial opacity:0 state before transitioning to opacity:1 on next frame.
            void item.offsetWidth;
            requestAnimationFrame(() => {
                if (item.isConnected) {
                    item.classList.add('ready');
                }
            });
        }

        if (phase === 'startup') {
            if (this._startupPhaseResetTimer) {
                clearTimeout(this._startupPhaseResetTimer);
            }
            this._startupPhaseResetTimer = setTimeout(() => {
                if (this.wrapper?.dataset?.phase === 'startup') {
                    this.wrapper.dataset.phase = 'normal';
                }
                this._startupPhaseResetTimer = null;
            }, 380);
        } else if (this.wrapper?.dataset?.phase !== 'normal') {
            this.wrapper.dataset.phase = 'normal';
        }

        this._emitBackgroundApplied({
            type: this.settings.type,
            background,
            element: item,
            color: background?.color || null,
            sourceImg
        });
        this._cleanupOldBackgrounds(item, { immediate: isFirstPaintMasked });
    },

    _emitBackgroundApplied(payload) {
        try {
            const type = payload?.type || this.wrapper?.dataset?.type || 'files';
            const el = payload?.element || null;
            const explicitColor = typeof payload?.color === 'string' ? payload.color.trim() : '';
            const fallbackColor = getComputedStyle(document.documentElement)
                .getPropertyValue('--solid-background')
                .trim();
            const detail = {
                type,
                background: payload?.background,
                image: el ? el.style.backgroundImage || getComputedStyle(el).backgroundImage : null,
                size: el ? el.style.backgroundSize || getComputedStyle(el).backgroundSize : null,
                position: el
                    ? el.style.backgroundPosition || getComputedStyle(el).backgroundPosition
                    : null,
                repeat: el
                    ? el.style.backgroundRepeat || getComputedStyle(el).backgroundRepeat
                    : null,
                color: explicitColor || fallbackColor || null,
                sourceImg: payload?.sourceImg || null
            };

            const root = document.documentElement;
            root.style.setProperty(
                '--ct-wallpaper-image',
                detail.image && detail.image !== 'none' ? detail.image : 'none'
            );
            root.style.setProperty('--ct-wallpaper-size', detail.size || 'cover');
            root.style.setProperty('--ct-wallpaper-position', detail.position || 'center');
            root.style.setProperty('--ct-wallpaper-repeat', detail.repeat || 'no-repeat');
            if (detail.color) {
                root.style.setProperty('--ct-wallpaper-color', detail.color);
            }
            if (explicitColor) {
                persistFirstPaintColor(explicitColor);
                queueFirstPaintSnapshot({
                    ...detail,
                    color: explicitColor
                });
            }

            window.dispatchEvent(new CustomEvent('background:applied', { detail }));
        } catch {}
    },

    _cleanupOldBackgrounds(incomingItem = null, { immediate = false } = {}) {
        const getOlderItems = () => {
            if (incomingItem) {
                if (incomingItem.parentElement !== this.mediaContainer) return [];
                const older = [];
                let prev = incomingItem.previousElementSibling;
                while (prev) {
                    if (prev.classList.contains('background-image')) older.push(prev);
                    prev = prev.previousElementSibling;
                }
                return older;
            }
            return Array.from(
                this.mediaContainer.querySelectorAll('.background-image:not(:last-child)')
            );
        };

        if (getOlderItems().length === 0) return;

        const fadeinMs = Number(this.settings?.fadein);
        const effectiveFadein = Number.isFinite(fadeinMs) ? fadeinMs : 400;

        const cleanupAll = () => {
            for (const oldItem of getOlderItems()) {
                const blobUrl = oldItem.dataset.blobUrl;
                const blobScope = oldItem.dataset.blobScope;

                if (blobUrl) {
                    blobUrlManager.release(blobUrl, true);
                }
                if (blobScope) {
                    blobUrlManager.releaseScope(blobScope);
                }
                oldItem.remove();
            }
        };

        if (immediate || effectiveFadein <= 0 || !incomingItem) {
            cleanupAll();
            return;
        }

        const maxWait = Math.max(effectiveFadein, 320) + 300;
        const finish = () => {
            clearTimeout(timer);
            incomingItem.removeEventListener('transitionend', onTransitionEnd);
            cleanupAll();
        };
        const onTransitionEnd = (e) => {
            if (e.target === incomingItem && e.propertyName === 'opacity') finish();
        };
        incomingItem.addEventListener('transitionend', onTransitionEnd);
        const timer = setTimeout(finish, maxWait);
    },

    _ensurePlaceholderBackground() {
        if (!this.wrapper || !this.mediaContainer) return;
        if (this.settings.type === 'color') return;

        const hasAnyMedia = this.mediaContainer.querySelector('.background-image');
        if (hasAnyMedia) {
            if (this.wrapper.dataset.type === 'color') {
                this.wrapper.dataset.type = this.settings.type;
            }
            return;
        }

        this.wrapper.dataset.type = this.settings.type;

        const placeholderUrl = browserServices.runtime.getUrl(this.localDefaultPath);
        const item = this.createImageElement(placeholderUrl, { file: null });
        this.mediaContainer.append(item);

        // Show placeholder immediately (no fade-in delay for structural placeholder).
        item.classList.add('ready');
    },

    createImageElement(url, background) {
        const item = document.createElement('div');
        item.className = 'background-image';
        item.style.backgroundImage = `url(${url})`;

        const pos = background.position || background.file?.position;
        item.style.backgroundSize = pos?.size || 'cover';
        item.style.backgroundPosition = pos ? `${pos.x} ${pos.y}` : '50% 50%';
        item.style.backgroundRepeat = 'no-repeat';

        return item;
    },

    applyColorBackground(color) {
        document.documentElement.style.setProperty('--solid-background', color);
        this.wrapper.dataset.type = 'color';
        this.wrapper.dataset.phase = 'normal';

        this._emitBackgroundApplied({
            type: 'color',
            background: null,
            element: null,
            color
        });

        const items = this.mediaContainer.querySelectorAll('.background-image');
        items.forEach((item) => {
            const blobUrl = item.dataset.blobUrl;
            if (blobUrl) {
                blobUrlManager.release(blobUrl, true);
            }
        });
        this.mediaContainer.innerHTML = '';
    },

    async applyDefaultBackground() {
        const defaultBg = {
            format: 'image',
            id: 'default',
            urls: {
                full: browserServices.runtime.getUrl(this.localDefaultPath),
                small: browserServices.runtime.getUrl(this.localDefaultPath)
            }
        };
        await this._applyBackgroundInternal(defaultBg);
    },

    async preloadNextBackground() {
        const source = this.settings.type;
        const token = Symbol();
        this._preloadToken = token;
        releasePreloadedUrls(this.nextBackground?.background);
        this.nextBackground = null;
        if (source === 'color' || !shouldPreloadNextBackground(this.settings, source)) return;
        const isCurrent = () =>
            this._preloadToken === token &&
            this.settings.type === source &&
            shouldPreloadNextBackground(this.settings, source);

        try {
            let nextBg = null;

            if (source === 'files') {
                nextBg = await this._localFilesManager?.getRandomFile?.();
            } else {
                nextBg = this._metadataCache.pop(source);

                if (!nextBg) {
                    const provider = getProvider(source);
                    const apiKey = this.settings.apiKeys[source];
                    if (canFetchFromProvider(provider, apiKey)) {
                        nextBg = await provider.fetchRandom(apiKey);
                    }
                }
            }

            if (nextBg) {
                nextBg = await this._prepareBackgroundForDisplay(nextBg, {
                    timeoutMs: getPrepareTimeoutMs(this.settings, 700, source)
                });
                if (!isCurrent()) {
                    releasePreloadedUrls(nextBg);
                    return;
                }
                this.nextBackground = { background: nextBg, type: source };

                const smallUrl = nextBg.urls.small;
                const fullUrl = nextBg.urls.full;
                const isRemote = /^https?:\/\//i.test(fullUrl || smallUrl || '');

                if (isRemote) {
                    const runWarmup = () => {
                        if (!isCurrent()) return;
                        if (fullUrl) void warmCacheUrl(fullUrl);
                        if (
                            smallUrl &&
                            smallUrl !== fullUrl &&
                            resolveRenderMode(this.settings, source) === 'progressive'
                        ) {
                            void warmCacheUrl(smallUrl);
                        }
                    };
                    if (typeof requestIdleCallback === 'function') {
                        requestIdleCallback(runWarmup, { timeout: 3000 });
                    } else {
                        setTimeout(runWarmup, 50);
                    }
                } else {
                    await preloadImage(smallUrl, 5000).catch(() => {});

                    if (typeof requestIdleCallback === 'function') {
                        requestIdleCallback(
                            () => {
                                preloadImage(fullUrl, 30000).catch(() => {});
                            },
                            { timeout: 10000 }
                        );
                    } else {
                        preloadImage(fullUrl).catch(() => {});
                    }
                }
            }

            if (isCurrent()) this._refillMetadataCache();
        } catch (error) {
            console.warn('[Background] Preload failed:', error.message);
        }
    },

    async _refillMetadataCache() {
        const source = this.settings.type;
        if (source === 'files' || source === 'color') return;
        if (!shouldPreloadNextBackground(this.settings, source)) return;

        const provider = getProvider(source);
        const apiKey = this.settings.apiKeys[source];

        if (canFetchFromProvider(provider, apiKey) && this._metadataCache.size(source) < 3) {
            const prefetchInIdle = () => {
                this._metadataCache.prefetch(source, provider, apiKey, 2).catch(() => {});
            };
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(
                    () => {
                        prefetchInIdle();
                    },
                    { timeout: 15000 }
                );
            } else {
                prefetchInIdle();
            }
        }
    },

    async refresh() {
        if (document.hidden) return;

        if (this._loadMutex.isLocked) {
            await this.loadBackground(true);
            return;
        }

        if (this.settings.type !== 'color' && this.nextBackground) {
            const { background, type } = this.nextBackground;
            if (type === this.settings.type) {
                await this._loadMutex.acquire();
                try {
                    this.nextBackground = null;
                    await runBackgroundTransition(this, {
                        background,
                        type,
                        basePrepareTimeoutMs: 140,
                        updateTimestamp: true,
                        save: true,
                        preload: true
                    });
                } catch (error) {
                    console.error('[Background] Refresh failed:', error);
                    showNotification(error.message || t('bgRefreshFailed'), 'error');
                } finally {
                    this._loadMutex.release();
                }
                return;
            }
        }

        await this.loadBackground(true);
    }
};

export function applyBackgroundMethodsTo(BackgroundSystemClass) {
    Object.assign(BackgroundSystemClass.prototype, backgroundApplyMethods);
}
