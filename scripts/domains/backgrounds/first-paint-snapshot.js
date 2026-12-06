const FIRST_PAINT_API_KEY = '__AURA_FIRST_PAINT__';
const FIRST_PAINT_STORAGE_KEY = 'aura:firstPaintColor';
const FIRST_PAINT_SNAPSHOT_STORAGE_KEY = 'aura:firstPaintSnapshot';
const FIRST_PAINT_PREVIEW_MAX_EDGE = 192;
const FIRST_PAINT_SNAPSHOT_VERSION = 1;
const FIRST_PAINT_IMAGE_LOAD_TIMEOUT_MS = 5000;

const FIRST_PAINT_REVISION_KEY = 'aura:firstPaintRevision';
let latestRevision;

function sanitizeStyleValue(value, fallback) {
    if (typeof value !== 'string') return fallback;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 64) return fallback;
    return trimmed;
}

function resolveVisualFilterValue(cssVarName, fallback) {
    try {
        const root = typeof document !== 'undefined' ? document.documentElement : null;
        if (root) {
            const raw =
                root.style?.getPropertyValue(cssVarName) ||
                getComputedStyle(root).getPropertyValue(cssVarName);
            const parsed = Number.parseFloat(String(raw || '').trim());
            if (Number.isFinite(parsed)) return parsed;
        }
    } catch {}
    return fallback;
}

function extractCssImageUrl(input) {
    if (typeof input !== 'string') return null;
    const value = input.trim();
    if (!value || value === 'none') return null;
    const match = value.match(/^url\((.+)\)$/i);
    if (!match) return null;
    let url = match[1].trim();
    if ((url.startsWith('"') && url.endsWith('"')) || (url.startsWith("'") && url.endsWith("'"))) {
        url = url.slice(1, -1);
    }
    return url || null;
}

function loadImageForPreview(url, timeoutMs = FIRST_PAINT_IMAGE_LOAD_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        let timer = null;
        let settled = false;

        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            img.onload = null;
            img.onerror = null;
        };

        const settle = (handler) => {
            if (settled) return;
            settled = true;
            cleanup();
            handler();
        };

        timer = setTimeout(() => {
            settle(() => reject(new Error('first-paint-image-timeout')));
        }, timeoutMs);

        if (/^https?:\/\//i.test(url)) {
            img.crossOrigin = 'anonymous';
        }
        img.decoding = 'async';
        img.onload = async () => {
            try {
                if (typeof img.decode === 'function') {
                    await img.decode();
                }
            } catch {}
            settle(() => resolve(img));
        };
        img.onerror = () => {
            settle(() => reject(new Error('first-paint-image-load-failed')));
        };
        img.src = url;
    });
}

function encodePreviewFromImage(img) {
    const naturalWidth = img?.naturalWidth || img?.width || 0;
    const naturalHeight = img?.naturalHeight || img?.height || 0;
    if (naturalWidth <= 0 || naturalHeight <= 0) return null;

    const scale = Math.min(FIRST_PAINT_PREVIEW_MAX_EDGE / Math.max(naturalWidth, naturalHeight), 1);
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return null;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);

    const webpUrl = canvas.toDataURL('image/webp', 0.74);
    if (typeof webpUrl === 'string' && webpUrl.startsWith('data:image/webp')) {
        return webpUrl;
    }
    return canvas.toDataURL('image/jpeg', 0.74);
}

async function createFirstPaintPreviewDataUrl(sourceImageUrl, sourceImg = null) {
    if (!sourceImageUrl) return null;

    if (sourceImg?.complete && (sourceImg.naturalWidth || sourceImg.width) > 0) {
        try {
            const directPreview = encodePreviewFromImage(sourceImg);
            if (directPreview) return directPreview;
        } catch {}
    }

    try {
        const img = await loadImageForPreview(sourceImageUrl, FIRST_PAINT_IMAGE_LOAD_TIMEOUT_MS);
        return encodePreviewFromImage(img);
    } catch {
        return null;
    }
}

function persistFirstPaintSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;

    const firstPaintApi = globalThis[FIRST_PAINT_API_KEY];
    if (firstPaintApi && typeof firstPaintApi.persistFirstPaintSnapshot === 'function') {
        try {
            return firstPaintApi.persistFirstPaintSnapshot(snapshot);
        } catch {}
        return false;
    }

    try {
        if (typeof localStorage === 'undefined') return false;
        localStorage.setItem(FIRST_PAINT_SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
        return true;
    } catch {}
    return false;
}

