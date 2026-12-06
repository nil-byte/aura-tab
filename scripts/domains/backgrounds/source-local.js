import { openIdb, idbRequest } from '../../shared/storage.js';
import { withLocalMediaWrite } from '../../shared/storage-write-lock.js';
import { t } from '../../platform/i18n.js';
import {
    generateFileId,
    isImageFile,
    compressImage,
    showNotification,
    blobUrlManager
} from './image-pipeline.js';
import { COMPRESSION_CONFIG, LOCAL_FILES_CONFIG } from './types.js';
import { browserServices } from '../../platform/browser-services.js';

const DB_NAME = 'aura-tab-local-files';
const DB_VERSION = 1;
const STORE_NAME = 'files';

let _dbPromise = null;

function _openDb() {
    if (_dbPromise) return _dbPromise;

    _dbPromise = openIdb(DB_NAME, DB_VERSION, {
        onUpgrade(db) {
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            }
        }
    }).catch((error) => {
        _dbPromise = null;
        throw error;
    });

    return _dbPromise;
}

async function _getEntry(id) {
    const db = await _openDb();
    return idbRequest(db, STORE_NAME, 'readonly', (store) => store.get(id));
}

export async function saveLocalFileBlobs(id, { full, small }) {
    if (!id || !full || !small) return;
    const db = await _openDb();
    const entry = {
        id,
        fullBlob: full,
        smallBlob: small,
        size: full.size + small.size,
        updatedAt: Date.now()
    };
    await idbRequest(db, STORE_NAME, 'readwrite', (store) => store.put(entry));
}

async function resolveLocalFileUrls(id, scope, { includeFull = true, includeSmall = true } = {}) {
    if (!id || (!includeFull && !includeSmall)) {
        return { full: null, small: null };
    }
    const entry = await _getEntry(id);
    if (!entry) {
        return { full: null, small: null };
    }
    return {
        full: includeFull && entry.fullBlob ? blobUrlManager.create(entry.fullBlob, scope) : null,
        small:
            includeSmall && entry.smallBlob ? blobUrlManager.create(entry.smallBlob, scope) : null
    };
}

function createLocalFileBackground(id, file, urls) {
    return {
        format: 'image',
        id,
        urls: Object.fromEntries(Object.entries(urls).filter(([, url]) => Boolean(url))),
        file
    };
}

function releaseLocalFileUrls({ full, small }) {
    if (full) blobUrlManager.release(full, true);
    if (small) blobUrlManager.release(small, true);
}

async function getLocalFileBlobs(id) {
    const entry = await _getEntry(id);
    if (!entry || !entry.fullBlob || !entry.smallBlob) return null;
    return { full: entry.fullBlob, small: entry.smallBlob, size: entry.size };
}

async function getLocalFileSize(id) {
    const entry = await _getEntry(id);
    return entry?.size || (entry?.fullBlob?.size || 0) + (entry?.smallBlob?.size || 0);
}

async function deleteLocalFileBlobs(id) {
    if (!id) return;
    const db = await _openDb();
    await idbRequest(db, STORE_NAME, 'readwrite', (store) => store.delete(id));
}

const LOCALFILES_CHANGED_EVENT = 'background:localfiles-changed';
const LOCALFILES_WRITE_ID_KEY = 'backgroundFilesWriteId';
const MAX_TRACKED_WRITE_IDS = 32;

class LocalFilesManager {
    constructor() {
        this.files = new Map();
        this.initialized = false;
        this._storageListenerInitialized = false;
        this._storageChangeHandler = null;
        this._ownWriteIds = new Set();
        this._bgScopeSeq = 0;
    }

    async init() {
        if (this.initialized) return;

        try {
            const { backgroundFiles = {} } = await browserServices.storage.local.get({
                backgroundFiles: {}
            });
            for (const [id, file] of Object.entries(backgroundFiles)) {
                this.files.set(id, file);
            }
            this.initialized = true;
            this._initStorageListener();
            await this.enforceLimits();
        } catch (error) {
            console.error('[LocalFilesManager] init error:', error);
            this.initialized = true;
        }
    }

