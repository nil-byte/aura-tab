class BlobUrlManager {
    constructor() {
        this._urls = new Map();
        this._scopeUrls = new Map();
        this._cleanupInterval = null;
        this._maxAge = 5 * 60 * 1000;
    }

    create(blob, scope = 'default') {
        const url = URL.createObjectURL(blob);
        this._urls.set(url, { scope, refCount: 1, createdAt: Date.now() });
        if (!this._scopeUrls.has(scope)) {
            this._scopeUrls.set(scope, new Set());
        }
        this._scopeUrls.get(scope).add(url);
        this._ensureCleanupRunning();
        return url;
    }

    release(url, force = false) {
        if (!url || !url.startsWith('blob:')) return;
        const entry = this._urls.get(url);
        if (!entry) {
            try {
                URL.revokeObjectURL(url);
            } catch {}
            return;
        }
        entry.refCount--;
        if (force || entry.refCount <= 0) {
            try {
                URL.revokeObjectURL(url);
            } catch {}
            this._urls.delete(url);
            const scopeUrls = this._scopeUrls.get(entry.scope);
            scopeUrls?.delete(url);
            if (scopeUrls?.size === 0) this._scopeUrls.delete(entry.scope);
        }
    }

    releaseScope(scope) {
        const urls = this._scopeUrls.get(scope);
        if (!urls) return;
        for (const url of urls) {
            this.release(url, true);
        }
        this._scopeUrls.delete(scope);
    }

    releaseAll() {
        for (const url of this._urls.keys()) {
            try {
                URL.revokeObjectURL(url);
            } catch {}
        }
        this._urls.clear();
        this._scopeUrls.clear();
        if (this._cleanupInterval) {
            clearInterval(this._cleanupInterval);
            this._cleanupInterval = null;
        }
    }

    get size() {
        return this._urls.size;
    }

    _ensureCleanupRunning() {
        if (this._cleanupInterval) return;
        this._cleanupInterval = setInterval(() => this._cleanup(), 60000);
    }

    _cleanup() {
        const now = Date.now();
        const toRemove = [];
        for (const [url, entry] of this._urls) {
            if (now - entry.createdAt > this._maxAge && entry.refCount <= 0) {
                toRemove.push(url);
            }
        }
        for (const url of toRemove) {
            this.release(url, true);
        }
        if (this._urls.size === 0 && this._cleanupInterval) {
            clearInterval(this._cleanupInterval);
            this._cleanupInterval = null;
        }
    }
}

export const blobUrlManager = new BlobUrlManager();
