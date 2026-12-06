import { runWithTimeout } from '../../shared/net.js';
import { clamp } from '../../shared/text.js';
import { blobUrlManager } from './blob-url-manager.js';
import { getCachedObjectUrl } from './image-cache.js';

function rgbToHex(r, g, b) {
    return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

export function getAverageColor(img) {
    try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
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
        return rgbToHex(r, g, b);
    } catch {
        return null;
    }
}

function coverPositionFraction(value, start, end) {
    if (value === 'center') return 0.5;
    if (value === start) return 0;
    if (value === end) return 1;
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(value)) return NaN;
    const percent = parseFloat(value);
    return percent <= 100 ? percent / 100 : NaN;
}

/** @typedef {{size?: string, position?: string, width?: number, height?: number}} ZoneGeometry */

/** @param {ZoneGeometry} [geometry] */
function getCoverSampleRect(img, geometry) {
    const { size, position, width, height } = geometry || {};
    const imageWidth = img.naturalWidth || img.width;
    const imageHeight = img.naturalHeight || img.height;
    if (
        size !== 'cover' ||
        ![width, height, imageWidth, imageHeight].every((n) => Number.isFinite(n) && n > 0)
    ) {
        return null;
    }

    // Wallpaper positions are expressed as x/y percentages or the centered default.
    const parts = (position || 'center').trim().split(/\s+/);
    if (parts.length > 2) return null;
    const [x, y = 'center'] = parts;
    const xFraction = coverPositionFraction(x, 'left', 'right');
    const yFraction = coverPositionFraction(y, 'top', 'bottom');
    if (!Number.isFinite(xFraction) || !Number.isFinite(yFraction)) return null;

    const scale = Math.max(width / imageWidth, height / imageHeight);
    const visibleWidth = Math.min(imageWidth, width / scale);
    const visibleHeight = Math.min(imageHeight, height / scale);
    return [
        (imageWidth - visibleWidth) * xFraction,
        (imageHeight - visibleHeight) * yFraction,
        visibleWidth,
        visibleHeight
    ];
}

/**
 * Sample average colors across 3 horizontal zones + overall image
 * in a single 12x12 canvas readback. With measurable cover geometry, sample
 * the visible portion of the image instead of the full source:
 * - top: rows 0..2 (top corner buttons / top Dock)
 * - center: rows 4..7 (clock / date / search bar)
 * - bottom: rows 9..11 (bottom Dock / photo-info corner)
 * @param {ZoneGeometry} [geometry]
 */
export function getZoneColors(img, geometry) {
    try {
        if (!img) return null;
        const size = 12;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        canvas.width = size;
        canvas.height = size;
        const rect = getCoverSampleRect(img, geometry);
        if (rect) {
            const [x, y, width, height] = rect;
            ctx.drawImage(img, x, y, width, height, 0, 0, size, size);
        } else {
            ctx.drawImage(img, 0, 0, size, size);
        }
        const data = ctx.getImageData(0, 0, size, size).data;

        const zones = {
            top: { r: 0, g: 0, b: 0, n: 0 },
            center: { r: 0, g: 0, b: 0, n: 0 },
            bottom: { r: 0, g: 0, b: 0, n: 0 },
            overall: { r: 0, g: 0, b: 0, n: 0 }
        };

        for (let y = 0; y < size; y++) {
            const band =
                y < 3 ? zones.top : y >= 9 ? zones.bottom : y >= 4 && y <= 7 ? zones.center : null;
            for (let x = 0; x < size; x++) {
                const idx = (y * size + x) * 4;
                const r = data[idx];
                const g = data[idx + 1];
                const b = data[idx + 2];
                zones.overall.r += r;
                zones.overall.g += g;
                zones.overall.b += b;
                zones.overall.n++;
                if (band) {
                    band.r += r;
                    band.g += g;
                    band.b += b;
                    band.n++;
                }
            }
        }

        const avg = (z) =>
            rgbToHex(Math.round(z.r / z.n), Math.round(z.g / z.n), Math.round(z.b / z.n));
        return {
            top: avg(zones.top),
            center: avg(zones.center),
            bottom: avg(zones.bottom),
            overall: avg(zones.overall)
        };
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
const MAX_ANALYSIS_CACHE_ENTRIES = 64;
const _analysisCache = new Map();

function setAnalysisCache(cacheKey, entry) {
    if (_analysisCache.has(cacheKey)) {
        _analysisCache.delete(cacheKey);
    } else if (_analysisCache.size >= MAX_ANALYSIS_CACHE_ENTRIES) {
        const oldestKey = _analysisCache.keys().next().value;
        if (oldestKey !== undefined) {
            _analysisCache.delete(oldestKey);
        }
    }
    _analysisCache.set(cacheKey, entry);
}

function toPercent(value) {
    return `${value.toFixed(2)}%`;
}

function createCacheKey(url, targetAspect) {
    const aspectBucket =
        Number.isFinite(targetAspect) && targetAspect > 0 ? targetAspect.toFixed(3) : '1.000';
    return `${url}::${aspectBucket}`;
}

function loadImage(url, timeoutMs = ANALYSIS_TIMEOUT_MS, signal = null) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('crop-image-aborted'));
            return;
        }

        const img = new Image();
        let timer = null;
        let settled = false;
        let abortHandler = null;

        const cleanup = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            if (signal && abortHandler) {
                signal.removeEventListener('abort', abortHandler);
                abortHandler = null;
            }
            img.onload = null;
            img.onerror = null;
        };

        const cancelNetworkLoad = () => {
            try {
                img.src = '';
            } catch {}
        };

        const settle = (handler) => {
            if (settled) return;
            settled = true;
            cleanup();
            handler();
        };

        timer = setTimeout(() => {
            settle(() => {
                cancelNetworkLoad();
                reject(new Error('crop-image-timeout'));
            });
        }, timeoutMs);

        if (signal) {
            abortHandler = () => {
                settle(() => {
                    cancelNetworkLoad();
                    reject(new Error('crop-image-aborted'));
                });
            };
            signal.addEventListener('abort', abortHandler, { once: true });
        }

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

