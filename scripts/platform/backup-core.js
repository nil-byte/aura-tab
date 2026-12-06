import {
    strToU8,
    Zip,
    ZipDeflate,
    ZipPassThrough,
    Unzip,
    UnzipInflate
} from '../../node_modules/fflate/esm/browser.js';
import { deleteIdb, idbRequest, openIdb } from '../shared/storage.js';
import { withLocalMediaWrite, withQuicklinksWrite } from '../shared/storage-write-lock.js';
import {
    browserServices,
    enqueueSafariLocalWrite,
    enqueueSafariSyncWrite
} from './browser-services.js';
import { ONLINE_SUGGESTIONS_KEY } from './search-settings.js';
import { buildVirtualLocalSnapshot } from './storage-model.js';

function portableSettings(settings) {
    const copy = { ...settings };
    delete copy.webdavConfig;
    delete copy[ONLINE_SUGGESTIONS_KEY];
    return copy;
}

/** @param {{backgroundFiles?: object, libraryItems?: Record<string, any>, currentBackground?: any}} [data] */
function requiredLocalFileIds({ backgroundFiles, libraryItems, currentBackground } = {}) {
    const ids = new Set(Object.keys(backgroundFiles || {}));
    for (const item of Object.values(libraryItems || {})) {
        if (item?.kind === 'local' && item.localFileId) ids.add(item.localFileId);
    }
    if (currentBackground?.file && currentBackground?.id && currentBackground.id !== 'default') {
        ids.add(currentBackground.id);
    }
    return ids;
}

function haveRequiredLocalFiles(entries, ids) {
    const missing = new Set(ids);
    for (const entry of entries) {
        if (!missing.has(entry.id)) continue;
        if (
            !LOCAL_FILES_IDB_CONFIG.blobFields.every(
                (field) => entry[field] instanceof Blob && entry[field].size > 0
            )
        ) {
            return false;
        }
        missing.delete(entry.id);
    }
    return missing.size === 0;
}

function localMediaWriteStamp(raw) {
    const data = browserServices.capabilities.managedStorage ? buildVirtualLocalSnapshot(raw) : raw;
    return JSON.stringify([
        raw.backgroundFilesWriteId,
        data.libraryItemsWriteId,
        data.currentBackground?.file ? data.currentBackground.id : null
    ]);
}

