// Chrome-only favicon proxy for the service worker.
// Uses an offscreen document to parse HTML and decode images when needed.
// Safari fetches favicons in-page instead.

import {
    downloadFaviconResource,
    MAX_FAVICON_MANIFESTS_PER_PAGE
} from '../shared/favicon-resource.js';
import { runWithTimeout } from '../shared/net.js';

const FETCH_ICON_MESSAGE = 'fetchIcon';
const DISCOVER_ICON_MESSAGE = 'discoverIcon';
const OFFSCREEN_PARSE_PAGE_MESSAGE = 'faviconOffscreenParsePage';
const OFFSCREEN_INSPECT_IMAGE_MESSAGE = 'faviconOffscreenInspectImage';
const MAX_HTML_HEAD_CHARS = 64 * 1024;
const MAX_PRIMARY_CANDIDATES = 12;
const DISCOVERY_BATCH_SIZE = 3;
const MAX_CONCURRENT_DISCOVERIES = 4;
// Leave room before Chrome normally suspends an idle worker. A cold worker
// still probes for an existing document if this best-effort timer was lost.
const OFFSCREEN_IDLE_TIMEOUT_MS = 25000;
const OFFSCREEN_MESSAGE_TIMEOUT_MS = 5000;
const BITMAP_DECODE_TIMEOUT_MS = 3000;

let faviconOffscreenPromise = null;
let offscreenIdleTimer = null;
let offscreenClosing = null;
let activeOffscreenRequests = 0;
const inFlightFetches = new Map();
const inFlightDiscoveries = new Map();
let activeDiscoveries = 0;
const discoveryWaiters = [];

/** @returns {Promise<void>} */
function acquireDiscoverySlot() {
    if (activeDiscoveries < MAX_CONCURRENT_DISCOVERIES) {
        activeDiscoveries += 1;
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        discoveryWaiters.push(() => {
            activeDiscoveries += 1;
            resolve(undefined);
        });
    });
}

function releaseDiscoverySlot() {
    activeDiscoveries = Math.max(0, activeDiscoveries - 1);
    const next = discoveryWaiters.shift();
    if (next) next();
}

export function registerFaviconWorker() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        const handler =
            message?.type === FETCH_ICON_MESSAGE
                ? handleFetchIcon(message.url)
                : message?.type === DISCOVER_ICON_MESSAGE
                  ? handleDiscoverIcon(message.url)
                  : null;
        if (!handler) return false;
        handler
            .then((result) => sendResponse(result))
            .catch((error) => sendResponse({ success: false, error: String(error) }));
        return true;
    });
}

/**
 * Proxy icon fetching (bypass CORS restrictions)
 * @param {string} url - Icon URL
 * @returns {Promise<{ success: boolean, data?: number[], contentType?: string, error?: string }>}
 */
async function handleFetchIcon(url) {
    // Validate URL parameter
    if (!url || typeof url !== 'string') {
        return { success: false, error: 'Invalid URL parameter' };
    }

    if (inFlightFetches.has(url)) {
        return inFlightFetches.get(url);
    }

    const task = (async () => {
        // Validate URL format
        let parsedUrl;
        try {
            parsedUrl = new URL(url);

            const isHttp = parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:';
            const isOwnFaviconApi = (() => {
                try {
                    const extId = chrome?.runtime?.id;
                    if (!extId || parsedUrl.protocol !== 'chrome-extension:') return false;
                    if (parsedUrl.hostname !== extId) return false;
                    // Only allow extension's own /_favicon/ endpoint
                    return (
                        parsedUrl.pathname === '/_favicon/' || parsedUrl.pathname === '/_favicon'
                    );
                } catch {
                    return false;
                }
            })();

            if (!isHttp && !isOwnFaviconApi) {
                return { success: false, error: 'Unsupported URL protocol' };
            }
        } catch {
            return { success: false, error: 'Invalid URL format' };
        }

        try {
            const { bytes, contentType } = await downloadFaviconResource(url, {
                accept: 'image/*',
                contentTypePattern: /^image\//i
            });
            return { success: true, data: Array.from(bytes), contentType };
        } catch (error) {
            return { success: false, error: String(error) };
        }
    })().finally(() => {
        inFlightFetches.delete(url);
    });

    inFlightFetches.set(url, task);
    return task;
}

function isHttpUrl(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
        return false;
    }
}