export function computeCoverPosition(focalPoint, imageWidth, imageHeight, targetAspect) {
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

async function analyzeImageForCrop(url, targetAspect, { signal = null } = {}) {
    let img;
    if (/^https?:\/\//i.test(url)) {
        const cropScope = `smartcrop-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const cachedUrl = await getCachedObjectUrl(url, cropScope).catch(() => null);
        if (cachedUrl) {
            try {
                img = await loadImage(cachedUrl, ANALYSIS_TIMEOUT_MS, signal);
            } catch {
                // A cache hit is not proof that the contents can be decoded.
            } finally {
                blobUrlManager.releaseScope(cropScope);
            }
        }
    }
    if (signal?.aborted) {
        throw new Error('crop-image-aborted');
    }
    img ??= await loadImage(url, ANALYSIS_TIMEOUT_MS, signal);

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

export async function analyzeCropForBackground(url, targetAspect, options = {}) {
    if (!url || typeof url !== 'string') {
        return null;
    }

    const externalSignal = options?.signal || null;
    const cacheKey = createCacheKey(url, targetAspect);
    const cached = _analysisCache.get(cacheKey);
    // A caller's short prepare deadline must not cancel another caller's analysis.
    if (
        !externalSignal?.aborted &&
        cached &&
        (!cached.signal || cached.signal === externalSignal)
    ) {
        setAnalysisCache(cacheKey, cached);
        return cached.task;
    }

    const fallback = {
        focalPoint: DEFAULT_FOCAL_POINT,
        position: {
            x: '50.00%',
            y: '50.00%',
            size: 'cover'
        }
    };

    if (externalSignal?.aborted) {
        return fallback;
    }

    const internalController = typeof AbortController === 'function' ? new AbortController() : null;
    let combinedSignal = externalSignal || internalController?.signal || null;
    let cleanupSignal = null;
    if (externalSignal && internalController) {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
            combinedSignal = AbortSignal.any([externalSignal, internalController.signal]);
        } else {
            const onExternalAbort = () => internalController.abort();
            externalSignal.addEventListener('abort', onExternalAbort, { once: true });
            combinedSignal = internalController.signal;
            cleanupSignal = () => externalSignal.removeEventListener('abort', onExternalAbort);
        }
    }

    const entry = { signal: externalSignal, task: null };
    entry.task = runWithTimeout(
        analyzeImageForCrop(url, targetAspect, { signal: combinedSignal }),
        ANALYSIS_TIMEOUT_MS,
        { onTimeout: () => internalController?.abort() }
    )
        .then(({ timedOut, result }) => {
            if (timedOut || !result) {
                if (_analysisCache.get(cacheKey) === entry) {
                    _analysisCache.delete(cacheKey);
                }
                return fallback;
            }
            entry.signal = null;
            return result;
        })
        .catch(() => {
            if (_analysisCache.get(cacheKey) === entry) {
                _analysisCache.delete(cacheKey);
            }
            return fallback;
        })
        .finally(() => {
            cleanupSignal?.();
        });

    setAnalysisCache(cacheKey, entry);
    return entry.task;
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
