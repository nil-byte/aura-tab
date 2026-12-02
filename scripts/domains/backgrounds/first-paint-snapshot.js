const FIRST_PAINT_API_KEY = '__AURA_FIRST_PAINT__';
const FIRST_PAINT_STORAGE_KEY = 'aura:firstPaintColor';
const FIRST_PAINT_SNAPSHOT_STORAGE_KEY = 'aura:firstPaintSnapshot';
const FIRST_PAINT_PREVIEW_WIDTH = 48;
const FIRST_PAINT_PREVIEW_HEIGHT = 27;
const FIRST_PAINT_SNAPSHOT_VERSION = 1;
const FIRST_PAINT_IMAGE_LOAD_TIMEOUT_MS = 5000;

let _firstPaintSnapshotChain = Promise.resolve();

function sanitizeStyleValue(value, fallback) {
    if (typeof value !== 'string') return fallback;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 64) return fallback;
    return trimmed;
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

async function createFirstPaintPreviewDataUrl(sourceImageUrl) {
    if (!sourceImageUrl) return null;

    try {
        const img = await loadImageForPreview(sourceImageUrl, FIRST_PAINT_IMAGE_LOAD_TIMEOUT_MS);
        const canvas = document.createElement('canvas');
        canvas.width = FIRST_PAINT_PREVIEW_WIDTH;
        canvas.height = FIRST_PAINT_PREVIEW_HEIGHT;
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return null;
        ctx.drawImage(img, 0, 0, FIRST_PAINT_PREVIEW_WIDTH, FIRST_PAINT_PREVIEW_HEIGHT);
        return canvas.toDataURL('image/jpeg', 0.62);
    } catch {
        return null;
    }
}

function persistFirstPaintSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;

    const firstPaintApi = globalThis[FIRST_PAINT_API_KEY];
    if (firstPaintApi && typeof firstPaintApi.persistFirstPaintSnapshot === 'function') {
        try {
            firstPaintApi.persistFirstPaintSnapshot(snapshot);
        } catch {}
        return;
    }

    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(FIRST_PAINT_SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {}
}

export function queueFirstPaintSnapshot(detail) {
    const color = typeof detail?.color === 'string' ? detail.color.trim() : '';
    if (!color) return;

    const imageUrl = extractCssImageUrl(detail.image);
    const task = async () => {
        const previewDataUrl = imageUrl ? await createFirstPaintPreviewDataUrl(imageUrl) : null;
        const snapshot = {
            v: FIRST_PAINT_SNAPSHOT_VERSION,
            color,
            previewDataUrl,
            size: sanitizeStyleValue(detail.size, 'cover'),
            position: sanitizeStyleValue(detail.position, '50% 50%'),
            repeat: sanitizeStyleValue(detail.repeat, 'no-repeat'),
            ts: Date.now()
        };
        persistFirstPaintSnapshot(snapshot);
    };

    const enqueueTask = () => {
        _firstPaintSnapshotChain = _firstPaintSnapshotChain.then(task).catch(() => {});
    };

    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => enqueueTask(), { timeout: 1200 });
    } else {
        setTimeout(enqueueTask, 0);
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