    _initStorageListener() {
        if (this._storageListenerInitialized) return;
        this._storageListenerInitialized = true;

        this._storageChangeHandler = (changes, areaName) => {
            if (areaName !== 'local' || !changes.backgroundFiles) return;

            const writeId = changes[LOCALFILES_WRITE_ID_KEY]?.newValue;
            if (writeId && this._ownWriteIds.delete(writeId)) return;

            const next = changes.backgroundFiles.newValue || {};
            this.files = new Map(Object.entries(next));

            this._emitChanged({ reason: 'storage' });
        };
        browserServices.storage.addChangeListener(this._storageChangeHandler);
    }

    _emitChanged(detail = {}) {
        try {
            if (typeof window !== 'undefined' && window?.dispatchEvent) {
                window.dispatchEvent(
                    new CustomEvent(LOCALFILES_CHANGED_EVENT, {
                        detail: {
                            ts: Date.now(),
                            ...detail
                        }
                    })
                );
            }
        } catch {}
    }

    async addFiles(fileList, { origin } = {}) {
        const results = [];
        const files = Array.from(fileList);
        const createdBlobUrls = [];
        const prepared = [];
        const added = [];

        for (const file of files) {
            if (!isImageFile(file)) {
                showNotification(t('bgInvalidFileWithName', { name: file.name }), 'error');
                continue;
            }

            if (file.size > LOCAL_FILES_CONFIG.maxSingleFileBytes) {
                showNotification(t('bgFileTooLargeWithName', { name: file.name }), 'error');
                continue;
            }

            let objectUrl;

            try {
                const id = generateFileId(file);

                objectUrl = URL.createObjectURL(file);
                createdBlobUrls.push(objectUrl);

                const fullBlob = file;
                const smallBlob = await compressImage(objectUrl, COMPRESSION_CONFIG.small);

                const fileData = {
                    format: 'image',
                    id,
                    lastUsed: new Date().toISOString(),
                    selected: false,
                    size: fullBlob.size + smallBlob.size,
                    position: { size: 'cover', x: '50%', y: '50%' }
                };

                prepared.push({ id, name: file.name, fullBlob, smallBlob, fileData });
            } catch (error) {
                console.error(`[LocalFilesManager] Failed to add file ${file.name}:`, error);
                showNotification(t('bgUploadFailedWithName', { name: file.name }), 'error');
            }
        }

        for (const url of createdBlobUrls) {
            try {
                URL.revokeObjectURL(url);
            } catch {}
        }

        await withLocalMediaWrite(async () => {
            if (!prepared.length) return;
            const latest = await this._readStoredFiles();
            const known = new Set(Object.keys(latest));
            for (const entry of prepared) {
                const { id, name, fullBlob, smallBlob, fileData } = entry;
                if (known.has(id)) {
                    showNotification(t('bgFileExistsWithName', { name }), 'info');
                    continue;
                }
                try {
                    await saveLocalFileBlobs(id, { full: fullBlob, small: smallBlob });
                    this.files.set(id, fileData);
                    known.add(id);
                    added.push(entry);
                } catch (error) {
                    console.error('[LocalFilesManager] Failed to store uploaded photo:', error);
                    showNotification(t('bgUploadFailedWithName', { name }), 'error');
                }
            }
            try {
                if (added.length)
                    await this._writeMetadata({ upsertIds: added.map(({ id }) => id) });
            } catch (error) {
                for (const { id, name } of added) {
                    this.files.delete(id);
                    try {
                        await deleteLocalFileBlobs(id);
                    } catch {}
                    showNotification(t('bgUploadFailedWithName', { name }), 'error');
                }
                throw error;
            }
        });
        await this.enforceLimits();

        for (const { id, name, fullBlob, smallBlob } of added) {
            const file = this.files.get(id);
            if (!file) continue;
            const scope = `file-${id}`;
            const urls = {
                full: blobUrlManager.create(fullBlob, scope),
                small: blobUrlManager.create(smallBlob, scope)
            };
            if (urls.full && urls.small) {
                results.push(createLocalFileBackground(id, file, urls));
                showNotification(t('bgUploadSuccessWithName', { name }), 'success');
            } else {
                releaseLocalFileUrls(urls);
            }
        }

        if (results.length > 0) {
            this._emitChanged({ action: 'add', count: results.length, origin });
        }

        return results;
    }

