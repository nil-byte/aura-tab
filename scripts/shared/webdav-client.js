import {
    discardResponseBody,
    fetchAndReadWithTimeout,
    fetchWithRetry,
    fetchWithTimeout
} from './net.js';

const MAX_LIST_BYTES = 8 * 1024 * 1024;
// Same limit as the local ZIP restore path.
const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;

async function readBoundedBody(response, limit) {
    if (Number(response.headers.get('content-length')) > limit) {
        discardResponseBody(response);
        return null;
    }
    if (!response.body) {
        const blob = await response.blob();
        return blob.size <= limit ? blob : null;
    }

    let bytes = 0;
    const tooLarge = new Error('WebDAV response body too large');
    const limitedBody = response.body.pipeThrough(
        new TransformStream({
            transform(chunk, controller) {
                bytes += chunk.byteLength;
                if (bytes > limit) throw tooLarge;
                controller.enqueue(chunk);
            }
        })
    );
    try {
        // Let the browser collect the bounded stream into a Blob instead of retaining a JS
        // array of all chunks and then copying it for large backups.
        return await new Response(limitedBody, {
            headers: { 'content-type': response.headers.get('content-type') || '' }
        }).blob();
    } catch (error) {
        if (error === tooLarge) return null;
        throw error;
    }
}

function appendPath(baseUrl, path) {
    const url = new URL(baseUrl);
    url.pathname = url.pathname.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
    url.hash = '';
    return url.href;
}

function canonicalCollectionUrl(requestUrl, response) {
    const url = new URL(response.url || requestUrl);
    if (url.origin !== new URL(requestUrl).origin || url.username || url.password) {
        throw new Error('Unexpected WebDAV origin');
    }
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url.href;
}

function davChildren(parent, name) {
    return Array.from(parent.children).filter(
        (element) =>
            element.localName === name && (element.namespaceURI === 'DAV:' || !element.namespaceURI)
    );
}

function parseMultiStatus(text) {
    const root = new DOMParser().parseFromString(text, 'application/xml').documentElement;
    if (root?.localName !== 'multistatus' || (root.namespaceURI && root.namespaceURI !== 'DAV:')) {
        throw new Error('Invalid WebDAV listing');
    }
    return root;
}

function successfulDavStatus(parent) {
    const status = davChildren(parent, 'status')[0]?.textContent;
    return !status || /^HTTP\/\S+\s+2\d\d(?:\s|$)/.test(status.trim());
}

export class WebDAVClient {
    constructor({ baseUrl, username, password, remoteDir = 'AuraTabBackups' }) {
        const url = new URL(baseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
            throw new Error('Invalid WebDAV URL');
        }
        this.baseUrl = url.href;
        this.username = username;
        this.password = password;
        this.remoteDir = this._sanitizeRemoteDir(remoteDir);
        this.collectionUrl = appendPath(this.baseUrl, this.remoteDir + '/');
    }

    async testConnection() {
        try {
            const url = appendPath(this.baseUrl, '/');
            const { collection, status } = await this._probeCollection(url);

            if (collection) {
                return { success: true };
            }

            if (status === 401) {
                return { success: false, message: 'auth_failed' };
            }

            if (status === 404) {
                return { success: false, message: 'not_found' };
            }

            return { success: false, message: `http_${status}` };
        } catch (error) {
            console.error('[WebDAVClient] testConnection error:', error);
            return {
                success: false,
                message: error.name === 'AbortError' ? 'timeout' : 'network_error'
            };
        }
    }

    async ensureDir() {
        const parts = this.remoteDir.split('/');
        if (parts.length > 1) {
            const existing = await this._checkDirExists(this.collectionUrl);
            if (existing) {
                this.collectionUrl = existing;
                return true;
            }
        }

        let parent = appendPath(this.baseUrl, '/');
        for (const part of parts) {
            const url = appendPath(parent, part + '/');
            const collection = await this._checkDirExists(url);
            parent = collection || (await this._createDir(url));
            if (!parent) return false;
        }
        this.collectionUrl = parent;
        return true;
    }

