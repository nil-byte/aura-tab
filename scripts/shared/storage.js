/**
 * IDB + extension storage helpers
 */
import { browserServices } from '../platform/browser-services.js';

/**
 * @param {string} dbName
 * @param {number} [version]
 * @param {{
 *   onUpgrade?: (db: IDBDatabase, event: IDBVersionChangeEvent) => void,
 *   onClose?: (db: IDBDatabase) => void,
 *   onVersionChange?: (db: IDBDatabase, event: IDBVersionChangeEvent) => void
 * }} [options]
 */
export function openIdb(dbName, version, { onUpgrade, onClose, onVersionChange } = {}) {
    return new Promise((resolve, reject) => {
        const hasVersion = typeof version === 'number' && Number.isFinite(version) && version > 0;
        const request = hasVersion ? indexedDB.open(dbName, version) : indexedDB.open(dbName);

        request.onerror = () => {
            reject(
                new Error(
                    `Failed to open IndexedDB (${dbName}): ${request.error?.message || 'Unknown error'}`,
                    { cause: request.error }
                )
            );
        };

        request.onupgradeneeded = (event) => {
            const target = /** @type {IDBOpenDBRequest | null} */ (event?.target || request);
            const db = target?.result;
            if (db && typeof onUpgrade === 'function') {
                onUpgrade(db, event);
            }
        };

        request.onsuccess = () => {
            const db = request.result;
            if (db) {
                if (typeof onClose === 'function') {
                    db.onclose = () => onClose(db);
                }
                if (typeof onVersionChange === 'function') {
                    db.onversionchange = (event) => onVersionChange(db, event);
                }
            }
            resolve(db);
        };
    });
}

export function deleteIdb(dbName) {
    return /** @type {Promise<void>} */ (
        new Promise((resolve, reject) => {
            const request = indexedDB.deleteDatabase(dbName);
            request.onsuccess = () => resolve();
            request.onblocked = () => resolve();
            request.onerror = () =>
                reject(request.error || new Error(`Failed to delete IndexedDB (${dbName})`));
        })
    );
}

export async function idbRequest(db, storeName, mode, operation) {
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction(storeName, mode);
            const store = tx.objectStore(storeName);
            const request = operation(store);
            const waitForTxComplete =
                mode === 'readwrite' &&
                typeof IDBTransaction !== 'undefined' &&
                tx instanceof IDBTransaction;

            let settled = false;
            let hasResult = false;
            let resultValue;

            const fail = (message, cause) => {
                if (settled) return;
                settled = true;
                reject(new Error(message, { cause }));
            };

            request.onsuccess = () => {
                resultValue = request.result;
                hasResult = true;
                if (!waitForTxComplete && !settled) {
                    settled = true;
                    resolve(resultValue);
                }
            };
            request.onerror = () =>
                fail(
                    `[IDB] Request failed: ${request.error?.message || 'Unknown error'}`,
                    request.error
                );

            if (waitForTxComplete) {
                tx.oncomplete = () => {
                    if (!settled) {
                        settled = true;
                        resolve(hasResult ? resultValue : request.result);
                    }
                };
                tx.onerror = () =>
                    fail(
                        `[IDB] Transaction failed: ${tx.error?.message || request.error?.message || 'Unknown error'}`,
                        tx.error || request.error
                    );
                tx.onabort = () =>
                    fail(
                        `[IDB] Transaction aborted: ${tx.error?.message || request.error?.message || 'Unknown error'}`,
                        tx.error || request.error
                    );
            }
        } catch (error) {
            reject(new Error(`[IDB] Transaction setup failed: ${error.message}`, { cause: error }));
        }
    });
}

