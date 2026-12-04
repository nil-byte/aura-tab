import { runWithTimeout } from '../../shared/net.js';
import { clamp } from '../../shared/text.js';
import { blobUrlManager } from './blob-url-manager.js';
import { getCachedObjectUrl } from './image-cache.js';

export function getAverageColor(img) {
    try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        canvas.width = 10;
        canvas.height = 10;
        ctx.drawImage(img, 0, 0, 10, 10);
        const data = ctx.getImageData(0, 0, 10, 10).data;
        let r = 0,
            g = 0,
            b = 0;
        const total = data.length / 4;
        for (let i = 0; i < data.length; i += 4) {
            r += data[i];
            g += data[i + 1];
            b += data[i + 2];
        }
        r = Math.round(r / total);
        g = Math.round(g / total);
        b = Math.round(b / total);
        return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
    } catch {
        return null;
    }
}

const DEFAULT_FOCAL_POINT = Object.freeze({
    x: 0.5,
    y: 0.5,
    source: 'default'
});
const ANALYSIS_MAX_EDGE = 96;
const ANALYSIS_TIMEOUT_MS = 8000;
const _analysisCache = new Map();

function toPercent(value) {
    return `${value.toFixed(2)}%`;
}

function createCacheKey(url, targetAspect) {
    const aspectBucket =
        Number.isFinite(targetAspect) && targetAspect > 0 ? targetAspect.toFixed(3) : '1.000';
    return `${url}::${aspectBucket}`;
}

function loadImage(url, timeoutMs = ANALYSIS_TIMEOUT_MS) {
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
            settle(() => reject(new Error('crop-image-timeout')));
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
            } catch {
                // decode failure doesn't affect subsequent analysis, continue using loaded image
            }
            settle(() => resolve(img));
        };

        img.onerror = () => {
            settle(() => reject(new Error('crop-image-load-failed')));
        };

        img.src = url;
    });
}

function calculateSaliencyFocalPoint(imageData, width, height) {
    if (!imageData || !imageData.data || width < 3 || height < 3) {
        return DEFAULT_FOCAL_POINT;
    }

    const data = imageData.data;
    const pixelCount = width * height;
    const luminance = new Float32Array(pixelCount);
    const saturation = new Float32Array(pixelCount);

    for (let i = 0; i < pixelCount; i++) {
        const offset = i * 4;
        const r = data[offset] / 255;
        const g = data[offset + 1] / 255;
        const b = data[offset + 2] / 255;

        luminance[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;

        const maxChannel = Math.max(r, g, b);
        const minChannel = Math.min(r, g, b);
        const delta = maxChannel - minChannel;
        saturation[i] = maxChannel === 0 ? 0 : delta / maxChannel;
    }

    let weightedX = 0;
    let weightedY = 0;
    let totalWeight = 0;

    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const idx = y * width + x;

            const gx = Math.abs(luminance[idx + 1] - luminance[idx - 1]);
            const gy = Math.abs(luminance[idx + width] - luminance[idx - width]);

            const edgeScore = gx + gy;
            const colorScore = saturation[idx] * 0.35;
            const score = edgeScore + colorScore;
            if (score <= 0) continue;

            // Blend lightly with center to avoid extreme focal point jumping to edges
            const centerBiasX = 1 - Math.abs(x / (width - 1) - 0.5) * 0.25;
            const centerBiasY = 1 - Math.abs(y / (height - 1) - 0.5) * 0.25;
            const weight = score * centerBiasX * centerBiasY;

            weightedX += x * weight;
            weightedY += y * weight;
            totalWeight += weight;
        }
    }

    if (totalWeight <= 1e-6) {
        return DEFAULT_FOCAL_POINT;
    }

    const x = clamp(weightedX / totalWeight / Math.max(width - 1, 1), 0, 1);
    const y = clamp(weightedY / totalWeight / Math.max(height - 1, 1), 0, 1);

    return { x, y, source: 'smartcrop' };
}