    async putFile(filename, blob) {
        try {
            const url = this._fileUrl(filename);
            const response = await fetchWithRetry(
                url,
                {
                    method: 'PUT',
                    redirect: 'error',
                    headers: {
                        ...this._buildHeaders(),
                        'If-None-Match': '*',
                        'Content-Type': blob.type || 'application/octet-stream'
                    },
                    body: blob
                },
                {
                    timeoutMs: 1800000, // 30 min timeout: supports 2GB backup upload on slow network (~1MB/s)
                    retryCount: 2,
                    retryDelayMs: 1000
                }
            );

            discardResponseBody(response);
            return response.status === 201 || response.status === 204 || response.status === 200;
        } catch (error) {
            console.error('[WebDAVClient] putFile error:', error);
            return false;
        }
    }

    async getFile(filename) {
        try {
            const url = this._fileUrl(filename);
            let zipBlob = null;
            const response = await fetchWithRetry(
                url,
                {
                    method: 'GET',
                    headers: this._buildHeaders()
                },
                {
                    timeoutMs: 1800000, // 30 min timeout: supports 2GB backup download on slow network (~1MB/s)
                    retryCount: 2,
                    retryDelayMs: 1000,
                    fetchAttempt: (requestUrl, options, timeoutMs) =>
                        fetchAndReadWithTimeout(requestUrl, options, timeoutMs, async (res) => {
                            if (res.ok) {
                                if (res.url && new URL(res.url).origin !== new URL(url).origin) {
                                    discardResponseBody(res);
                                    throw new Error('Unexpected WebDAV origin');
                                }
                                zipBlob = await readBoundedBody(res, MAX_ZIP_BYTES);
                            } else {
                                discardResponseBody(res);
                            }
                            return res;
                        })
                }
            );

            if (!response.ok) {
                console.error(`[WebDAVClient] getFile failed: ${response.status}`);
                return null;
            }

            if (!zipBlob) console.error('[WebDAVClient] Backup response exceeds the restore limit');
            return zipBlob;
        } catch (error) {
            console.error('[WebDAVClient] getFile error:', error);
            return null;
        }
    }

    /** @param {{ signal?: AbortSignal }} [options] */
    async listFiles({ signal } = {}) {
        const url = this.collectionUrl;
        return fetchAndReadWithTimeout(
            url,
            {
                method: 'PROPFIND',
                signal,
                headers: {
                    ...this._buildHeaders(),
                    Depth: '1',
                    'Content-Type': 'application/xml; charset=utf-8'
                },
                body: `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:">
  <D:prop>
    <D:getlastmodified/>
    <D:getcontentlength/>
    <D:resourcetype/>
  </D:prop>
</D:propfind>`
            },
            30000,
            async (response) => {
                if (response.status !== 207 && response.status !== 200) {
                    discardResponseBody(response);
                    throw new Error(`HTTP ${response.status}`);
                }
                let collection;
                try {
                    collection = canonicalCollectionUrl(url, response);
                } catch (error) {
                    discardResponseBody(response);
                    throw error;
                }
                const blob = await readBoundedBody(response, MAX_LIST_BYTES);
                if (!blob) throw new Error('Directory listing too large');
                const files = this._parseListResponse(await blob.text(), collection);
                this.collectionUrl = collection;
                return files;
            }
        );
    }

    async deleteFile(filename) {
        try {
            const url = this._fileUrl(filename);
            const response = await fetchWithTimeout(
                url,
                {
                    method: 'DELETE',
                    redirect: 'error',
                    headers: this._buildHeaders()
                },
                30000
            );

            discardResponseBody(response);
            return response.status === 204 || response.status === 200;
        } catch (error) {
            console.error('[WebDAVClient] deleteFile error:', error);
            return false;
        }
    }

    _buildHeaders() {
        return {
            Authorization: this._buildAuthHeader()
        };
    }

    _buildAuthHeader() {
        const cacheKey = `${this.username}\0${this.password}`;
        if (this._authHeaderCacheKey === cacheKey && this._authHeader) {
            return this._authHeader;
        }
        const credentials = `${this.username}:${this.password}`;
        const encoder = new TextEncoder();
        const bytes = encoder.encode(credentials);
        const binaryString = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
        const base64 = btoa(binaryString);
        this._authHeaderCacheKey = cacheKey;
        this._authHeader = `Basic ${base64}`;
        return this._authHeader;
    }

