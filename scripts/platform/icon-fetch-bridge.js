import { browserServices } from './browser-services.js';

function _getOwnFaviconApiPrefixes() {
    try {
        const withSlash = browserServices.runtime.getUrl('/_favicon/');
        const noSlash = withSlash.replace(/\/$/, '');
        return [withSlash, noSlash];
    } catch {
        return [];
    }
}

export function isAllowedIconFetchUrl(url) {
    if (typeof url !== 'string') return false;
    const value = url.trim();
    if (!value) return false;

    if (value.startsWith('blob:') || value.startsWith('data:')) {
        return false;
    }

    try {
        const parsed = new URL(value);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return true;
        }

        const ownPrefixes = _getOwnFaviconApiPrefixes();
        if (ownPrefixes.some((prefix) => value.startsWith(prefix))) {
            return true;
        }

        return false;
    } catch {
        return false;
    }
}

export function normalizeIconBinaryPayload(data) {
    try {
        if (data instanceof ArrayBuffer) {
            return new Uint8Array(data);
        }
        if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
        if (Array.isArray(data)) {
            return Uint8Array.from(data);
        }
    } catch {
        return null;
    }
    return null;
}

export async function fetchIconPayloadViaBackground(url) {
    if (!isAllowedIconFetchUrl(url)) return null;

    try {
        const response = await fetch(url, {
            credentials: 'omit',
            headers: { Accept: 'image/*' }
        });
        if (!response.ok) return null;

        return {
            bytes: new Uint8Array(await response.arrayBuffer()),
            contentType: response.headers.get('content-type') || 'image/png'
        };
    } catch {
        return null;
    }
}

export async function fetchIconBlobViaBackground(url) {
    const payload = await fetchIconPayloadViaBackground(url);
    if (!payload) return null;

    const blob = new Blob([payload.bytes], { type: payload.contentType });
    return blob.size > 0 ? blob : null;
}