    async deleteFile(id, { silent = false, origin } = {}) {
        return withLocalMediaWrite(() => this._deleteFile(id, { silent, origin }));
    }

    async _deleteFile(id, { silent, origin }) {
        let fileSnapshot;
        let blobsSnapshot = null;

        try {
            fileSnapshot = (await this._readStoredFiles())[id];
            if (!fileSnapshot) return;
            blobsSnapshot = await getLocalFileBlobs(id);
            blobUrlManager.releaseScope(`file-${id}`);

            await deleteLocalFileBlobs(id);
            this.files.delete(id);
            await this._writeMetadata({ removeIds: [id] });

            this._emitChanged({ action: 'delete', id, origin });

            if (!silent) {
                showNotification(t('bgFileDeleted'), 'success');
            }
        } catch (error) {
            if (fileSnapshot) {
                this.files.set(id, fileSnapshot);
            }
            if (blobsSnapshot?.full && blobsSnapshot?.small) {
                try {
                    await saveLocalFileBlobs(id, blobsSnapshot);
                    await this._writeMetadata({ upsertIds: [id] });
                } catch (restoreError) {
                    console.error('[LocalFilesManager] Failed to roll back delete:', restoreError);
                }
            }
            console.error('[LocalFilesManager] Failed to delete file:', error);
            if (!silent) {
                showNotification(t('bgDeleteFailed'), 'error');
            }
        }
    }

    async exportFileForUndo(id) {
        await this.init();
        const file = this.files.get(id);
        if (!file) return null;

        try {
            const blobs = await getLocalFileBlobs(id);
            if (!blobs?.full || !blobs?.small) return null;
            return {
                id,
                file: { ...file },
                blobs: { full: blobs.full, small: blobs.small }
            };
        } catch (error) {
            console.error('[LocalFilesManager] exportFileForUndo error:', error);
            return null;
        }
    }

    async restoreExportedFile(exported) {
        await this.init();
        if (!exported?.id || !exported?.file || !exported?.blobs?.full || !exported?.blobs?.small)
            return false;

        const restored = await withLocalMediaWrite(() => this._restoreExportedFile(exported));
        if (restored) {
            await this.enforceLimits();
            this._emitChanged({ action: 'restore', id: exported.id });
        }
        return restored;
    }

    async _restoreExportedFile(exported) {
        try {
            if ((await this._readStoredFiles())[exported.id]) return true;
            await saveLocalFileBlobs(exported.id, exported.blobs);
        } catch (error) {
            console.error('[LocalFilesManager] restoreExportedFile error:', error);
            return false;
        }
        try {
            this.files.set(exported.id, {
                ...exported.file,
                lastUsed: new Date().toISOString()
            });
            await this._writeMetadata({ upsertIds: [exported.id] });
            return true;
        } catch (error) {
            this.files.delete(exported.id);
            try {
                await deleteLocalFileBlobs(exported.id);
            } catch {}
            console.error('[LocalFilesManager] restoreExportedFile error:', error);
            return false;
        }
    }

    async getAllFileIds() {
        await this.init();
        return Array.from(this.files.keys());
    }