    _fileUrl(filename) {
        if (!filename || filename === '.' || filename === '..' || /[/\\]/.test(filename)) {
            throw new Error('Invalid WebDAV filename');
        }
        return appendPath(this.collectionUrl, encodeURIComponent(filename));
    }

    _sanitizeRemoteDir(dir) {
        if (!dir || typeof dir !== 'string') {
            return 'AuraTabBackups';
        }

        return (
            dir
                .trim()
                .split('/')
                .filter((part) => part && part !== '.' && part !== '..')
                .map(encodeURIComponent)
                .join('/') || 'AuraTabBackups'
        );
    }

    async _probeCollection(url) {
        return fetchAndReadWithTimeout(
            url,
            {
                method: 'PROPFIND',
                headers: { ...this._buildHeaders(), Depth: '0' }
            },
            10000,
            async (response) => {
                const { status } = response;
                if (status === 200) {
                    // A login page after a redirect may also be HTTP 200.
                    const blob = await readBoundedBody(response, MAX_LIST_BYTES);
                    if (!blob) throw new Error('Directory response too large');
                    parseMultiStatus(await blob.text());
                } else {
                    discardResponseBody(response);
                }
                return {
                    status,
                    collection:
                        status === 207 || status === 200
                            ? canonicalCollectionUrl(url, response)
                            : null
                };
            }
        );
    }

    async _checkDirExists(url) {
        try {
            return (await this._probeCollection(url)).collection;
        } catch {
            return null;
        }
    }

    async _createDir(url) {
        try {
            const response = await fetchWithTimeout(
                url,
                {
                    method: 'MKCOL',
                    redirect: 'error',
                    headers: this._buildHeaders()
                },
                10000
            );

            discardResponseBody(response);
            if (response.status === 201) return url;
            // Some servers return 405 if another client has just created this collection.
            if (response.status === 405) return this._checkDirExists(url);
            return null;
        } catch (error) {
            console.error('[WebDAVClient] _createDir error:', error);
            return null;
        }
    }

    _parseListResponse(xmlText, collectionUrl = this.collectionUrl) {
        const root = parseMultiStatus(xmlText);
        const collection = new URL(collectionUrl);
        const collectionPath = decodeURI(collection.pathname);
        const files = [];
        const seen = new Set();
        for (const response of davChildren(root, 'response')) {
            if (!successfulDavStatus(response)) continue;
            const href = davChildren(response, 'href')[0]?.textContent?.trim();
            if (!href) continue;
            const propstats = davChildren(response, 'propstat');
            const props = propstats.length
                ? propstats
                      .filter(successfulDavStatus)
                      .flatMap((propstat) => davChildren(propstat, 'prop'))
                : [response];
            const get = (name) => props.flatMap((prop) => davChildren(prop, name))[0];
            const resourceType = get('resourcetype');
            if (resourceType && davChildren(resourceType, 'collection').length) continue;
            try {
                const member = new URL(href, collection);
                const split = member.pathname.lastIndexOf('/') + 1;
                if (
                    member.origin !== collection.origin ||
                    decodeURI(member.pathname.slice(0, split)) !== collectionPath
                )
                    continue;
                const filename = decodeURIComponent(member.pathname.slice(split));
                if (
                    !filename.toLowerCase().endsWith('.zip') ||
                    /[/\\]/.test(filename) ||
                    seen.has(filename)
                )
                    continue;
                seen.add(filename);
                const size = Number(get('getcontentlength')?.textContent);
                files.push({
                    filename,
                    href: member.href,
                    lastModified: get('getlastmodified')?.textContent || '',
                    contentLength: Number.isSafeInteger(size) && size > 0 ? size : 0
                });
            } catch {
                // Skip invalid hrefs without losing the rest of the collection.
            }
        }
        return files.sort(
            (a, b) => (Date.parse(b.lastModified) || 0) - (Date.parse(a.lastModified) || 0)
        );
    }
}

export function generateBackupFilename() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');

    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;

    return `aura-backup_${date}_${time}_${globalThis.crypto.randomUUID().slice(0, 8)}.zip`;
}

export function formatFileSize(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export function formatDateTime(dateString) {
    try {
        const date = new Date(dateString);
        if (isNaN(date.getTime())) return '—';

        const pad = (n) => String(n).padStart(2, '0');
        return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    } catch {
        return '—';
    }
}
