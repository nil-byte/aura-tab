function createCombinedSignal(externalSignal, internalSignal) {
    if (!externalSignal) {
        return { signal: internalSignal, cleanup: null };
    }
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
        return {
            signal: AbortSignal.any([externalSignal, internalSignal]),
            cleanup: null
        };
    }

    const combined = new AbortController();
    const abortFrom = (source) => {
        if (!combined.signal.aborted) {
            combined.abort(source?.reason);
        }
    };

    if (externalSignal.aborted) {
        abortFrom(externalSignal);
        return { signal: combined.signal, cleanup: null };
    }
    if (internalSignal.aborted) {
        abortFrom(internalSignal);
        return { signal: combined.signal, cleanup: null };
    }

    const onExternalAbort = () => abortFrom(externalSignal);
    const onInternalAbort = () => abortFrom(internalSignal);
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    internalSignal.addEventListener('abort', onInternalAbort, { once: true });

    return {
        signal: combined.signal,
        cleanup: () => {
            externalSignal.removeEventListener('abort', onExternalAbort);
            internalSignal.removeEventListener('abort', onInternalAbort);
        }
    };
}

/**
 * @template T
 * @param {Promise<T> | T} promise
 * @param {number} timeoutMs
 * @param {{ onTimeout?: (() => void) | null }} [options]
 */
export function runWithTimeout(promise, timeoutMs, options = {}) {
    const { onTimeout } = options || {};
    const TIMEOUT_SIGNAL = Symbol('timeout');

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return Promise.resolve(promise).then((result) => ({
            timedOut: false,
            result
        }));
    }

    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
            if (typeof onTimeout === 'function') {
                try {
                    onTimeout();
                } catch {}
            }
            resolve(TIMEOUT_SIGNAL);
        }, timeoutMs);
    });

    return Promise.race([promise, timeoutPromise])
        .then((result) => ({
            timedOut: result === TIMEOUT_SIGNAL,
            result: result === TIMEOUT_SIGNAL ? null : result
        }))
        .finally(() => {
            if (timer) {
                clearTimeout(timer);
            }
        });
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const { signal, cleanup } = createCombinedSignal(options?.signal, controller.signal);
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...options, signal });
        return res;
    } finally {
        clearTimeout(timeoutId);
        cleanup?.();
    }
}

export function discardResponseBody(response) {
    // An unread body can keep downloading after response headers have settled the fetch.
    if (response.body && !response.body.locked) {
        void response.body.cancel().catch(() => {});
    }
}

/**
 * Keep the fetch signal and timeout attached until the caller finishes reading the body.
 * @template T
 * @param {string | URL} url
 * @param {RequestInit} options
 * @param {number} timeoutMs
 * @param {(response: Response) => Promise<T>} readResponse
 * @returns {Promise<T>}
 */
export async function fetchAndReadWithTimeout(url, options, timeoutMs, readResponse) {
    const controller = new AbortController();
    const { signal, cleanup } = createCombinedSignal(options?.signal, controller.signal);
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { ...options, signal });
        if (signal.aborted) {
            discardResponseBody(response);
            throw signal.reason;
        }
        return await readResponse(response);
    } finally {
        clearTimeout(timeoutId);
        cleanup?.();
    }
}

export async function fetchBlobWithTimeout(url, options = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const { signal, cleanup } = createCombinedSignal(options?.signal, controller.signal);
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { ...options, signal });
        const contentType = response.headers?.get?.('content-type') || '';
        if (!response.ok) {
            discardResponseBody(response);
            return { ok: false, status: response.status, contentType, blob: null };
        }
        const blob = await response.blob();
        return { ok: true, status: response.status, contentType, blob };
    } finally {
        clearTimeout(timeoutId);
        cleanup?.();
    }
}

export async function fetchWithRetry(
    url,
    options = {},
    {
        timeoutMs = 8000,
        retryCount = 2,
        retryDelayMs = 400,
        shouldRetry = (res) => res.status >= 500,
        fetchAttempt = fetchWithTimeout
    } = {}
) {
    const externalSignal = options?.signal;
    if (externalSignal?.aborted) {
        throw externalSignal.reason || new DOMException('Aborted', 'AbortError');
    }

    let lastError = null;
    let timeoutRetries = 0;

    for (let attempt = 0; attempt <= retryCount; attempt++) {
        if (externalSignal?.aborted) {
            throw externalSignal.reason || new DOMException('Aborted', 'AbortError');
        }
        try {
            const res = await fetchAttempt(url, options, timeoutMs);
            if (!shouldRetry(res)) return res;
            discardResponseBody(res);
            lastError = new Error(`HTTP ${res.status}`);
        } catch (err) {
            lastError = err;
            if (externalSignal?.aborted) {
                throw err;
            }
            if (err?.name === 'AbortError') {
                if (timeoutRetries >= 1) {
                    break;
                }
                timeoutRetries += 1;
            }
        }
        if (attempt < retryCount) {
            await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
        }
    }
    throw lastError || new Error('Network request failed');
}