    async getFile(
        id,
        scope = 'file',
        { releaseOld = false, includeFull = true, includeSmall = true } = {}
    ) {
        await this.init();

        if (!this.files.has(id)) return null;

        if (releaseOld) {
            blobUrlManager.releaseScope(scope);
        }

        const file = this.files.get(id);

        const urls = await resolveLocalFileUrls(id, scope, {
            includeFull,
            includeSmall
        });

        const hasRequired =
            (!includeFull || Boolean(urls.full)) && (!includeSmall || Boolean(urls.small));

        if (hasRequired) {
            return createLocalFileBackground(id, file, urls);
        }

        releaseLocalFileUrls(urls);

        console.warn('[LocalFilesManager] File store miss, cleaning up metadata:', id);
        this._removeMissingFiles([id]);

        return null;
    }

    async getAllFiles(
        scope = 'file-list',
        releaseOld = false,
        { includeFull = true, includeSmall = true } = {}
    ) {
        if (releaseOld) {
            blobUrlManager.releaseScope(scope);
        }

        const results = [];
        const toDelete = [];

        for (const [id, file] of this.files) {
            const urls = await resolveLocalFileUrls(id, scope, {
                includeFull,
                includeSmall
            });

            const hasRequired =
                (!includeFull || Boolean(urls.full)) && (!includeSmall || Boolean(urls.small));

            if (hasRequired) {
                results.push(createLocalFileBackground(id, file, urls));
            } else {
                toDelete.push(id);
                releaseLocalFileUrls(urls);
            }
        }

        if (toDelete.length > 0) {
            console.warn(
                '[LocalFilesManager] Cleaning up orphaned metadata for missing cache entries:',
                toDelete.join(',')
            );
            this._removeMissingFiles(toDelete);
        }

        return results;
    }

    async getRandomFile(scope = null) {
        const ids = Array.from(this.files.keys());
        if (ids.length === 0) return null;

        const targetScope = scope || `random-bg-${++this._bgScopeSeq}`;
        const attempts = Math.min(3, ids.length);

        for (let i = 0; i < attempts; i++) {
            const randomIndex = Math.floor(Math.random() * ids.length);
            const id = ids[randomIndex];
            const file = this.files.get(id);

            const urls = await resolveLocalFileUrls(id, targetScope);

            if (urls.full && urls.small) {
                return createLocalFileBackground(id, file, urls);
            }

            releaseLocalFileUrls(urls);
            ids.splice(randomIndex, 1);
        }

        return null;
    }

    async selectFile(id) {
        if (this.files.has(id)) {
            await this.saveToStorage({
                selectedId: id,
                selectedLastUsed: new Date().toISOString()
            });
        }
    }

    async getSelectedFile(scope = null) {
        const targetScope = scope || `selected-bg-${++this._bgScopeSeq}`;

        for (const [id, file] of this.files) {
            if (file.selected) {
                const urls = await resolveLocalFileUrls(id, targetScope);

                if (urls.full && urls.small) {
                    return createLocalFileBackground(id, file, urls);
                }

                releaseLocalFileUrls(urls);
            }
        }
        return null;
    }

    get count() {
        return this.files.size;
    }

    async measureStoredFileSize(id) {
        return getLocalFileSize(id);
    }

    async enforceLimits() {
        let metadataUpdated = false;
        const updatedIds = [];

        for (const [id, file] of Array.from(this.files.entries())) {
            if (typeof file.size !== 'number') {
                const size = await this.measureStoredFileSize(id);
                if (size === 0) {
                    await this.deleteFile(id, { silent: true });
                    continue;
                }
                file.size = size;
                metadataUpdated = true;
                updatedIds.push(id);
            }
        }

        if (metadataUpdated) {
            await this.saveToStorage({ upsertIds: updatedIds });
        }

        const entries = Array.from(this.files.entries()).sort((a, b) => {
            const aTime = new Date(a[1].lastUsed || 0).getTime();
            const bTime = new Date(b[1].lastUsed || 0).getTime();
            return bTime - aTime;
        });

        let totalBytes = entries.reduce((sum, [, file]) => sum + (file.size || 0), 0);
        const toRemove = [];

        while (
            entries.length > LOCAL_FILES_CONFIG.maxCount ||
            totalBytes > LOCAL_FILES_CONFIG.maxTotalBytes
        ) {
            const entry = entries.pop();
            if (!entry) break;
            const [id, file] = entry;
            toRemove.push(id);
            totalBytes -= file.size || 0;
        }

        if (toRemove.length > 0) {
            for (const id of toRemove) {
                await this.deleteFile(id, { silent: true });
            }
            showNotification(t('bgCleanupNotice'), 'info');
        }
    }