function scheduleOffscreenIdleClose() {
    if (activeOffscreenRequests || offscreenIdleTimer) return;
    offscreenIdleTimer = setTimeout(() => {
        offscreenIdleTimer = null;
        faviconOffscreenPromise = null;
        offscreenClosing = Promise.resolve()
            .then(() => chrome.offscreen?.closeDocument?.())
            .catch(() => {})
            .finally(() => {
                offscreenClosing = null;
            });
    }, OFFSCREEN_IDLE_TIMEOUT_MS);
}

function ensureFaviconOffscreenDocument() {
    if (faviconOffscreenPromise) return faviconOffscreenPromise;
    const opening = (async () => {
        await offscreenClosing;
        if (!chrome.offscreen?.createDocument) throw new Error('Offscreen API unavailable');
        const documentPath = 'favicon-offscreen.html';
        const offscreenUrl = chrome.runtime.getURL(documentPath);
        const contexts = chrome.runtime.getContexts
            ? await chrome.runtime.getContexts({
                  contextTypes: ['OFFSCREEN_DOCUMENT'],
                  documentUrls: [offscreenUrl]
              })
            : await globalThis.clients?.matchAll?.({ includeUncontrolled: true, type: 'window' });
        const exists = chrome.runtime.getContexts
            ? Boolean(contexts?.length)
            : contexts?.some((client) => client.url === offscreenUrl);
        if (!exists) {
            await chrome.offscreen.createDocument({
                url: documentPath,
                reasons: ['DOM_PARSER'],
                justification: 'Parse site-declared favicon metadata and verify image dimensions.'
            });
        }
    })();
    faviconOffscreenPromise = opening;
    return opening;
}

async function sendToFaviconOffscreen(message) {
    clearTimeout(offscreenIdleTimer);
    offscreenIdleTimer = null;
    activeOffscreenRequests += 1;
    try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const opening = ensureFaviconOffscreenDocument();
            try {
                await opening;
                const reply = await runWithTimeout(
                    chrome.runtime.sendMessage(message),
                    OFFSCREEN_MESSAGE_TIMEOUT_MS
                );
                if (reply.timedOut || reply.result == null) {
                    throw new Error('No favicon offscreen response');
                }
                return reply.result;
            } catch (error) {
                if (faviconOffscreenPromise === opening) faviconOffscreenPromise = null;
                if (attempt === 1) throw error;
            }
        }
    } finally {
        activeOffscreenRequests -= 1;
        scheduleOffscreenIdleClose();
    }
}

async function fetchDiscoveryResource(url, accept, contentTypePattern) {
    try {
        return await downloadFaviconResource(url, { accept, contentTypePattern });
    } catch {
        return null;
    }
}

