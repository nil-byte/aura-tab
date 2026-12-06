import { CANVAS_MAX_DIMENSION, CANVAS_MAX_AREA } from './types.js';
import { t } from '../../platform/i18n.js';

function hashCode(str) {
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
}

export function generateFileId(file) {
    const timestamp = Date.now();
    const random = Math.random().toString(36).slice(2, 8);
    const base = `${file.size}-${file.name}-${file.lastModified}-${timestamp}-${random}`;
    return hashCode(base);
}

const ALLOWED_IMAGE_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/avif',
    'image/gif',
    'image/bmp'
]);

export function isImageFile(input) {
    const type = typeof input === 'string' ? input : input.type;
    return ALLOWED_IMAGE_TYPES.has(type);
}

export function detectBackgroundSize() {
    // Always use 'full' version for final display.
    // The 'small' version (640x360, 60% quality) is too low-res for background display
    // and is only intended for progressive loading previews.
    // Previous logic caused some devices (screen width <= 1920 with DPI=1) to use small
    // as the final version, resulting in blurry backgrounds.
    return 'full';
}

function calculateSafeCanvasSize(width, height, maxHeight, maxWidth) {
    let w = width,
        h = height;
    if (h > maxHeight) {
        const ratio = maxHeight / h;
        h = maxHeight;
        w = Math.round(w * ratio);
    }
    if (w > maxWidth) {
        const ratio = maxWidth / w;
        w = maxWidth;
        h = Math.round(h * ratio);
    }
    if (w > CANVAS_MAX_DIMENSION) {
        const ratio = CANVAS_MAX_DIMENSION / w;
        w = CANVAS_MAX_DIMENSION;
        h = Math.round(h * ratio);
    }
    if (h > CANVAS_MAX_DIMENSION) {
        const ratio = CANVAS_MAX_DIMENSION / h;
        h = CANVAS_MAX_DIMENSION;
        w = Math.round(w * ratio);
    }
    const area = w * h;
    if (area > CANVAS_MAX_AREA) {
        const ratio = Math.sqrt(CANVAS_MAX_AREA / area);
        w = Math.floor(w * ratio);
        h = Math.floor(h * ratio);
    }
    return { width: Math.max(1, w), height: Math.max(1, h) };
}

export async function compressImage(objectUrl, options = {}) {
    const { maxHeight = 1440, maxWidth = 2560, quality = 0.85 } = options;
    return new Promise((resolve, reject) => {
        const img = new Image();
        const cleanup = () => {
            img.onload = null;
            img.onerror = null;
        };
        img.onload = () => {
            cleanup();
            try {
                const { width, height } = calculateSafeCanvasSize(
                    img.width,
                    img.height,
                    maxHeight,
                    maxWidth
                );
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    reject(new Error(t('imageCanvasError')));
                    return;
                }
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(img, 0, 0, width, height);
                canvas.toBlob(
                    (blob) => (blob ? resolve(blob) : reject(new Error(t('imageCompressFailed')))),
                    'image/jpeg',
                    quality
                );
            } catch (error) {
                reject(error);
            }
        };
        img.onerror = () => {
            cleanup();
            reject(new Error(t('imageLoadFailed')));
        };
        img.src = objectUrl;
    });
}

export function preloadImage(url, timeout = 45000) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.decoding = 'async';
        let timer = null,
            settled = false;
        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            img.onload = null;
            img.onerror = null;
        };
        const settle = (fn) => {
            if (settled) return;
            settled = true;
            cleanup();
            fn();
        };
        timer = setTimeout(
            () =>
                settle(() => {
                    img.src = '';
                    reject(new Error(t('imageTimeout')));
                }),
            timeout
        );
        img.onload = async () => {
            try {
                if (typeof img.decode === 'function') await img.decode();
            } catch {}
            settle(() => resolve(img));
        };
        img.onerror = () => settle(() => reject(new Error(t('imageLoadFailed'))));
        img.src = url;
    });
}