function computeCoverPosition(focalPoint, imageWidth, imageHeight, targetAspect) {
    if (
        !Number.isFinite(imageWidth) ||
        !Number.isFinite(imageHeight) ||
        imageWidth <= 0 ||
        imageHeight <= 0
    ) {
        return {
            x: '50.00%',
            y: '50.00%',
            size: 'cover'
        };
    }

    const imageAspect = imageWidth / imageHeight;
    const viewportAspect =
        Number.isFinite(targetAspect) && targetAspect > 0 ? targetAspect : imageAspect;

    const fx = clamp(focalPoint?.x ?? 0.5, 0, 1);
    const fy = clamp(focalPoint?.y ?? 0.5, 0, 1);

    let xPercent = 50;
    let yPercent = 50;

    // Image is wider: horizontal cropping occurs after cover, adjust x
    if (imageAspect > viewportAspect) {
        const visibleWidth = clamp(viewportAspect / imageAspect, 0, 1);
        const travel = 1 - visibleWidth;
        if (travel > 0) {
            const left = clamp(fx - visibleWidth / 2, 0, travel);
            xPercent = (left / travel) * 100;
        }
    }

    // Image is taller: vertical cropping occurs after cover, adjust y
    if (imageAspect < viewportAspect) {
        const visibleHeight = clamp(imageAspect / viewportAspect, 0, 1);
        const travel = 1 - visibleHeight;
        if (travel > 0) {
            const top = clamp(fy - visibleHeight / 2, 0, travel);
            yPercent = (top / travel) * 100;
        }
    }

    return {
        x: toPercent(xPercent),
        y: toPercent(yPercent),
        size: 'cover'
    };
}

async function analyzeImageForCrop(url, targetAspect) {
    let img;
    if (/^https?:\/\//i.test(url)) {
        const cropScope = `smartcrop-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const cachedUrl = await getCachedObjectUrl(url, cropScope).catch(() => null);
        if (cachedUrl) {
            try {
                img = await loadImage(cachedUrl);
            } catch {
                // A cache hit is not proof that the contents can be decoded.
            } finally {
                blobUrlManager.releaseScope(cropScope);
            }
        }
    }
    img ??= await loadImage(url);

    const originalWidth = img.naturalWidth || img.width || 0;
    const originalHeight = img.naturalHeight || img.height || 0;

    if (originalWidth <= 0 || originalHeight <= 0) {
        return null;
    }

    const scale = Math.min(ANALYSIS_MAX_EDGE / Math.max(originalWidth, originalHeight), 1);
    const canvasWidth = Math.max(1, Math.round(originalWidth * scale));
    const canvasHeight = Math.max(1, Math.round(originalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
        return {
            focalPoint: DEFAULT_FOCAL_POINT,
            position: computeCoverPosition(
                DEFAULT_FOCAL_POINT,
                originalWidth,
                originalHeight,
                targetAspect
            ),
            width: originalWidth,
            height: originalHeight
        };
    }

    ctx.drawImage(img, 0, 0, canvasWidth, canvasHeight);

    let imageData;
    try {
        imageData = ctx.getImageData(0, 0, canvasWidth, canvasHeight);
    } catch {
        return {
            focalPoint: DEFAULT_FOCAL_POINT,
            position: computeCoverPosition(
                DEFAULT_FOCAL_POINT,
                originalWidth,
                originalHeight,
                targetAspect
            ),
            width: originalWidth,
            height: originalHeight
        };
    }

    const focalPoint = calculateSaliencyFocalPoint(imageData, canvasWidth, canvasHeight);

    return {
        focalPoint,
        position: computeCoverPosition(focalPoint, originalWidth, originalHeight, targetAspect),
        width: originalWidth,
        height: originalHeight
    };
}

export async function analyzeCropForBackground(url, targetAspect) {
    if (!url || typeof url !== 'string') {
        return null;
    }

    const cacheKey = createCacheKey(url, targetAspect);
    if (_analysisCache.has(cacheKey)) {
        return _analysisCache.get(cacheKey);
    }

    const fallback = {
        focalPoint: DEFAULT_FOCAL_POINT,
        position: {
            x: '50.00%',
            y: '50.00%',
            size: 'cover'
        }
    };

    const task = runWithTimeout(analyzeImageForCrop(url, targetAspect), ANALYSIS_TIMEOUT_MS)
        .then(({ timedOut, result }) => {
            if (timedOut || !result) {
                return fallback;
            }
            return result;
        })
        .catch(() => fallback);

    _analysisCache.set(cacheKey, task);
    return task;
}

export function clearCropAnalysisCache() {
    _analysisCache.clear();
}

export function getCropFallbackPosition() {
    return {
        x: '50.00%',
        y: '50.00%',
        size: 'cover'
    };
}
