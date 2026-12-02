/**
 * Link Validator - Link Validity Verification Module
 *
 * Design Principles:
 * 1. Parallel validation + rate limiting (prevent request overload)
 * 2. Support cancellation (AbortController)
 * 3. Lenient validation strategy (reduce false positives)
 * 4. Use standard mode to avoid CORS issues
 */

const CONFIG = {
    CONCURRENCY: 5,
    TIMEOUT_MS: 8000,
    /** Suspicious status codes (not directly marked invalid, may require login/CF protection) */
    SUSPICIOUS_CODES: new Set([401, 403, 405, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]),
    INVALID_CODES: new Set([404, 410, 451])
};

export const ValidationStatus = {
    PENDING: 'pending',
    VALID: 'valid',
    SUSPICIOUS: 'suspicious',
    INVALID: 'invalid'
};

class LinkValidator {
    constructor() {
        /** @type {AbortController|null} */
        this._abortController = null;

        /** @type {boolean} */
        this._isValidating = false;
    }

    /**
     * Batch validate links
     * @param {Array<{url: string, [key: string]: any}>} items - Items to validate
     * @param {(progress: {current: number, total: number, valid: number, suspicious: number, invalid: number}) => void} onProgress - Progress callback
     * @returns {Promise<Map<string, string>>} URL -> ValidationStatus mapping
     */
    async validateBatch(items, onProgress) {
        if (!items || items.length === 0) {
            onProgress?.({ current: 0, total: 0, valid: 0, suspicious: 0, invalid: 0 });
            return new Map();
        }

        if (!navigator.onLine) {
            console.warn('[LinkValidator] Offline, skipping validation');
            onProgress?.({
                current: items.length,
                total: items.length,
                valid: 0,
                suspicious: 0,
                invalid: 0
            });
            return new Map();
        }

        if (this._isValidating) {
            console.warn('[LinkValidator] Already validating, please wait or abort first');
            return new Map();
        }

        this._isValidating = true;
        this._abortController = new AbortController();
        const signal = this._abortController.signal;

        const results = new Map();
        const queue = [...items];
        let current = 0;
        let valid = 0;
        let suspicious = 0;
        let invalid = 0;
        const total = items.length;

        onProgress?.({ current: 0, total, valid: 0, suspicious: 0, invalid: 0 });

        try {
            const workers = Array(CONFIG.CONCURRENCY)
                .fill(null)
                .map(async () => {
                    while (queue.length > 0 && !signal.aborted) {
                        const item = queue.shift();
                        if (!item) break;

                        const status = await this._validateOne(item.url, signal);
                        results.set(item.url, status);

                        current++;
                        if (status === ValidationStatus.VALID) valid++;
                        else if (status === ValidationStatus.SUSPICIOUS) suspicious++;
                        else if (status === ValidationStatus.INVALID) invalid++;

                        onProgress?.({ current, total, valid, suspicious, invalid });
                    }
                });

            await Promise.all(workers);
        } finally {
            this._isValidating = false;
            this._abortController = null;
        }

        return results;
    }

    async _validateOne(url, signal) {
        if (!url || typeof url !== 'string') {
            return ValidationStatus.INVALID;
        }

        // Return Pending if network disconnects during runtime so it is not counted as Valid/Invalid
        if (!navigator.onLine) {
            return ValidationStatus.PENDING;
        }

        try {
            const parsed = new URL(url);
            if (!['http:', 'https:'].includes(parsed.protocol)) {
                return ValidationStatus.SUSPICIOUS;
            }
        } catch {
            return ValidationStatus.INVALID;
        }

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), CONFIG.TIMEOUT_MS);

            const abortHandler = () => controller.abort();
            signal?.addEventListener('abort', abortHandler);

            try {
                // Extension host_permissions allow cross-origin HEAD requests without CORS blocks.
                const response = await fetch(url, {
                    method: 'HEAD',
                    signal: controller.signal,
                    redirect: 'follow',
                    cache: 'no-store'
                });

                if (response.ok) {
                    return ValidationStatus.VALID;
                }

                if (CONFIG.SUSPICIOUS_CODES.has(response.status)) {
                    return ValidationStatus.SUSPICIOUS;
                }

                if (CONFIG.INVALID_CODES.has(response.status)) {
                    return ValidationStatus.INVALID;
                }

                if (response.status >= 400 && response.status < 500) {
                    return ValidationStatus.INVALID;
                }

                return ValidationStatus.SUSPICIOUS;
            } finally {
                clearTimeout(timeoutId);
                signal?.removeEventListener('abort', abortHandler);
            }
        } catch (error) {
            if (error.name === 'AbortError') {
                if (signal?.aborted) {
                    return ValidationStatus.PENDING;
                }
                return ValidationStatus.SUSPICIOUS;
            }

            if (error.name === 'TypeError' || error.message?.includes('Failed to fetch')) {
                return ValidationStatus.INVALID;
            }

            return ValidationStatus.INVALID;
        }
    }

    abort() {
        if (this._abortController) {
            this._abortController.abort();
            this._abortController = null;
        }
        this._isValidating = false;
    }
}

export const linkValidator = new LinkValidator();