async function rollbackRestore(undo, originalError) {
    const failures = [];
    for (const restoreOriginal of undo.reverse()) {
        try {
            await restoreOriginal();
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length) {
        throw new Error('restore_rollback_failed', {
            cause: new AggregateError([originalError, ...failures])
        });
    }
}

async function rollbackStorageArea(area, snapshot, preservedKeys) {
    const current = await area.get(null);
    const additions = Object.keys(current).filter(
        (key) => !Object.hasOwn(snapshot, key) && !preservedKeys.includes(key)
    );
    const changes = Object.fromEntries(
        Object.entries(snapshot).filter(
            ([key, value]) =>
                !preservedKeys.includes(key) &&
                (!Object.hasOwn(current, key) ||
                    JSON.stringify(current[key]) !== JSON.stringify(value))
        )
    );
    // Drop newly introduced keys first to make room to restore the old sync contents.
    if (additions.length) await area.remove(additions);
    if (Object.keys(changes).length) await area.set(changes);
}

export const SCHEMA_VERSION = 1;
export const SCHEMA_NAME = 'aura-tab-webdav-backup';
export const MAX_IN_MEMORY_BACKUP_SIZE = 500 * 1024 * 1024;
export const STAGING_DB_CONFIG = {
    dbName: 'aura-tab-restore-staging',
    storeName: 'files',
    version: 2
};
const RESTORE_LOCK_NAME = 'aura-tab:backup-restore';
let restoreQueue = Promise.resolve();
export const LOCAL_FILES_IDB_CONFIG = {
    dbName: 'aura-tab-local-files',
    storeName: 'files',
    version: 1,
    keyPath: 'id',
    blobFields: ['fullBlob', 'smallBlob'],
    required: true
};

export class BaseBackupManager {
    _getPlatform() {
        throw new Error(`${this.constructor.name} must implement _getPlatform()`);
    }

    _getIdbConfigs() {
        return {};
    }

    _getIdbPathMap() {
        return {};
    }

    _getExportStages() {
        return [];
    }

    _getRestoreStages() {
        return [];
    }

    _filterLocalDataForExport(localData) {
        return portableSettings(localData);
    }

    async _restoreStorageAreas(syncData, localData, expectedLocalMediaStamp = undefined) {
        const withSyncWrite = browserServices.capabilities.managedStorage
            ? enqueueSafariSyncWrite
            : withQuicklinksWrite;
        return withSyncWrite(() =>
            this._writeAndRollbackStorageAreas(syncData, localData, expectedLocalMediaStamp)
        );
    }

    async _writeAndRollbackStorageAreas(syncData, localData, expectedLocalMediaStamp) {
        const undo = [];
        try {
            for (const areaName of /** @type {const} */ (['sync', 'local'])) {
                const data = areaName === 'sync' ? syncData : localData;
                const preservedKeys =
                    areaName === 'sync'
                        ? ['webdavConfig']
                        : ['webdavConfig', ONLINE_SUGGESTIONS_KEY];
                // Read the raw storage shape, including Safari's sharded documents.
                const area = browserServices.api.storage[areaName];
                const write =
                    areaName === 'local' && browserServices.capabilities.managedStorage
                        ? enqueueSafariLocalWrite
                        : (task) => task();
                await write(async () => {
                    const snapshot = await area.get(null);
                    if (
                        areaName === 'local' &&
                        expectedLocalMediaStamp !== undefined &&
                        localMediaWriteStamp(snapshot) !== expectedLocalMediaStamp
                    ) {
                        throw new Error('restore_local_media_changed');
                    }
                    const restorePrevious = () =>
                        rollbackStorageArea(area, snapshot, preservedKeys);
                    try {
                        await this._smartRestoreStorage(
                            areaName,
                            portableSettings(data),
                            preservedKeys
                        );
                    } catch (error) {
                        // Undo a partial write before allowing the next writer to enter.
                        await rollbackRestore([restorePrevious], error);
                        throw error;
                    }
                    undo.push(() => write(restorePrevious));
                });
            }
        } catch (error) {
            await rollbackRestore(undo, error);
            throw error;
        }
    }

    async _smartRestoreStorage(_areaName, _newData, _preservedKeys = []) {
        throw new Error(`${this.constructor.name} must implement _smartRestoreStorage()`);
    }

    _buildRestoreContext(_syncData) {
        return {};
    }

    _normalizeEntriesForImport(_configKey, entry, _context = {}) {
        return entry && typeof entry === 'object' ? [entry] : [];
    }

    async createBackup(options = {}) {
        const { onProgress } = options;
        const chunks = [];
        let totalSize = 0;
        const zipper = new Zip((err, chunk) => {
            if (err) throw err;
            if (chunk && chunk.length) {
                totalSize += chunk.length;
                if (totalSize > MAX_IN_MEMORY_BACKUP_SIZE) {
                    throw new Error('backup_too_large');
                }
                chunks.push(chunk);
            }
        });
        await this._appendBackupDataToZipper(zipper, options, 'Memory backup');
        onProgress?.({ stage: 'zip', percent: 95 });
        zipper.end();
        onProgress?.({ stage: 'done', percent: 100 });
        return new Blob(chunks, { type: 'application/zip' });
    }

    async restoreFromBackup(zipBlob, options = {}) {
        const restore = async () => {
            const run = () => this._restoreFromBackup(zipBlob, options);
            try {
                const locks = globalThis.navigator?.locks;
                return await (locks?.request
                    ? locks.request(RESTORE_LOCK_NAME, { mode: 'exclusive' }, run)
                    : run());
            } catch (error) {
                console.error('[BackupManager] Could not start restore:', error);
                return { success: false, error: 'restore_failed' };
            }
        };
        const task = restoreQueue.then(restore);
        restoreQueue = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    }

    async _restoreFromBackup(zipBlob, options = {}) {
        const { onProgress } = options;
        let stagingDbName;
        let stagingDb;
        try {
            if (zipBlob?.size > 2 * 1024 * 1024 * 1024) {
                return { success: false, error: 'backup_too_large' };
            }
            onProgress?.({ stage: 'unzip', percent: 0 });
            stagingDbName = `${STAGING_DB_CONFIG.dbName}-${globalThis.crypto.randomUUID()}`;
            stagingDb = await this._openDatabase(
                stagingDbName,
                STAGING_DB_CONFIG.version,
                STAGING_DB_CONFIG.storeName
            );
            await this._streamUnzipToStaging(zipBlob, stagingDb, (percent) => {
                onProgress?.({ stage: 'unzip', percent: percent * 0.5 });
            });
            onProgress?.({ stage: 'unzip', percent: 50 });
            onProgress?.({ stage: 'validate', percent: 50 });
            const metaData = await this._getStagingFile(stagingDb, 'meta.json');
            if (!metaData) {
                return { success: false, error: 'invalid_backup_no_meta' };
            }
            const meta = JSON.parse(await metaData.text());
            if (meta.schema !== SCHEMA_NAME) {
                return { success: false, error: 'invalid_backup_wrong_schema' };
            }
            if (meta.schemaVersion > SCHEMA_VERSION) {
                return { success: false, error: 'backup_version_too_new' };
            }
            if (meta.platform && meta.platform !== this._getPlatform()) {
                return { success: false, error: 'backup_platform_mismatch' };
            }
            const integrityValid = await this._validateStagingIntegrity(stagingDb);
            if (!integrityValid) {
                return { success: false, error: 'backup_integrity_check_failed' };
            }
            const syncData = await this._parseRequiredStagingJsonObject(
                stagingDb,
                'storage/sync.json'
            );
            const localData = await this._parseRequiredStagingJsonObject(
                stagingDb,
                'storage/local.json'
            );
            const restoreContext = this._buildRestoreContext(syncData);
            const stages = this._getRestoreStages();
            const required = [];
            for (const stage of stages) {
                const config = this._getIdbConfigs()[stage.configKey];
                if (!config.required) continue;
                const { basePath, indexData } = await this._resolveExistingStagingBasePath(
                    stagingDb,
                    stage.configKey
                );
                const index = indexData && JSON.parse(await indexData.text());
                if (!Array.isArray(index)) throw new Error('backup_integrity_check_failed');
                const entries = await this._prepareRequiredEntries(
                    stage.configKey,
                    config,
                    index,
                    stagingDb,
                    basePath,
                    restoreContext
                );
                if (
                    stage.configKey === 'localFiles' &&
                    !haveRequiredLocalFiles(entries, requiredLocalFileIds(localData))
                ) {
                    throw new Error('backup_integrity_check_failed');
                }
                required.push({ stage, config, entries });
            }
            onProgress?.({ stage: 'validate', percent: 55 });

            const mediaStamp =
                required.length > 0
                    ? localMediaWriteStamp(await browserServices.api.storage.local.get(null))
                    : undefined;
            await withLocalMediaWrite(async () => {
                if (
                    mediaStamp !== undefined &&
                    localMediaWriteStamp(await browserServices.api.storage.local.get(null)) !==
                        mediaStamp
                ) {
                    throw new Error('restore_local_media_changed');
                }
                const undo = [];
                try {
                    for (const {
                        stage: { stage, startPercent, spanPercent },
                        config,
                        entries
                    } of required) {
                        onProgress?.({ stage, percent: startPercent });
                        const previous = await this._writeRequiredMedia(config, entries, true);
                        undo.push(() => {
                            const keyPath = config.keyPath || 'id';
                            const previousKeys = new Set(previous.map((entry) => entry[keyPath]));
                            const keysToRemove = entries
                                .map((entry) => entry[keyPath])
                                .filter((key) => !previousKeys.has(key));
                            // Only undo this restore's writes. A later import can have a new ID.
                            return this._writeRequiredMedia(config, previous, false, keysToRemove);
                        });
                        onProgress?.({ stage, percent: startPercent + spanPercent });
                    }
                    // Only publish settings after their required media is durable.
                    onProgress?.({ stage: 'restoreStorage', percent: 95 });
                    await this._restoreStorageAreas(syncData, localData, mediaStamp);
                } catch (error) {
                    await rollbackRestore(undo, error);
                    throw error;
                }
            });

            // The optional cache cannot invalidate or precede a completed data restore.
            try {
                for (const { configKey, stage, basePath } of stages) {
                    if (this._getIdbConfigs()[configKey].required) continue;
                    await this._importIDBFromStaging(
                        configKey,
                        stagingDb,
                        basePath,
                        (p) => {
                            onProgress?.({ stage, percent: 95 + p * 0.04 });
                        },
                        restoreContext
                    );
                }
                onProgress?.({ stage: 'done', percent: 100 });
            } catch (error) {
                console.warn('[BackupManager] Post-restore cache or progress error:', error);
            }

            return { success: true };
        } catch (error) {
            console.error('[BackupManager] restoreFromBackup error:', error);
            return { success: false, error: error.message || 'restore_failed' };
        } finally {
            stagingDb?.close();
            if (stagingDbName) await this._deleteStagingDb(stagingDbName);
        }
    }

    triggerReload() {
        setTimeout(() => {
            try {
                window.location.reload();
            } catch {
                browserServices.runtime.reload();
            }
        }, 1000);
    }

    async downloadBackup(options = {}) {
        const zipBlob = await this.createBackup(options);
        const filename = this._generateLocalFilename();
        const url = URL.createObjectURL(zipBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        return true;
    }

    async downloadBackupStreaming(options = {}) {
        const { onProgress } = options;
        if (typeof window === 'undefined' || !('showSaveFilePicker' in window)) {
            console.warn(
                '[BackupManager] File System Access API not supported, falling back to memory mode'
            );
            try {
                await this.downloadBackup(options);
                return { success: true, usedStreaming: false };
            } catch (error) {
                return { success: false, error: error.message, usedStreaming: false };
            }
        }
        let fileHandle;
        let writableStream;
        try {
            const filename = this._generateLocalFilename();
            try {
                fileHandle = await window.showSaveFilePicker({
                    suggestedName: filename,
                    types: [
                        {
                            description: 'ZIP Archive',
                            accept: { 'application/zip': ['.zip'] }
                        }
                    ]
                });
            } catch (pickerError) {
                if (pickerError.name === 'AbortError') {
                    return { success: false, error: 'user_cancelled', usedStreaming: true };
                }
                throw pickerError;
            }
            writableStream = await fileHandle.createWritable();
            let writeChain = Promise.resolve();
            let zipStreamError = null;
            const zipper = new Zip((err, chunk) => {
                if (err) {
                    zipStreamError = err;
                    return;
                }
                if (!chunk || chunk.length === 0) return;
                writeChain = writeChain.then(() => writableStream.write(chunk));
            });
            await this._appendBackupDataToZipper(
                zipper,
                options,
                'Local streaming backup (fflate)'
            );
            onProgress?.({ stage: 'zip', percent: 95 });
            zipper.end();
            await writeChain;
            if (zipStreamError) {
                throw zipStreamError;
            }
            await writableStream.close();
            onProgress?.({ stage: 'done', percent: 100 });
            return { success: true, usedStreaming: true };
        } catch (error) {
            console.error('[BackupManager] Streaming backup failed:', error);
            try {
                await writableStream?.abort?.();
            } catch {
                /* best-effort abort, stream may already be closed */
            }
            if (error.message !== 'user_cancelled') {
                console.warn('[BackupManager] Falling back to memory mode...');
                try {
                    await this.downloadBackup(options);
                    return { success: true, usedStreaming: false };
                } catch (fallbackError) {
                    return { success: false, error: fallbackError.message, usedStreaming: false };
                }
            }
            return { success: false, error: error.message, usedStreaming: true };
        }
    }

    async createBackupForUpload(options = {}) {
        if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
            const blob = await this.createBackup(options);
            return { blob, cleanup: null, usedStreaming: false };
        }
        const { onProgress } = options;
        const fileName = this._generateLocalFilename();
        const opfsRoot = await navigator.storage.getDirectory();
        const tmpDir = await opfsRoot.getDirectoryHandle('aura-tab-tmp', { create: true });
        const tmpFileName = `${Date.now()}_${Math.random().toString(16).slice(2)}_${fileName}`;
        const fileHandle = await tmpDir.getFileHandle(tmpFileName, { create: true });
        let writableStream;
        let writeChain = Promise.resolve();
        let zipStreamError = null;
        const zipper = new Zip((err, chunk) => {
            if (err) {
                zipStreamError = err;
                return;
            }
            if (!chunk || chunk.length === 0) return;
            writeChain = writeChain.then(() => writableStream.write(chunk));
        });
        try {
            writableStream = await fileHandle.createWritable();
            await this._appendBackupDataToZipper(zipper, options, 'WebDAV streaming backup (OPFS)');
            onProgress?.({ stage: 'zip', percent: 95 });
            zipper.end();
            await writeChain;
            if (zipStreamError) {
                throw zipStreamError;
            }
            await writableStream.close();
            onProgress?.({ stage: 'done', percent: 100 });
            const file = await fileHandle.getFile();
            return {
                blob: file,
                usedStreaming: true,
                cleanup: async () => {
                    try {
                        await tmpDir.removeEntry(tmpFileName);
                    } catch {
                        /* cleanup: ignore if entry already removed */
                    }
                }
            };
        } catch (error) {
            try {
                await writableStream?.abort();
            } catch {
                /* best-effort abort */
            }
            try {
                await tmpDir.removeEntry(tmpFileName);
            } catch {
                /* cleanup: ignore if entry already removed */
            }
            throw error;
        }
    }

    /**
     * @param {any} zipper
     * @param {string} path
     * @param {Uint8Array} data
     * @param {0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9} [level=6]
     */
    _addFileToZip(zipper, path, data, level = 6) {
        if (level === 0) {
            const file = new ZipPassThrough(path);
            zipper.add(file);
            file.push(data, true);
        } else {
            const file = new ZipDeflate(path, { level });
            zipper.add(file);
            file.push(data, true);
        }
    }

    async _addBlobToZip(zipper, path, blob) {
        const file = new ZipPassThrough(path);
        zipper.add(file);
        const reader = blob.stream().getReader();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.length) {
                    file.push(value, false);
                }
            }
            file.push(new Uint8Array(0), true);
        } finally {
            reader.releaseLock();
        }
    }

    async _databaseExists(name) {
        try {
            if (typeof indexedDB?.databases === 'function') {
                const dbs = await indexedDB.databases();
                return Array.isArray(dbs) && dbs.some((db) => db?.name === name);
            }
        } catch {
            /* indexedDB.databases() not supported in all browsers */
        }
        return null;
    }

    async _pickExistingDatabaseName(names) {
        const candidates = Array.isArray(names) ? names.filter(Boolean) : [];
        if (candidates.length === 0) return null;
        const supported = typeof indexedDB?.databases === 'function';
        if (!supported) return candidates[0];
        try {
            const dbs = await indexedDB.databases();
            for (const name of candidates) {
                if (Array.isArray(dbs) && dbs.some((db) => db?.name === name)) {
                    return name;
                }
            }
        } catch {
            /* indexedDB.databases() not supported in all browsers */
        }
        return candidates[0];
    }

    _readRequiredMediaSnapshot(db, storeName) {
        // Queue each read from the preceding IDB event, before the transaction can go inactive.
        // Blob handles are kept in the snapshot, but their bytes are streamed later.
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            const fail = () => reject(new Error('backup_media_inconsistent', { cause: tx.error }));
            tx.onabort = fail;
            tx.onerror = fail;
            if (typeof store.getAllKeys !== 'function') {
                const request = store.getAll();
                request.onsuccess = () => resolve(request.result);
                request.onerror = fail;
                return;
            }
            const request = store.getAllKeys();
            request.onerror = fail;
            request.onsuccess = () => {
                const keys = request.result;
                const entries = [];
                const next = () => {
                    if (entries.length === keys.length) {
                        resolve(entries);
                        return;
                    }
                    try {
                        const entryRequest = store.get(keys[entries.length]);
                        entryRequest.onerror = fail;
                        entryRequest.onsuccess = () => {
                            if (!entryRequest.result) {
                                fail();
                                return;
                            }
                            entries.push(entryRequest.result);
                            next();
                        };
                    } catch (error) {
                        reject(error);
                    }
                };
                next();
            };
        });
    }

    async _exportIDBToZipStream(
        configKey,
        zipper,
        basePath,
        onProgress,
        requiredLocalIds = new Set()
    ) {
        const config = this._getIdbConfigs()[configKey];
        const stats = { entries: 0, totalSize: 0 };
        const indexEntries = [];
        try {
            let dbNameForExport = config.dbName;
            if (!config.required) {
                const exists = await this._pickExistingDatabaseName([config.dbName]);
                const canCheck = typeof indexedDB?.databases === 'function';
                if (canCheck && !exists) {
                    this._addFileToZip(
                        zipper,
                        `${basePath}/index.json`,
                        strToU8(JSON.stringify([], null, 2))
                    );
                    onProgress?.(100);
                    return stats;
                }
                dbNameForExport = exists || config.dbName;
                if (canCheck) {
                    const dbExists = await this._databaseExists(dbNameForExport);
                    if (dbExists === false) {
                        this._addFileToZip(
                            zipper,
                            `${basePath}/index.json`,
                            strToU8(JSON.stringify([], null, 2))
                        );
                        onProgress?.(100);
                        return stats;
                    }
                }
            }
            const db = await this._openDatabase(dbNameForExport, config.version, config.storeName);
            try {
                let hasGetAllKeys = false;
                const keysOrEntries = config.required
                    ? await this._readRequiredMediaSnapshot(db, config.storeName)
                    : await idbRequest(db, config.storeName, 'readonly', (store) => {
                          if (typeof store.getAllKeys === 'function') {
                              hasGetAllKeys = true;
                              return store.getAllKeys();
                          }
                          return store.getAll();
                      });
                const items = Array.isArray(keysOrEntries) ? keysOrEntries : [];
                if (
                    configKey === 'localFiles' &&
                    !haveRequiredLocalFiles(items, requiredLocalIds)
                ) {
                    throw new Error('backup_media_inconsistent');
                }
                const total = items.length;
                const usedSegments = new Set();
                for (let i = 0; i < total; i++) {
                    const entry = hasGetAllKeys
                        ? await idbRequest(db, config.storeName, 'readonly', (store) =>
                              store.get(items[i])
                          )
                        : items[i];
                    if (!entry) continue;
                    const indexEntry = { ...entry };
                    const segment = this._sanitizeZipPathSegment(
                        entry.id || entry.cacheKey || entry.hostname || `entry_${i}`
                    );
                    // The reserved "~" cannot be produced by sanitization. Keep existing
                    // names for the usual case and disambiguate colliding paths by ordinal.
                    const entryId = usedSegments.has(segment) ? `${i}~${segment}` : segment;
                    usedSegments.add(segment);
                    for (const blobField of config.blobFields) {
                        const blob = entry[blobField];
                        if (blob instanceof Blob && blob.size > 0) {
                            const blobRef = `blobs/${entryId}/${blobField}.bin`;
                            const blobPath = `${basePath}/${blobRef}`;
                            await this._addBlobToZip(zipper, blobPath, blob);
                            stats.totalSize += blob.size;
                            indexEntry[blobField] = {
                                _blobRef: blobRef,
                                type: blob.type,
                                size: blob.size
                            };
                        } else {
                            delete indexEntry[blobField];
                        }
                    }
                    indexEntries.push(indexEntry);
                    stats.entries++;
                    if (total > 0) {
                        onProgress?.(((i + 1) / total) * 100);
                    }
                }
            } finally {
                db.close();
            }
        } catch (error) {
            if (config.required) {
                throw error;
            }
            const errorMsg = error?.message || String(error);
            console.warn(
                `[BackupManager] _exportIDBToZipStream ${configKey} error: ${errorMsg}`,
                error
            );
        }
        this._addFileToZip(
            zipper,
            `${basePath}/index.json`,
            strToU8(JSON.stringify(indexEntries, null, 2))
        );
        onProgress?.(100);
        return stats;
    }

    async _appendBackupDataToZipper(zipper, options, note) {
        const { onProgress } = options || {};
        const exportStages = this._getExportStages();
        const stats = {
            storageSync: { keys: 0 },
            storageLocal: { keys: 0 }
        };
        for (const { configKey } of exportStages) {
            stats[configKey] = { entries: 0, totalSize: 0 };
        }

        onProgress?.({ stage: 'storage', percent: 0 });
        const [syncSettings, localData] = await Promise.all([
            browserServices.storage.sync.get(null),
            browserServices.storage.local.get(null)
        ]);
        const syncData = portableSettings(syncSettings);
        const filteredLocalData = this._filterLocalDataForExport(localData);
        const requiredLocalIds = requiredLocalFileIds(filteredLocalData);
        stats.storageSync.keys = Object.keys(syncData).length;
        stats.storageLocal.keys = Object.keys(filteredLocalData).length;
        this._addFileToZip(zipper, 'storage/sync.json', strToU8(JSON.stringify(syncData, null, 2)));
        this._addFileToZip(
            zipper,
            'storage/local.json',
            strToU8(JSON.stringify(filteredLocalData, null, 2))
        );
        onProgress?.({ stage: 'storage', percent: 10 });

        for (const { configKey, stage, basePath, startPercent, spanPercent } of exportStages) {
            onProgress?.({ stage, percent: startPercent });
            stats[configKey] = await this._exportIDBToZipStream(
                configKey,
                zipper,
                basePath,
                (p) => {
                    onProgress?.({ stage, percent: startPercent + p * (spanPercent / 100) });
                },
                requiredLocalIds
            );
        }

        onProgress?.({ stage: 'meta', percent: 90 });
        const meta = {
            schema: SCHEMA_NAME,
            schemaVersion: SCHEMA_VERSION,
            platform: this._getPlatform(),
            exportedAt: new Date().toISOString(),
            extensionVersion: browserServices.runtime.getManifest().version,
            dataStats: stats,
            notes: note
        };
        this._addFileToZip(zipper, 'meta.json', strToU8(JSON.stringify(meta, null, 2)));
    }

    _generateLocalFilename() {
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
        return `aura-tab-backup_${date}_${time}.zip`;
    }

    async _getExistingDatabaseVersion(dbName) {
        if (typeof indexedDB?.databases !== 'function') {
            return null;
        }
        try {
            const dbs = await indexedDB.databases();
            if (!Array.isArray(dbs)) {
                return null;
            }
            const matched = dbs.find((db) => db?.name === dbName && Number.isFinite(db?.version));
            if (!matched) {
                return null;
            }
            const version = Number(matched.version);
            return Number.isFinite(version) && version > 0 ? version : null;
        } catch {
            return null;
        }
    }

    _isVersionError(error) {
        if (!error) {
            return false;
        }
        if (error.name === 'VersionError' || error?.cause?.name === 'VersionError') {
            return true;
        }
        const message = error?.message || String(error);
        return /requested version .* less than the existing version/i.test(message);
    }

    async _resolveOpenVersion(dbName, fallbackVersion) {
        const configuredVersion =
            Number.isFinite(fallbackVersion) && fallbackVersion > 0
                ? Math.floor(fallbackVersion)
                : null;
        const existingVersion = await this._getExistingDatabaseVersion(dbName);
        if (existingVersion && configuredVersion) {
            return Math.max(existingVersion, configuredVersion);
        }
        return existingVersion || configuredVersion || undefined;
    }

    _resolveStoreSchema(dbName, storeName) {
        if (
            dbName.startsWith(`${STAGING_DB_CONFIG.dbName}-`) &&
            storeName === STAGING_DB_CONFIG.storeName
        ) {
            return { keyPath: 'path', indexes: [] };
        }
        const matched = Object.values(this._getIdbConfigs()).find(
            (config) => config.dbName === dbName && config.storeName === storeName
        );
        if (matched) {
            return {
                keyPath: matched.keyPath || 'id',
                indexes: Array.isArray(matched.indexes) ? matched.indexes : []
            };
        }
        return { keyPath: 'id', indexes: [] };
    }

    _createObjectStoreWithSchema(db, storeName, schema) {
        const keyPath = schema?.keyPath || 'id';
        const store = db.createObjectStore(storeName, { keyPath });
        if (Array.isArray(schema?.indexes)) {
            for (const index of schema.indexes) {
                if (!index?.name || !index?.keyPath) continue;
                if (!store.indexNames.contains(index.name)) {
                    store.createIndex(index.name, index.keyPath, { unique: Boolean(index.unique) });
                }
            }
        }
        return store;
    }

    async _openDatabase(dbName, version, storeName) {
        const schema = this._resolveStoreSchema(dbName, storeName);
        const openWithVersion = (openVersion) =>
            openIdb(dbName, openVersion, {
                onUpgrade: (db, event) => {
                    const upgradeTx = /** @type {IDBOpenDBRequest | null} */ (event?.target)
                        ?.transaction;
                    if (!db.objectStoreNames.contains(storeName)) {
                        this._createObjectStoreWithSchema(db, storeName, schema);
                        return;
                    }
                    if (
                        !upgradeTx ||
                        !Array.isArray(schema?.indexes) ||
                        schema.indexes.length === 0
                    ) {
                        return;
                    }
                    const store = upgradeTx.objectStore(storeName);
                    for (const index of schema.indexes) {
                        if (!index?.name || !index?.keyPath) continue;
                        if (!store.indexNames.contains(index.name)) {
                            store.createIndex(index.name, index.keyPath, {
                                unique: Boolean(index.unique)
                            });
                        }
                    }
                }
            });
        const targetVersion = await this._resolveOpenVersion(dbName, version);
        let db;
        try {
            db = await openWithVersion(targetVersion);
        } catch (error) {
            if (!this._isVersionError(error)) {
                throw error;
            }
            db = await openWithVersion(undefined);
        }
        if (storeName && !db.objectStoreNames.contains(storeName)) {
            const nextVersion = Math.max((db.version || 0) + 1, (targetVersion || 0) + 1, 1);
            db.close();
            db = await openWithVersion(nextVersion);
        }
        return db;
    }

    async _streamUnzipToStaging(zipBlob, stagingDb, onProgress) {
        const totalSize = zipBlob.size;
        let processedSize = 0;
        return /** @type {Promise<void>} */ (
            new Promise((resolve, reject) => {
                const pendingWrites = new Set();
                const seenPaths = new Set();
                let finishedReading = false;
                let failed = false;
                let reader = null;
                const fail = async (error) => {
                    if (failed) return;
                    failed = true;
                    try {
                        await reader?.cancel?.();
                    } catch {
                        /* best-effort cancel */
                    }
                    reject(error);
                };
                const maybeResolve = () => {
                    if (failed) return;
                    if (!finishedReading) return;
                    if (pendingWrites.size > 0) return;
                    resolve();
                };
                const unzipper = new Unzip((file) => {
                    if (failed || file.name.endsWith('/')) return;
                    if (!this._isSafeZipPath(file.name)) {
                        console.warn('[BackupManager] Skipping unsafe path:', file.name);
                        return;
                    }
                    if (seenPaths.has(file.name)) {
                        void fail(new Error('backup_integrity_check_failed'));
                        return;
                    }
                    seenPaths.add(file.name);
                    const chunks = [];
                    file.ondata = (err, chunk, final) => {
                        if (err) {
                            console.error('[BackupManager] Unzip file error:', err);
                            fail(err);
                            return;
                        }
                        if (chunk) {
                            chunks.push(chunk);
                        }
                        if (final) {
                            const blob = new Blob(chunks, { type: 'application/octet-stream' });
                            const trackedWrite = this._putStagingFile(stagingDb, file.name, blob)
                                .catch((e) => {
                                    console.warn(
                                        '[BackupManager] Failed to stage file:',
                                        file.name,
                                        e
                                    );
                                    fail(e);
                                })
                                .finally(() => {
                                    pendingWrites.delete(trackedWrite);
                                    maybeResolve();
                                });
                            pendingWrites.add(trackedWrite);
                        }
                    };
                    file.start();
                });
                unzipper.register(UnzipInflate);
                reader = zipBlob.stream().getReader();
                const MAX_PENDING_STAGING_WRITES = 4;
                const pump = async () => {
                    try {
                        while (true) {
                            if (pendingWrites.size >= MAX_PENDING_STAGING_WRITES) {
                                await Promise.race(pendingWrites);
                                if (failed) return;
                                continue;
                            }
                            const { done, value } = await reader.read();
                            if (done) {
                                unzipper.push(new Uint8Array(0), true);
                                finishedReading = true;
                                maybeResolve();
                                return;
                            }
                            unzipper.push(value);
                            processedSize += value.length;
                            onProgress?.((processedSize / totalSize) * 100);
                        }
                    } catch (error) {
                        fail(error);
                    } finally {
                        reader.releaseLock();
                    }
                };
                pump();
            })
        );
    }

    async _putStagingFile(db, path, blob) {
        return idbRequest(db, STAGING_DB_CONFIG.storeName, 'readwrite', (store) =>
            store.put({ path, blob })
        );
    }

    async _getStagingFile(db, path) {
        const result = await idbRequest(db, STAGING_DB_CONFIG.storeName, 'readonly', (store) =>
            store.get(path)
        );
        return result ? result.blob : null;
    }

    async _hasStagingFile(db, path) {
        const result = await idbRequest(db, STAGING_DB_CONFIG.storeName, 'readonly', (store) =>
            typeof store.getKey === 'function' ? store.getKey(path) : store.get(path)
        );
        return result !== undefined && result !== null;
    }

    async _deleteStagingDb(dbName) {
        await deleteIdb(dbName).catch(() => {});
    }

    async _parseStagingJsonFile(db, path) {
        const data = await this._getStagingFile(db, path);
        if (!data) return null;
        try {
            return JSON.parse(await data.text());
        } catch {
            return null;
        }
    }

    async _parseRequiredStagingJsonObject(db, path) {
        const parsed = await this._parseStagingJsonFile(db, path);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('invalid_backup_missing_storage');
        }
        return parsed;
    }

    _isSafeZipPath(path) {
        if (!path || typeof path !== 'string') return false;
        if (path.length > 1024) return false;
        if (path.startsWith('/') || path.startsWith('\\')) return false;
        if (path.includes('..')) return false;
        if (path.includes('\\')) return false;
        if (path.includes(':')) return false;
        return true;
    }

    _sanitizeZipPathSegment(segment) {
        const cleaned = String(segment ?? '')
            .replace(/[/\\:\0]/g, '_')
            .replace(/\s+/g, '_')
            .replace(/[^a-zA-Z0-9._-]/g, '_')
            .replace(/\.{2,}/g, '_');
        return cleaned ? cleaned.slice(0, 128) : 'entry';
    }

    async _resolveExistingStagingBasePath(db, configKey) {
        const pathMap = this._getIdbPathMap();
        const basePath = `idb/${pathMap[configKey] || configKey}`;
        const indexData = await this._getStagingFile(db, `${basePath}/index.json`);
        return { basePath, indexData };
    }

    async _validateStagingIntegrity(db) {
        const syncData = await this._parseStagingJsonFile(db, 'storage/sync.json');
        const localData = await this._parseStagingJsonFile(db, 'storage/local.json');
        if (!syncData || typeof syncData !== 'object' || Array.isArray(syncData)) return false;
        if (!localData || typeof localData !== 'object' || Array.isArray(localData)) return false;
        for (const [key, config] of Object.entries(this._getIdbConfigs())) {
            const { basePath, indexData } = await this._resolveExistingStagingBasePath(db, key);
            if (!indexData) {
                if (config.required) return false;
                continue;
            }
            try {
                const index = JSON.parse(await indexData.text());
                if (!Array.isArray(index)) return false;
                for (const entry of index) {
                    for (const blobField of config.blobFields) {
                        const blobRef = entry[blobField];
                        if (blobRef && typeof blobRef === 'object' && blobRef._blobRef) {
                            const blobPath = `${basePath}/${blobRef._blobRef}`;
                            const exists = await this._hasStagingFile(db, blobPath);
                            if (!exists) {
                                console.error(
                                    `[BackupManager] Integrity check failed: Missing blob ${blobPath}`
                                );
                                return false;
                            }
                        }
                    }
                }
            } catch (e) {
                console.error(`[BackupManager] Integrity check failed for ${key}:`, e);
                return false;
            }
        }
        return true;
    }

    async _hydrateStagedEntry(config, rawEntry, stagingDb, basePath) {
        const integrityError = () => new Error('backup_integrity_check_failed');
        if (
            config.required &&
            (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry))
        ) {
            throw integrityError();
        }
        const entry = { ...rawEntry };
        for (const field of config.blobFields) {
            const ref = entry[field];
            if (!(ref && typeof ref === 'object' && ref._blobRef)) {
                if (config.required && ref != null) throw integrityError();
                continue;
            }
            if (config.required && !this._isSafeZipPath(ref._blobRef)) throw integrityError();
            const data = await this._getStagingFile(stagingDb, `${basePath}/${ref._blobRef}`);
            if (
                config.required &&
                (!(data instanceof Blob) ||
                    (ref.size !== undefined && ref.size !== data.size) ||
                    (ref.type !== undefined && typeof ref.type !== 'string'))
            ) {
                throw integrityError();
            }
            if (data) {
                const type = ref.type || 'application/octet-stream';
                entry[field] =
                    data instanceof Blob && data.type === type ? data : new Blob([data], { type });
            } else {
                delete entry[field];
            }
        }
        return entry;
    }

    async _prepareRequiredEntries(configKey, config, index, stagingDb, basePath, context) {
        const entries = [];
        const seenKeys = new Set();
        for (const rawEntry of index) {
            const entry = await this._hydrateStagedEntry(config, rawEntry, stagingDb, basePath);
            const normalized = this._normalizeEntriesForImport(configKey, entry, context);
            if (!normalized.length) throw new Error('backup_integrity_check_failed');
            for (const row of normalized) {
                // Required media stores use flat IDs. Do not silently overwrite duplicate rows.
                const key = row?.[config.keyPath || 'id'];
                if (
                    !((typeof key === 'string' && key.length > 0) || Number.isFinite(key)) ||
                    seenKeys.has(key)
                ) {
                    throw new Error('backup_integrity_check_failed');
                }
                seenKeys.add(key);
                entries.push(row);
            }
        }
        return entries;
    }

    async _writeRequiredMedia(config, entries, capturePrevious = false, keysToRemove = null) {
        const db = await this._openDatabase(config.dbName, config.version, config.storeName);
        try {
            return await this._replaceRequiredStore(
                db,
                config.storeName,
                entries,
                capturePrevious,
                keysToRemove
            );
        } finally {
            db.close();
        }
    }

    /** @returns {Promise<any[]>} */
    _replaceRequiredStore(db, storeName, entries, capturePrevious = false, keysToRemove = null) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            let failure;
            let previous = [];
            tx.oncomplete = () => resolve(previous);
            tx.onerror = (event) => {
                failure ??= /** @type {IDBRequest | null} */ (event.target)?.error || tx.error;
                // Let the default request-error action abort the entire transaction.
            };
            tx.onabort = () => reject(failure || tx.error || new Error('restore_failed'));
            const abort = (error) => {
                failure = error;
                // A synchronous put failure does not roll back an already queued clear.
                try {
                    tx.abort();
                } catch {
                    reject(error);
                }
            };
            try {
                const store = tx.objectStore(storeName);
                const replace = () => {
                    try {
                        if (keysToRemove === null) store.clear();
                        else for (const key of keysToRemove) store.delete(key);
                        for (const entry of entries) store.put(entry);
                    } catch (error) {
                        abort(error);
                    }
                };
                if (capturePrevious) {
                    // Capture the old rows inside the same transaction as their replacement.
                    const request = store.getAll();
                    request.onsuccess = () => {
                        previous = request.result;
                        replace();
                    };
                } else {
                    replace();
                }
            } catch (error) {
                abort(error);
            }
        });
    }

    async _importIDBFromStaging(configKey, stagingDb, basePath, onProgress, restoreContext = {}) {
        const config = this._getIdbConfigs()[configKey];
        try {
            const resolved =
                typeof basePath === 'string' && basePath
                    ? {
                          basePath,
                          indexData: await this._getStagingFile(stagingDb, `${basePath}/index.json`)
                      }
                    : await this._resolveExistingStagingBasePath(stagingDb, configKey);
            const resolvedBasePath = resolved.basePath;
            const indexData = resolved.indexData;
            if (!indexData) {
                if (config.required) throw new Error('backup_integrity_check_failed');
                const db = await this._openDatabase(
                    config.dbName,
                    config.version,
                    config.storeName
                );
                try {
                    await idbRequest(db, config.storeName, 'readwrite', (store) => store.clear());
                } finally {
                    db.close();
                }
                onProgress?.(100);
                return;
            }
            const index = JSON.parse(await indexData.text());
            if (!Array.isArray(index)) throw new Error('backup_integrity_check_failed');
            if (config.required) {
                const entries = await this._prepareRequiredEntries(
                    configKey,
                    config,
                    index,
                    stagingDb,
                    resolvedBasePath,
                    restoreContext
                );
                await this._writeRequiredMedia(config, entries);
                onProgress?.(100);
                return;
            }
            const db = await this._openDatabase(config.dbName, config.version, config.storeName);
            const total = index.length;
            try {
                await idbRequest(db, config.storeName, 'readwrite', (store) => store.clear());
                if (index.length === 0) {
                    onProgress?.(100);
                    return;
                }
                let skippedEntries = 0;
                const skippedReasonCounts = new Map();
                for (let i = 0; i < index.length; i++) {
                    const entry = await this._hydrateStagedEntry(
                        config,
                        index[i],
                        stagingDb,
                        resolvedBasePath
                    );

                    const entriesToImport = this._normalizeEntriesForImport(
                        configKey,
                        entry,
                        restoreContext
                    );
                    for (const normalizedEntry of entriesToImport) {
                        try {
                            await idbRequest(db, config.storeName, 'readwrite', (store) =>
                                store.put(normalizedEntry)
                            );
                        } catch (entryError) {
                            const entryErrorMsg = entryError?.message || String(entryError);
                            skippedEntries++;
                            skippedReasonCounts.set(
                                entryErrorMsg,
                                (skippedReasonCounts.get(entryErrorMsg) || 0) + 1
                            );
                        }
                    }
                    if (total > 0) {
                        onProgress?.(((i + 1) / total) * 100);
                    }
                }
                if (skippedEntries > 0) {
                    const reasonSummary = [...skippedReasonCounts.entries()]
                        .sort((a, b) => b[1] - a[1])
                        .slice(0, 3)
                        .map(([reason, count]) => `${count}x ${reason}`)
                        .join('; ');
                    console.warn(
                        `[BackupManager] _importIDBFromStaging ${configKey}: skipped ${skippedEntries}/${total} invalid entries` +
                            (reasonSummary ? ` (${reasonSummary})` : '')
                    );
                }
            } finally {
                db.close();
            }
            onProgress?.(100);
        } catch (error) {
            if (config.required) {
                throw error;
            }
            const errorMsg = error?.message || String(error);
            console.warn(
                `[BackupManager] _importIDBFromStaging ${configKey} error: ${errorMsg}`,
                error
            );
            onProgress?.(100);
        }
    }
}
