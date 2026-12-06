// Shared request budgets for Chrome discovery and Safari's in-page fallback.
export const MAX_FAVICON_MANIFESTS_PER_PAGE = 3;
export const MAX_FAVICON_RESOURCE_BYTES = 512 * 1024;
const FAVICON_DOWNLOAD_TIMEOUT_MS = 3000;

export function getFaviconDocumentBase(doc, pageUrl) {
    const href = doc.querySelector('base[href]')?.getAttribute('href');
    if (!href) return pageUrl;
    try {
        const base = new URL(href, pageUrl);
        if (base.protocol === 'http:' || base.protocol === 'https:') return base.href;
    } catch {}
    return pageUrl;
}

/**
 * Keep the deadline active through the body and bound bytes after any HTTP decompression.
 * @param {string} url
 * @param {{accept: string, contentTypePattern?: RegExp, maxBytes?: number}} options
 */
export async function downloadFaviconResource(
    url,
    { accept, contentTypePattern, maxBytes = MAX_FAVICON_RESOURCE_BYTES }
) {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), FAVICON_DOWNLOAD_TIMEOUT_MS);
    let response;
    let reader;
    let finished = false;
    const cancelRead = () => {
        if (reader) void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', cancelRead, { once: true });
    try {
        response = await fetch(url, {
            method: 'GET',
            credentials: 'omit',
            headers: { Accept: accept },
            signal
        });
        signal.throwIfAborted();
        if (!response.ok) throw new Error(`favicon_resource_fetch_failed:${response.status}`);
        const contentType = response.headers.get('content-type') || '';
        if (contentTypePattern && !contentTypePattern.test(contentType)) {
            throw new Error('favicon_resource_invalid_content_type');
        }
        if (Number(response.headers.get('content-length') || 0) > maxBytes) {
            throw new Error('favicon_resource_too_large');
        }

        const chunks = [];
        let length = 0;
        reader = response.body?.getReader();
        if (reader) {
            while (true) {
                const { done, value } = await reader.read();
                signal.throwIfAborted();
                if (done) break;
                length += value.byteLength;
                if (length > maxBytes) throw new Error('favicon_resource_too_large');
                chunks.push(value);
            }
        }
        finished = true;
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return { bytes, contentType, finalUrl: response.url || url };
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancelRead);
        if (!finished) {
            if (reader) cancelRead();
            else void response?.body?.cancel().catch(() => {});
        }
        reader?.releaseLock();
    }
}