export async function idbBatch(db, storeName, operations) {
    return /** @type {Promise<void>} */ (
        new Promise((resolve, reject) => {
            try {
                const tx = db.transaction(storeName, 'readwrite');
                const store = tx.objectStore(storeName);

                tx.oncomplete = () => resolve();
                tx.onerror = () =>
                    reject(
                        new Error(`[IDB] Batch failed: ${tx.error?.message || 'Unknown error'}`, {
                            cause: tx.error
                        })
                    );
                tx.onabort = () =>
                    reject(
                        new Error(`[IDB] Batch aborted: ${tx.error?.message || 'Unknown error'}`, {
                            cause: tx.error
                        })
                    );

                operations(store);
            } catch (error) {
                reject(new Error(`[IDB] Batch setup failed: ${error.message}`, { cause: error }));
            }
        })
    );
}

export async function idbCursorAll(db, storeName, getCursor) {
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            const request = getCursor ? getCursor(store) : store.openCursor();

            const results = [];

            request.onsuccess = (event) => {
                const cursor = event.target.result;

                if (cursor) {
                    results.push(cursor.value);
                    cursor.continue();
                } else {
                    resolve(results);
                }
            };

            request.onerror = () =>
                reject(
                    new Error(
                        `[IDB] Cursor iteration failed: ${request.error?.message || 'Unknown error'}`,
                        { cause: request.error }
                    )
                );
        } catch (error) {
            reject(new Error(`[IDB] Cursor setup failed: ${error.message}`, { cause: error }));
        }
    });
}

export async function idbCursorEach(db, storeName, onValue, getCursor) {
    return /** @type {Promise<void>} */ (
        new Promise((resolve, reject) => {
            try {
                const tx = db.transaction(storeName, 'readonly');
                const store = tx.objectStore(storeName);
                const request = getCursor ? getCursor(store) : store.openCursor();

                request.onsuccess = (event) => {
                    const cursor = event.target.result;

                    if (cursor) {
                        try {
                            onValue(cursor.value);
                        } catch (error) {
                            reject(error);
                            return;
                        }
                        cursor.continue();
                    } else {
                        resolve();
                    }
                };

                request.onerror = () =>
                    reject(
                        new Error(
                            `[IDB] Cursor iteration failed: ${request.error?.message || 'Unknown error'}`,
                            { cause: request.error }
                        )
                    );
            } catch (error) {
                reject(new Error(`[IDB] Cursor setup failed: ${error.message}`, { cause: error }));
            }
        })
    );
}

function estimatePayloadBytes(payload) {
    try {
        return new Blob([JSON.stringify(payload)]).size;
    } catch {
        return JSON.stringify(payload).length * 2;
    }
}

export async function setStorageInChunks(area, data, maxKeysOrOptions = 80) {
    const api = area === 'local' ? browserServices.storage.local : browserServices.storage.sync;
    const entries = Object.entries(data);
    if (entries.length === 0) return;

    const isSync = area !== 'local';
    const options =
        typeof maxKeysOrOptions === 'number'
            ? { maxKeys: maxKeysOrOptions }
            : maxKeysOrOptions && typeof maxKeysOrOptions === 'object'
              ? maxKeysOrOptions
              : {};

    const maxKeys =
        Number.isFinite(options.maxKeys) && options.maxKeys > 0 ? Math.floor(options.maxKeys) : 80;
    const maxBytes =
        Number.isFinite(options.maxBytes) && options.maxBytes > 0
            ? Math.floor(options.maxBytes)
            : isSync
              ? 16 * 1024
              : Number.POSITIVE_INFINITY;

    let batch = {};
    let keyCount = 0;

    const flush = async () => {
        if (keyCount === 0) return;
        await api.set(batch);
        batch = {};
        keyCount = 0;
    };

    for (const [key, value] of entries) {
        const candidate = { ...batch, [key]: value };
        const candidateBytes = estimatePayloadBytes(candidate);
        const exceedKeys = keyCount >= maxKeys;
        const exceedBytes = candidateBytes > maxBytes;

        if (keyCount > 0 && (exceedKeys || exceedBytes)) {
            await flush();
        }
        batch[key] = value;
        keyCount += 1;
    }

    if (keyCount > 0) {
        await flush();
    }
}