function fallbackCandidates(pageUrl) {
    const page = new URL(pageUrl);
    const hostname = page.hostname.replace(/^www\./i, '');
    const chromeBase = chrome.runtime.getURL('/_favicon/');
    const chrome128 = new URL(chromeBase);
    chrome128.searchParams.set('pageUrl', pageUrl);
    chrome128.searchParams.set('size', '128');
    const chrome64 = new URL(chromeBase);
    chrome64.searchParams.set('pageUrl', pageUrl);
    chrome64.searchParams.set('size', '64');
    return {
        primary: [
            { url: chrome128.toString(), sourceKind: 'chrome', sizeHint: 128, purpose: '' },
            { url: chrome64.toString(), sourceKind: 'chrome', sizeHint: 64, purpose: '' },
            {
                url: `${page.origin}/favicon.ico`,
                sourceKind: 'conventional',
                sizeHint: 0,
                purpose: ''
            },
            {
                url: `${page.origin}/favicon.png`,
                sourceKind: 'conventional',
                sizeHint: 0,
                purpose: ''
            },
            {
                url: `${page.origin}/apple-touch-icon.png`,
                sourceKind: 'conventional',
                sizeHint: 0,
                purpose: ''
            }
        ],
        providers: hostname
            ? [
                  {
                      url: `https://favicon.vemetric.com/${encodeURIComponent(hostname)}?size=128`,
                      sourceKind: 'vemetric',
                      sizeHint: 128,
                      purpose: ''
                  },
                  {
                      url: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=128`,
                      sourceKind: 'google',
                      sizeHint: 128,
                      purpose: ''
                  }
              ]
            : []
    };
}

function scoreIcon(candidate, inspection, contentType) {
    const sourceScores = {
        'html-icon': 55,
        manifest: 50,
        'apple-touch': 42,
        chrome: 38,
        conventional: 25,
        vemetric: 12,
        google: 8
    };
    const type = String(contentType || '').toLowerCase();
    const formatScore = inspection.isSvg
        ? 15
        : type.includes('png') || type.includes('webp')
          ? 10
          : type.includes('icon')
            ? 6
            : 0;
    const purposeScore =
        !candidate.purpose || candidate.purpose.split(/\s+/).includes('any') ? 5 : 2;
    const pixels = Math.max(inspection.width || 0, inspection.height || 0);
    const sizeScore = inspection.isSvg
        ? 25
        : pixels >= 128
          ? 25
          : pixels >= 64
            ? 20
            : pixels >= 32
              ? 10
              : 0;
    return (sourceScores[candidate.sourceKind] || 0) + formatScore + purposeScore + sizeScore;
}

function dedupeCandidates(candidates) {
    const seen = new Set();
    return candidates.filter((candidate) => {
        if (!candidate?.url || seen.has(candidate.url)) return false;
        seen.add(candidate.url);
        return true;
    });
}

async function inspectImageInWorker(bytes, contentType) {
    const isSvg = /image\/svg\+xml/i.test(contentType || '');
    if (!isSvg) {
        if (typeof createImageBitmap === 'function') {
            try {
                const decoded = createImageBitmap(
                    new Blob([bytes], { type: contentType || 'image/png' })
                ).then((bitmap) => {
                    try {
                        const { width, height } = bitmap;
                        return width > 0 && height > 0
                            ? { valid: true, width, height, isSvg: false }
                            : null;
                    } finally {
                        bitmap.close?.();
                    }
                });
                const { result } = await runWithTimeout(decoded, BITMAP_DECODE_TIMEOUT_MS);
                if (result) return result;
            } catch {}
        }
    }

    return sendToFaviconOffscreen({
        type: OFFSCREEN_INSPECT_IMAGE_MESSAGE,
        bytes: Array.from(bytes),
        contentType
    });
}

function sizeHintInWorker(value, href = '', type = '') {
    if (
        (typeof value === 'string' && /\bany\b/i.test(value)) ||
        /svg/i.test(String(type)) ||
        /\.svg(?:\?|$)/i.test(String(href))
    ) {
        return 512;
    }
    if (typeof value !== 'string') return 0;
    return value.split(/\s+/).reduce((largest, token) => {
        const match = /^(\d+)x(\d+)$/i.exec(token);
        return match ? Math.max(largest, Number(match[1]), Number(match[2])) : largest;
    }, 0);
}

function parseManifestInWorker(text, manifestUrl) {
    let manifest;
    try {
        manifest = JSON.parse(String(text || ''));
    } catch {
        return [];
    }
    if (!Array.isArray(manifest?.icons)) return [];
    return manifest.icons.flatMap((icon) => {
        const purpose = typeof icon?.purpose === 'string' ? icon.purpose.toLowerCase() : '';
        if (purpose.split(/\s+/).includes('monochrome')) return [];
        let url = '';
        try {
            const parsed = new URL(icon?.src, manifestUrl);
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                url = parsed.toString();
            }
        } catch {}
        if (!url) return [];
        return [
            {
                url,
                sourceKind: 'manifest',
                sizeHint: sizeHintInWorker(icon?.sizes || '', url, icon?.type || ''),
                purpose
            }
        ];
    });
}

function candidatePriority(candidate) {
    const sourceWeights = {
        'html-icon': 60,
        manifest: 55,
        'apple-touch': 45,
        chrome: 40,
        conventional: 25
    };
    return (sourceWeights[candidate?.sourceKind] || 0) + Math.min(candidate?.sizeHint || 0, 512);
}

async function inspectCandidate(candidate) {
    if (!isHttpUrl(candidate.url) && !candidate.url.startsWith('chrome-extension:')) return null;
    const response = await fetchDiscoveryResource(candidate.url, 'image/*', /^image\//i);
    if (!response) return null;
    // Losing the document during one candidate's decode must not discard its siblings.
    const inspection = await inspectImageInWorker(response.bytes, response.contentType).catch(
        () => null
    );
    if (!inspection?.valid) return null;
    const pixels = Math.max(inspection.width || 0, inspection.height || 0);
    return {
        ...candidate,
        bytes: response.bytes,
        byteLength: response.bytes.byteLength,
        contentType: response.contentType,
        width: inspection.width || 0,
        height: inspection.height || 0,
        isSvg: Boolean(inspection.isSvg),
        score: scoreIcon(candidate, inspection, response.contentType),
        lowResolution: !inspection.isSvg && pixels < 32
    };
}

function chooseBestIcon(results) {
    return (
        results.filter(Boolean).sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            const aAboveTarget = Math.max(a.width, a.height) >= 128 ? 1 : 0;
            const bAboveTarget = Math.max(b.width, b.height) >= 128 ? 1 : 0;
            if (bAboveTarget !== aAboveTarget) return bAboveTarget - aAboveTarget;
            if (a.byteLength !== b.byteLength) return a.byteLength - b.byteLength;
            return a.url.localeCompare(b.url);
        })[0] || null
    );
}

async function runDiscoverIcon(pageUrl) {
    await acquireDiscoverySlot();
    try {
        const page = await fetchDiscoveryResource(
            pageUrl,
            'text/html,application/xhtml+xml',
            /(?:text\/html|application\/xhtml\+xml)/i
        );
        const parsed = page
            ? await sendToFaviconOffscreen({
                  type: OFFSCREEN_PARSE_PAGE_MESSAGE,
                  // Let the HTML parser distinguish markup from a literal </head> in a script or comment.
                  html: new TextDecoder().decode(page.bytes).slice(0, MAX_HTML_HEAD_CHARS),
                  pageUrl: page.finalUrl
              }).catch(() => null)
            : null;

        const manifestUrls = Array.isArray(parsed?.manifests)
            ? [...new Set(parsed.manifests)]
                  .filter(isHttpUrl)
                  .slice(0, MAX_FAVICON_MANIFESTS_PER_PAGE)
            : [];
        const manifestBatches = await Promise.all(
            manifestUrls.map(async (manifestUrl) => {
                const manifest = await fetchDiscoveryResource(
                    manifestUrl,
                    'application/manifest+json,application/json'
                );
                return manifest
                    ? parseManifestInWorker(
                          new TextDecoder().decode(manifest.bytes),
                          manifest.finalUrl
                      )
                    : [];
            })
        );
        const manifestCandidates = manifestBatches.flat();

        const fallback = fallbackCandidates(pageUrl);
        const primary = dedupeCandidates([
            ...(parsed?.candidates || []),
            ...manifestCandidates,
            ...fallback.primary
        ])
            .sort((a, b) => candidatePriority(b) - candidatePriority(a))
            .slice(0, MAX_PRIMARY_CANDIDATES);

        const validHighRes = [];
        const validLowRes = [];

        for (let i = 0; i < primary.length; i += DISCOVERY_BATCH_SIZE) {
            const batch = primary.slice(i, i + DISCOVERY_BATCH_SIZE);
            const batchResults = await Promise.all(batch.map(inspectCandidate));
            for (const result of batchResults) {
                if (!result) continue;
                if (result.lowResolution) {
                    validLowRes.push(result);
                } else {
                    validHighRes.push(result);
                }
            }
            // An uninspected SVG earns the highest possible format and size scores.
            // Keep scanning ties as well, since dimensions and byte length can break them.
            const bestScore = Math.max(...validHighRes.map(({ score }) => score));
            if (
                validHighRes.length > 0 &&
                !primary
                    .slice(i + DISCOVERY_BATCH_SIZE)
                    .some(
                        (candidate) =>
                            scoreIcon(
                                candidate,
                                { isSvg: true, width: 0, height: 0 },
                                'image/svg+xml'
                            ) >= bestScore
                    )
            ) {
                break;
            }
        }

        let candidates = validHighRes;
        if (candidates.length === 0) {
            candidates = (await Promise.all(fallback.providers.map(inspectCandidate))).filter(
                Boolean
            );
        }
        if (candidates.length === 0 && validLowRes.length > 0) {
            candidates = validLowRes;
        }

        const best = chooseBestIcon(candidates);
        if (!best) return { success: false, error: 'No valid favicon found' };
        return {
            success: true,
            data: Array.from(best.bytes),
            contentType: best.contentType,
            meta: {
                sourceKind: best.sourceKind,
                sourceUrl: best.url,
                width: best.width,
                height: best.height,
                score: best.score,
                purpose: best.purpose || '',
                discoveryVersion: 1
            }
        };
    } catch (error) {
        return { success: false, error: String(error) };
    } finally {
        releaseDiscoverySlot();
    }
}

async function handleDiscoverIcon(pageUrl) {
    if (!isHttpUrl(pageUrl)) return { success: false, error: 'Invalid page URL' };
    if (inFlightDiscoveries.has(pageUrl)) {
        return inFlightDiscoveries.get(pageUrl);
    }
    const task = runDiscoverIcon(pageUrl).finally(() => {
        inFlightDiscoveries.delete(pageUrl);
    });
    inFlightDiscoveries.set(pageUrl, task);
    return task;
}