    async _readStoredFiles() {
        const { backgroundFiles } = await browserServices.storage.local.get({
            backgroundFiles: {}
        });
        return backgroundFiles && typeof backgroundFiles === 'object' ? backgroundFiles : {};
    }

    _removeMissingFiles(ids) {
        // A read can see an older directory while backup restore is replacing its blobs.
        void withLocalMediaWrite(async () => {
            const stored = await this._readStoredFiles();
            const removeIds = [];
            for (const id of ids) {
                if (!stored[id] || (await getLocalFileBlobs(id))) continue;
                removeIds.push(id);
            }
            if (removeIds.length) {
                await this._writeMetadata({ removeIds });
                for (const id of removeIds) this.files.delete(id);
            }
        }).catch((error) => {
            console.error('[LocalFilesManager] Failed to save after cache miss cleanup:', error);
        });
    }

    async saveToStorage(options) {
        return withLocalMediaWrite(() => this._writeMetadata(options));
    }

    async _writeMetadata({ upsertIds, removeIds = [], selectedId, selectedLastUsed } = {}) {
        const hasSelectionUpdate = typeof selectedId === 'string' && selectedId.length > 0;
        const removals = new Set(Array.isArray(removeIds) ? removeIds.filter(Boolean) : []);
        const idsToUpsert = Array.isArray(upsertIds)
            ? upsertIds
            : hasSelectionUpdate || removals.size > 0
              ? []
              : Array.from(this.files.keys());
        const upserts = {};
        for (const id of idsToUpsert) {
            const file = this.files.get(id);
            if (id && file) upserts[id] = file;
        }
        const writeId = `${Date.now()}-${Math.random()}`;
        this._ownWriteIds.add(writeId);
        if (this._ownWriteIds.size > MAX_TRACKED_WRITE_IDS) {
            this._ownWriteIds.delete(this._ownWriteIds.values().next().value);
        }
        try {
            const latest = await this._readStoredFiles();
            let backgroundFiles = { ...latest, ...upserts };
            for (const id of removals) {
                delete backgroundFiles[id];
            }
            if (hasSelectionUpdate && backgroundFiles[selectedId]) {
                backgroundFiles = Object.fromEntries(
                    Object.entries(backgroundFiles).map(([id, file]) => [
                        id,
                        {
                            ...file,
                            selected: id === selectedId,
                            ...(id === selectedId && selectedLastUsed
                                ? { lastUsed: selectedLastUsed }
                                : {})
                        }
                    ])
                );
            }
            await browserServices.storage.local.set({
                backgroundFiles,
                [LOCALFILES_WRITE_ID_KEY]: writeId
            });
            for (const [id, file] of Object.entries(backgroundFiles)) {
                if (!this.files.has(id)) this.files.set(id, file);
            }
            if (hasSelectionUpdate && backgroundFiles[selectedId]) {
                for (const [id, file] of this.files) {
                    file.selected = id === selectedId;
                    if (file.selected) file.lastUsed = backgroundFiles[id].lastUsed;
                }
            }
        } catch (error) {
            this._ownWriteIds.delete(writeId);
            throw error;
        }
    }
}

export const localFilesManager = new LocalFilesManager();