export function queueFirstPaintSnapshot(detail) {
    const color = typeof detail?.color === 'string' ? detail.color.trim() : '';
    if (!color) return;

    const imageUrl = extractCssImageUrl(detail.image);
    const size = sanitizeStyleValue(detail.size, 'cover');
    const position = sanitizeStyleValue(detail.position, '50% 50%');
    const repeat = sanitizeStyleValue(detail.repeat, 'no-repeat');
    const bgId = typeof detail?.background?.id === 'string' ? detail.background.id : '';
    const originalUrl = detail?.snapshotSource?.originalUrl || imageUrl;
    const imageKey =
        imageUrl && bgId
            ? JSON.stringify([
                  bgId,
                  detail?.snapshotSource?.stage || 'primary',
                  originalUrl.startsWith('blob:') ? null : originalUrl,
                  size,
                  position,
                  repeat,
                  color
              ])
            : null;
    // A cache hit still supersedes previews queued before the latest wallpaper change.
    const revision = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    latestRevision = revision;
    try {
        localStorage.setItem(FIRST_PAINT_REVISION_KEY, revision);
    } catch {}

    const readFilters = () => ({
        blur: resolveVisualFilterValue('--bg-blur', 0),
        brightness: resolveVisualFilterValue('--bg-brightness', 1),
        overlay: resolveVisualFilterValue('--bg-overlay', 0)
    });

    if (imageKey) {
        try {
            const snapshot = globalThis[FIRST_PAINT_API_KEY]?.readStoredSnapshot?.();
            if (
                snapshot?.previewDataUrl &&
                snapshot.imageKey === imageKey &&
                Object.entries(readFilters()).every(([filter, value]) => snapshot[filter] === value)
            ) {
                return;
            }
        } catch {}
    }

    const sourceImg = detail?.sourceImg || null;
    const isCurrent = () => {
        if (revision !== latestRevision) return false;
        try {
            const stored = localStorage.getItem(FIRST_PAINT_REVISION_KEY);
            return !stored || stored === revision;
        } catch {
            return true;
        }
    };
    const commit = (previewDataUrl) => {
        const snapshot = {
            v: FIRST_PAINT_SNAPSHOT_VERSION,
            color,
            previewDataUrl,
            size,
            position,
            repeat,
            ...(previewDataUrl && imageKey ? { imageKey } : {}),
            // The filters can change while image decoding or the idle callback is pending.
            ...readFilters(),
            ts: Date.now()
        };
        persistFirstPaintSnapshot(snapshot);
    };

    if (!imageUrl) {
        commit(null);
        return;
    }
    const savePreview = async () => {
        if (!isCurrent()) return;
        const preview = await createFirstPaintPreviewDataUrl(imageUrl, sourceImg);
        if (isCurrent()) commit(preview);
    };
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(savePreview, { timeout: 1200 });
    } else {
        setTimeout(savePreview, 0);
    }
}

export function syncFirstPaintFilters(filters = {}) {
    const firstPaintApi = globalThis[FIRST_PAINT_API_KEY];
    if (firstPaintApi && typeof firstPaintApi.updateFirstPaintFilters === 'function') {
        try {
            return firstPaintApi.updateFirstPaintFilters(filters);
        } catch {
            return false;
        }
    }

    try {
        if (typeof localStorage === 'undefined') return false;
        const raw = localStorage.getItem(FIRST_PAINT_SNAPSHOT_STORAGE_KEY);
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return false;
        const next = {
            ...parsed,
            ...(filters.blur !== undefined && Number.isFinite(Number(filters.blur))
                ? { blur: Number(filters.blur) }
                : {}),
            ...(filters.brightness !== undefined && Number.isFinite(Number(filters.brightness))
                ? { brightness: Number(filters.brightness) }
                : {}),
            ...(filters.overlay !== undefined && Number.isFinite(Number(filters.overlay))
                ? { overlay: Number(filters.overlay) }
                : {}),
            ts: Date.now()
        };
        localStorage.setItem(FIRST_PAINT_SNAPSHOT_STORAGE_KEY, JSON.stringify(next));
        return true;
    } catch {
        return false;
    }
}

export function persistFirstPaintColor(color) {
    if (typeof color !== 'string') return;
    const safeColor = color.trim();
    if (!safeColor) return;

    const firstPaintApi = globalThis[FIRST_PAINT_API_KEY];
    if (firstPaintApi && typeof firstPaintApi.persistFirstPaintColor === 'function') {
        try {
            firstPaintApi.persistFirstPaintColor(safeColor);
        } catch {}
        return;
    }

    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(FIRST_PAINT_STORAGE_KEY, safeColor);
    } catch {}
}
