const ONLINE_BACKGROUND_TYPES = new Set(['unsplash', 'pixabay', 'pexels', 'bing']);
const SMART_CROP_STABLE_PREPARE_TIMEOUT_MS = 180;
const TARGET_WIDTH_BUCKETS = [1920, 2560, 3200, 3840];
const DEFAULT_TARGET_WIDTH = 2560;

export function resolveDisplayTargetWidth(overrideWidth) {
    if (Number.isFinite(overrideWidth) && overrideWidth > 0) {
        return Math.min(3840, Math.max(1920, Math.round(overrideWidth)));
    }
    const screenW = Number(globalThis.screen?.width) || 0;
    const innerW = Number(globalThis.innerWidth) || 0;
    const cssWidth = Math.max(screenW, innerW);
    if (cssWidth <= 0) {
        return DEFAULT_TARGET_WIDTH;
    }
    const dpr = Math.max(Number(globalThis.devicePixelRatio) || 1, 1);
    const needed = cssWidth * dpr * 1.06;
    for (const bucket of TARGET_WIDTH_BUCKETS) {
        if (needed <= bucket) return bucket;
    }
    return TARGET_WIDTH_BUCKETS[TARGET_WIDTH_BUCKETS.length - 1];
}

export function isOnlineBackgroundType(type) {
    return ONLINE_BACKGROUND_TYPES.has(type);
}

export function getPrepareTimeoutMs(settings, defaultTimeoutMs = 140, type = settings?.type) {
    if (!settings) return defaultTimeoutMs;
    if (settings.smartCropEnabled !== false && isOnlineBackgroundType(type)) {
        return Math.max(defaultTimeoutMs, SMART_CROP_STABLE_PREPARE_TIMEOUT_MS);
    }
    return defaultTimeoutMs;
}

export function resolveRenderMode(_settings, _type) {
    return 'progressive';
}

export function getApplyOptions(settings, type = settings?.type) {
    return {
        renderMode: resolveRenderMode(settings, type)
    };
}

export function shouldPreloadNextBackground(settings, type = settings?.type) {
    if (type === 'bing') return false;
    if (!settings) return true;
    return !(settings.frequency === 'tabs' && isOnlineBackgroundType(type));
}

export class Mutex {
    constructor() {
        this._locked = false;
        this._waiting = [];
    }

    async acquire() {
        if (!this._locked) {
            this._locked = true;
            return;
        }

        return new Promise((resolve) => {
            this._waiting.push(resolve);
        });
    }

    release() {
        if (this._waiting.length > 0) {
            const next = this._waiting.shift();
            next();
        } else {
            this._locked = false;
        }
    }

    get isLocked() {
        return this._locked;
    }
}

export class BackgroundMetadataCache {
    constructor(maxSize = 5) {
        this._cacheBySource = new Map();
        this._maxSize = maxSize;
        this._fetchingSources = new Set();
    }

    _sourceKey(source) {
        return typeof source === 'string' && source ? source : '__default__';
    }

    _getBucket(source) {
        const key = this._sourceKey(source);
        if (!this._cacheBySource.has(key)) {
            this._cacheBySource.set(key, []);
        }
        return this._cacheBySource.get(key);
    }

    async prefetch(source, provider, apiKey, count = 3, options = {}) {
        const key = this._sourceKey(source);
        const bucket = this._getBucket(key);
        if (this._fetchingSources.has(key) || bucket.length >= this._maxSize) return;
        this._fetchingSources.add(key);

        try {
            if (typeof provider?.fetchBatch === 'function') {
                const batch = await provider.fetchBatch(apiKey, count, '', options).catch(() => []);
                for (const item of Array.isArray(batch) ? batch : []) {
                    if (!item) continue;
                    bucket.push(item);
                    if (bucket.length >= this._maxSize) break;
                }
                return;
            }

            const promises = Array(count)
                .fill(null)
                .map(() => provider.fetchRandom(apiKey, '', options).catch(() => null));
            const results = await Promise.allSettled(promises);

            for (const result of results) {
                if (result.status === 'fulfilled' && result.value) {
                    bucket.push(result.value);
                    if (bucket.length >= this._maxSize) break;
                }
            }
        } finally {
            this._fetchingSources.delete(key);
        }
    }

    pop(source) {
        const bucket = this._cacheBySource.get(this._sourceKey(source));
        return bucket?.shift() || null;
    }

    size(source) {
        const bucket = this._cacheBySource.get(this._sourceKey(source));
        return bucket?.length || 0;
    }

    clear(source) {
        if (typeof source === 'string' && source) {
            const key = this._sourceKey(source);
            this._cacheBySource.delete(key);
            this._fetchingSources.delete(key);
            return;
        }
        this._cacheBySource.clear();
        this._fetchingSources.clear();
    }
}

class TextureManager {
    constructor() {
        this.textureEl = null;
    }

    init(element) {
        this.textureEl = element;
    }

    apply(settings) {
        if (!this.textureEl) return;

        const { type = 'none', opacity = 10, size = 30, color = '#ffffff' } = settings || {};
        const wrapper = this.textureEl.closest('#background-wrapper');

        if (wrapper) {
            wrapper.dataset.texture = type;
        }

        const root = document.documentElement;
        root.style.setProperty('--texture-opacity', (opacity / 100).toString());
        root.style.setProperty('--texture-size', `${size}px`);
        root.style.setProperty('--texture-color', color);
    }

    remove() {
        if (!this.textureEl) return;

        const wrapper = this.textureEl.closest('#background-wrapper');
        if (wrapper) {
            wrapper.dataset.texture = 'none';
        }
    }
}

export function releasePreloadedUrlsWith(blobUrlManager, entryOrBg) {
    if (!entryOrBg || !blobUrlManager) return;
    if (entryOrBg.predecodedScope && typeof blobUrlManager.releaseScope === 'function') {
        blobUrlManager.releaseScope(entryOrBg.predecodedScope);
    } else if (
        entryOrBg.predecodedUrl?.startsWith('blob:') &&
        typeof blobUrlManager.release === 'function'
    ) {
        blobUrlManager.release(entryOrBg.predecodedUrl, true);
    }
    const bg = entryOrBg.background || entryOrBg;
    if (typeof blobUrlManager.release === 'function') {
        for (const url of new Set(Object.values(bg?.urls || {}))) {
            if (url?.startsWith('blob:')) blobUrlManager.release(url, true);
        }
    }
}

export const textureManager = new TextureManager();
