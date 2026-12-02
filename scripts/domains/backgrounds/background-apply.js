import { t } from '../../platform/i18n.js';
import { toast } from '../../shared/toast.js';
import { logWithDedup } from '../../shared/error-utils.js';
import { browserServices } from '../../platform/browser-services.js';
import { getProvider } from './source-remote.js';
import {
    getApplyOptions,
    getPrepareTimeoutMs,
    shouldPreloadNextBackground
} from './controller-actions.js';
import { shouldRefreshBackground } from './refresh-policy.js';
import { blobUrlManager } from './blob-url-manager.js';
import { persistFirstPaintColor, queueFirstPaintSnapshot } from './first-paint-snapshot.js';
import { getCachedObjectUrl, fetchAndCacheObjectUrl } from './image-cache.js';
import { detectBackgroundSize, preloadImage } from './image-utils.js';
import { getAverageColor } from './smart-crop.js';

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

    const timeoutMs = getPrepareTimeoutMs(system.settings, basePrepareTimeoutMs, type);
    const prepared = await system._prepareBackgroundForDisplay(background, {
        timeoutMs
    });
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

    system.currentBackground = prepared;

    if (updateTimestamp) {
        system.lastChange = new Date().toISOString();
    }

    if (typeof afterApply === 'function') {
        await afterApply(prepared);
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
                const cachedUrl = await getCachedObjectUrl(targetUrl, scope);
                return cachedUrl || (await fetchAndCacheObjectUrl(targetUrl, scope));
            } catch {
                return targetUrl;
            }
        };

        const mountLayer = (url, scope) => {
            const item = this.createImageElement(url, background);
            this._attachBlobMetadata(item, url, scope);
            this._commitBackgroundLayer(item, background, phase);
            return item;
        };

        // Keep progressive rendering as two layers so fallback cleanup/transition
        // is handled by _cleanupOldBackgrounds() with independent blob scopes.
        let previewItem = null;
        let primaryBlobUrl = null;
        let fallbackScope = null;

        try {
            const isProgressive = renderMode === 'progressive' && primaryUrl !== fallbackUrl;

            if (isProgressive) {
                // --- Progressive path: show low-res preview first, then swap to full-res ---
                try {
                    fallbackScope = `${baseScope}-f-${applyToken}`;
                    const fallbackBlobUrl = await getBlobUrl(fallbackUrl, fallbackScope);
                    await preloadImage(fallbackBlobUrl, previewLoadTimeoutMs);
                    previewItem = mountLayer(fallbackBlobUrl, fallbackScope);
                } catch (fallbackError) {
                    logWithDedup(
                        'warn',
                        '[Background] Preview load failed, waiting for primary...',
                        fallbackError,
                        {
                            skipIfRecoverable: true,
                            dedupeKey: 'background.preview-load-failed'
                        }
                    );
                }
            }

            primaryBlobUrl = await getBlobUrl(primaryUrl, primaryScope);
            const img = await preloadImage(primaryBlobUrl, imageLoadTimeoutMs);

            // Extract average color if missing.
            if (!background.color && img.complete) {
                try {
                    background.color = getAverageColor(img);
                } catch {}
            }

            mountLayer(primaryBlobUrl, primaryScope);
        } catch (error) {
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
                if (primaryBlobUrl?.startsWith('blob:'))
                    blobUrlManager.release(primaryBlobUrl, true);
                return;
            }

            if (fallbackScope) blobUrlManager.releaseScope(fallbackScope);
            if (primaryBlobUrl?.startsWith('blob:')) blobUrlManager.release(primaryBlobUrl, true);
            throw error;
        }
    },

    _attachBlobMetadata(item, url, scope) {
        if (!url?.startsWith('blob:')) return;
        item.dataset.blobUrl = url;
        item.dataset.blobScope = scope;
    },

    _commitBackgroundLayer(item, background, phase = 'normal') {
        this.mediaContainer.prepend(item);
        this.wrapper.dataset.type = this.settings.type;
        this.wrapper.dataset.phase = phase;

        requestAnimationFrame(() => {
            item.classList.add('ready');
        });

        if (phase === 'startup') {
            if (this._startupPhaseResetTimer) {
                clearTimeout(this._startupPhaseResetTimer);
            }
            this._startupPhaseResetTimer = setTimeout(() => {
                if (this.wrapper?.dataset?.phase === 'startup') {
                    this.wrapper.dataset.phase = 'normal';
                }
                this._startupPhaseResetTimer = null;
            }, 180);
        } else if (this.wrapper?.dataset?.phase !== 'normal') {
            this.wrapper.dataset.phase = 'normal';
        }

        this._emitBackgroundApplied({
            type: this.settings.type,
            background,
            element: item,
            color: background?.color || null
        });
        this._cleanupOldBackgrounds();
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
                color: explicitColor || fallbackColor || null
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

    _cleanupOldBackgrounds() {
        const oldItems = this.mediaContainer.querySelectorAll(
            '.background-image:not(:first-child)'
        );
        const maxWait = this.settings.fadein + 500;

        oldItems.forEach((oldItem) => {
            oldItem.classList.add('hiding');

            const blobUrl = oldItem.dataset.blobUrl;
            const blobScope = oldItem.dataset.blobScope;

            let cleaned = false;
            const cleanup = () => {
                if (cleaned) return;
                cleaned = true;

                if (blobUrl) {
                    blobUrlManager.release(blobUrl, true);
                }
                if (blobScope) {
                    blobUrlManager.releaseScope(blobScope);
                }
                oldItem.remove();
            };

            const onTransitionEnd = (e) => {
                if (e.propertyName !== 'opacity') return;
                oldItem.removeEventListener('transitionend', onTransitionEnd);
                cleanup();
            };
            oldItem.addEventListener('transitionend', onTransitionEnd);

            setTimeout(cleanup, maxWait);
        });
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
        this.mediaContainer.prepend(item);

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
        if (this.settings.type === 'color') return;
        if (!shouldPreloadNextBackground(this.settings, this.settings.type)) {
            this.nextBackground = null;
            return;
        }

        try {
            if (this.nextBackground?.background?.urls) {
                const oldUrls = this.nextBackground.background.urls;
                if (oldUrls.full?.startsWith('blob:')) {
                    blobUrlManager.release(oldUrls.full, true);
                }
                if (oldUrls.small?.startsWith('blob:')) {
                    blobUrlManager.release(oldUrls.small, true);
                }
            }

            let nextBg = null;

            if (this.settings.type === 'files') {
                nextBg = await this._localFilesManager?.getRandomFile?.();
            } else {
                nextBg = this._metadataCache.pop(this.settings.type);

                if (!nextBg) {
                    const provider = getProvider(this.settings.type);
                    const apiKey = this.settings.apiKeys[this.settings.type];
                    if (canFetchFromProvider(provider, apiKey)) {
                        nextBg = await provider.fetchRandom(apiKey);
                    }
                }
            }

            if (nextBg) {
                nextBg = await this._prepareBackgroundForDisplay(nextBg, {
                    timeoutMs: getPrepareTimeoutMs(this.settings, 700, this.settings.type)
                });
                this.nextBackground = { background: nextBg, type: this.settings.type };

                const smallUrl = nextBg.urls.small;
                await preloadImage(smallUrl, 5000).catch(() => {});

                if (typeof requestIdleCallback === 'function') {
                    requestIdleCallback(
                        () => {
                            const fullUrl = nextBg.urls.full;
                            preloadImage(fullUrl, 30000).catch(() => {});
                        },
                        { timeout: 10000 }
                    );
                } else {
                    preloadImage(nextBg.urls.full).catch(() => {});
                }
            } else {
                this.nextBackground = null;
            }

            this._refillMetadataCache();
        } catch (error) {
            console.warn('[Background] Preload failed:', error.message);
            this.nextBackground = null;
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
