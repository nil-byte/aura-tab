import { getFaviconDocumentBase } from '../shared/favicon-resource.js';

const PARSE_PAGE_MESSAGE = 'faviconOffscreenParsePage';
const INSPECT_IMAGE_MESSAGE = 'faviconOffscreenInspectImage';
const IMAGE_LOAD_DEADLINE_MS = 3000;

function toHttpUrl(value, baseUrl) {
    try {
        const url = new URL(value, baseUrl);
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '';
    } catch {
        return '';
    }
}

function sizeHint(value, href = '', type = '') {
    if (typeof value === 'string' && /\bany\b/i.test(value)) {
        return 512;
    }
    const parsed =
        typeof value === 'string'
            ? value.split(/\s+/).reduce((largest, token) => {
                  const match = /^(\d+)x(\d+)$/i.exec(token);
                  return match ? Math.max(largest, Number(match[1]), Number(match[2])) : largest;
              }, 0)
            : 0;
    if (parsed > 0) return parsed;
    if (/svg/i.test(String(type)) || /\.svg(?:\?|$)/i.test(String(href))) {
        return 512;
    }
    return 0;
}

function parsePage(html, pageUrl) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const baseUrl = getFaviconDocumentBase(doc, pageUrl);
    const candidates = [];
    const manifests = [];
    doc.querySelectorAll('link[href]').forEach((link) => {
        const rels = (link.getAttribute('rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
        const rawHref = link.getAttribute('href');
        const href = toHttpUrl(rawHref, baseUrl);
        if (!href) return;
        if (rels.includes('manifest')) {
            manifests.push(href);
            return;
        }
        const sourceKind = rels.includes('icon')
            ? 'html-icon'
            : rels.includes('apple-touch-icon') || rels.includes('apple-touch-icon-precomposed')
              ? 'apple-touch'
              : '';
        if (!sourceKind) return;
        candidates.push({
            url: href,
            sourceKind,
            sizeHint: sizeHint(
                link.getAttribute('sizes') || '',
                rawHref || href,
                link.getAttribute('type') || ''
            ),
            purpose: ''
        });
    });
    return { candidates, manifests: [...new Set(manifests)] };
}

function parseManifest(text, manifestUrl) {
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
        const url = toHttpUrl(icon?.src, manifestUrl);
        if (!url) return [];
        return [
            {
                url,
                sourceKind: 'manifest',
                sizeHint: sizeHint(icon?.sizes || '', url, icon?.type || ''),
                purpose
            }
        ];
    });
}

export { parseManifest, parsePage, sizeHint };

async function inspectImage(bytes, contentType) {
    try {
        const blob = new Blob([Uint8Array.from(bytes || [])], { type: contentType || 'image/png' });
        const isSvg = /image\/svg\+xml/i.test(blob.type);
        const objectUrl = URL.createObjectURL(blob);
        try {
            const image = new Image();
            let timer;
            try {
                await new Promise((resolve, reject) => {
                    image.onload = resolve;
                    image.onerror = reject;
                    timer = setTimeout(
                        () => reject(new Error('Favicon decode timed out')),
                        IMAGE_LOAD_DEADLINE_MS
                    );
                    image.src = objectUrl;
                });
            } finally {
                clearTimeout(timer);
                image.onload = null;
                image.onerror = null;
            }
            return {
                valid: true,
                width: image.naturalWidth || 0,
                height: image.naturalHeight || 0,
                isSvg
            };
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    } catch {
        return { valid: false, width: 0, height: 0, isSvg: false };
    }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === PARSE_PAGE_MESSAGE) {
        sendResponse(parsePage(message.html, message.pageUrl));
        return false;
    }
    if (message?.type === INSPECT_IMAGE_MESSAGE) {
        inspectImage(message.bytes, message.contentType).then(sendResponse);
        return true;
    }
    return false;
});
