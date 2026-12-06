import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strToU8, unzipSync, zipSync, Zip, ZipPassThrough } from 'fflate';
import { BackupManager } from '../scripts/platform/backup-manager.js';
import { SCHEMA_NAME, STAGING_DB_CONFIG } from '../scripts/platform/backup-core.js';
import { browserServices } from '../scripts/platform/browser-services.js';
import { IS_SAFARI, PLATFORM } from '../scripts/platform/target.js';
import { registerDataContent } from '../scripts/domains/settings/content-data.js';
import { libraryStore } from '../scripts/domains/backgrounds/library-store.js';
import { buildIconCacheKey } from '../scripts/shared/text.js';
import { WebDAVClient } from '../scripts/shared/webdav-client.js';

const localDb = 'aura-tab-local-files';
const assetsDb = 'aura-tab-assets';
const iconDb = 'aura-tab-icon-cache';
const localPath = IS_SAFARI ? 'idb/local-media' : 'idb/local-files';

function media(id, contents = 'image') {
    const fullBlob = new Blob([contents]);
    const smallBlob = new Blob(['preview']);
    return { id, fullBlob, smallBlob, size: fullBlob.size + smallBlob.size };
}

// Keep IDB reads and commits asynchronous and make an aborted transaction discard its writes.
// The code under test still unzips a real archive and drives the extension's storage adapters.
function backupIO(manager, { failWrite, seed = {} } = {}) {
    const stores = new Map(
        Object.entries(seed).map(([name, entries]) => [
            name,
            new Map(entries.map((entry) => [entry.id ?? entry.cacheKey, entry]))
        ])
    );
    class Transaction {
        pending = 0;
        done = false;
        error = null;

        constructor(existing, isStaging) {
            this.existing = existing;
            this.rows = isStaging ? existing : new Map(existing);
            this.isStaging = isStaging;
            queueMicrotask(() => this.checkComplete());
        }

        checkComplete() {
            if (this.done || this.pending) return;
            this.done = true;
            if (!this.isStaging) {
                this.existing.clear();
                for (const [key, value] of this.rows) this.existing.set(key, value);
            }
            this.oncomplete?.();
        }

        request(operation) {
            const request = {};
            this.pending++;
            queueMicrotask(() => {
                if (this.done) return;
                this.pending--;
                try {
                    request.result = operation();
                } catch (error) {
                    request.error = error;
                    this.error = error;
                    request.onerror?.();
                    this.onerror?.({ target: request });
                    this.abort();
                    return;
                }
                request.onsuccess?.();
                this.checkComplete();
            });
            return request;
        }

        abort() {
            this.done = true;
            queueMicrotask(() => this.onabort?.());
        }

        objectStore() {
            return {
                get: (key) => this.request(() => this.rows.get(key)),
                getKey: (key) => this.request(() => (this.rows.has(key) ? key : undefined)),
                getAllKeys: () => this.request(() => [...this.rows.keys()]),
                getAll: () => this.request(() => [...this.rows.values()]),
                clear: () => this.request(() => this.rows.clear()),
                delete: (key) => this.request(() => this.rows.delete(key)),
                put: (entry) =>
                    this.request(() => {
                        if (failWrite?.(entry))
                            throw new DOMException('Write unavailable', 'QuotaExceededError');
                        this.rows.set(entry.path ?? entry.cacheKey ?? entry.id, entry);
                    })
            };
        }
    }
    vi.stubGlobal('IDBTransaction', Transaction);
    const database = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return {
            transaction: () =>
                new Transaction(stores.get(name), name.startsWith(STAGING_DB_CONFIG.dbName)),
            close: () => {}
        };
    };
    vi.stubGlobal('indexedDB', {
        databases: async () => [...stores.keys()].map((name) => ({ name })),
        open: (name) => {
            const request = { result: database(name) };
            queueMicrotask(() => request.onsuccess());
            return request;
        }
    });
    vi.spyOn(manager, '_openDatabase').mockImplementation(async (name) => database(name));
    vi.spyOn(manager, '_deleteStagingDb').mockImplementation(async (name) => stores.delete(name));
    return (name) => [...(stores.get(name)?.values() ?? [])];
}

function incomingArchive({ size = 5, full = true, sync = { preferredSearchEngine: 'bing' } } = {}) {
    const index = {
        id: 'incoming',
        smallBlob: { _blobRef: 'preview.bin', size: 7 }
    };
    if (full) index.fullBlob = { _blobRef: 'original.bin', size };
    const files = {
        'meta.json': strToU8(
            JSON.stringify({ schema: SCHEMA_NAME, schemaVersion: 1, platform: PLATFORM })
        ),
        'storage/sync.json': strToU8(JSON.stringify(sync)),
        'storage/local.json': strToU8(
            JSON.stringify({
                backgroundFiles: { incoming: { id: 'incoming', name: 'Coast.jpg' } }
            })
        ),
        [`${localPath}/index.json`]: strToU8(JSON.stringify([index])),
        [`${localPath}/original.bin`]: strToU8('image'),
        [`${localPath}/preview.bin`]: strToU8('preview')
    };
    if (!IS_SAFARI) {
        files['idb/assets/index.json'] = strToU8(JSON.stringify([{ id: 'incoming-asset' }]));
    }
    return new Blob([zipSync(files)]);
}

async function originalSettings() {
    await browserServices.storage.sync.set({ preferredSearchEngine: 'google' });
    await browserServices.storage.local.set({ backgroundFiles: { original: { id: 'original' } } });
    return {
        sync: await browserServices.api.storage.sync.get(null),
        local: await browserServices.api.storage.local.get(null)
    };
}

beforeEach(() => {
    vi.stubGlobal('Blob', NodeBlob);
});

async function loadLocalMediaModules() {
    // Each backupIO fixture provides a new database. Don't reuse a LocalFilesManager
    // module that holds a connection to a previous fixture, or a separate lock queue.
    vi.resetModules();
    return {
        BackupManager: (await import('../scripts/platform/backup-manager.js')).BackupManager,
        localFilesManager: (await import('../scripts/domains/backgrounds/source-local.js'))
            .localFilesManager
    };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

describe('full backup restore', () => {
    it.each([{ size: 6 }, { full: false }])(
        'leaves settings and media intact for an inconsistent archive %j',
        async (archiveOptions) => {
            const before = await originalSettings();
            const manager = new BackupManager();
            const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
            const result = await manager.restoreFromBackup(incomingArchive(archiveOptions));
            expect(await browserServices.api.storage.sync.get(null)).toEqual(before.sync);
            expect(await browserServices.api.storage.local.get(null)).toEqual(before.local);
            expect(read(localDb).map(({ id }) => id)).toEqual(['original']);
            expect(result).toEqual({ success: false, error: 'backup_integrity_check_failed' });
        }
    );

    it('does not leave settings or an earlier media store changed after an IDB write abort', async () => {
        const before = await originalSettings();
        const manager = new BackupManager();
        const read = backupIO(manager, {
            seed: { [localDb]: [media('original')], [assetsDb]: [{ id: 'original-asset' }] },
            failWrite: (entry) => entry.id === 'incoming'
        });
        const result = await manager.restoreFromBackup(incomingArchive());
        expect(result.success).toBe(false);
        expect(result.error).toBe('Write unavailable');
        expect(await browserServices.api.storage.sync.get(null)).toEqual(before.sync);
        expect(await browserServices.api.storage.local.get(null)).toEqual(before.local);
        expect(read(localDb).map(({ id }) => id)).toEqual(['original']);
        expect(read(assetsDb).map(({ id }) => id)).toEqual(['original-asset']);
    });

    it('reverts a completed settings write when the subsequent local write fails', async () => {
        const before = await originalSettings();
        const manager = new BackupManager();
        const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
        chrome.storage.local.set.mockRejectedValueOnce(new Error('Local storage unavailable'));
        const result = await manager.restoreFromBackup(incomingArchive());
        expect(result).toEqual({ success: false, error: 'Local storage unavailable' });
        expect(await browserServices.api.storage.sync.get(null)).toEqual(before.sync);
        expect(await browserServices.api.storage.local.get(null)).toEqual(before.local);
        expect(read(localDb).map(({ id }) => id)).toEqual(['original']);
    });

    it('commits a usable settings and media pair for an ordinary archive', async () => {
        await originalSettings();
        const manager = new BackupManager();
        const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
        expect(await manager.restoreFromBackup(incomingArchive())).toEqual({ success: true });
        expect(await browserServices.storage.sync.get('preferredSearchEngine')).toEqual({
            preferredSearchEngine: 'bing'
        });
        expect(await browserServices.storage.local.get('backgroundFiles')).toEqual({
            backgroundFiles: { incoming: { id: 'incoming', name: 'Coast.jpg' } }
        });
        expect(read(localDb).map(({ id }) => id)).toEqual(['incoming']);
        await expect(read(localDb)[0].fullBlob.text()).resolves.toBe('image');
    });

    it('does not pick a winning payload when an older export contains duplicate ZIP members', async () => {
        const before = await originalSettings();
        const manager = new BackupManager();
        const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
        const entries = unzipSync(new Uint8Array(await incomingArchive().arrayBuffer()));
        const chunks = [];
        const zip = new Zip((error, chunk) => {
            if (error) throw error;
            chunks.push(chunk);
        });
        const append = (name, bytes) => {
            const file = new ZipPassThrough(name);
            zip.add(file);
            file.push(bytes, true);
        };
        for (const [name, bytes] of Object.entries(entries)) append(name, bytes);
        append(`${localPath}/preview.bin`, strToU8('picture'));
        zip.end();
        const result = await manager.restoreFromBackup(new Blob(chunks));
        expect(result).toEqual({ success: false, error: 'backup_integrity_check_failed' });
        expect(await browserServices.api.storage.local.get(null)).toEqual(before.local);
        expect(read(localDb).map(({ id }) => id)).toEqual(['original']);
    });

    it.runIf(!IS_SAFARI)('round-trips icons for URLs with the same long path prefix', async () => {
        const manager = new BackupManager();
        const page = `https://news.example.test/topics/${'a'.repeat(128)}`;
        const cacheKeys = ['first', 'other'].map((id) => buildIconCacheKey(`${page}?id=${id}`));
        const read = backupIO(manager, {
            seed: {
                [iconDb]: cacheKeys.map((cacheKey, i) => ({
                    cacheKey,
                    blob: new Blob([['first', 'other'][i]])
                }))
            }
        });
        const archive = await manager.createBackup();
        expect(await manager.restoreFromBackup(archive)).toEqual({ success: true });
        expect(
            await Promise.all(
                read(iconDb).map(async (entry) => [entry.cacheKey, await entry.blob.text()])
            )
        ).toEqual([
            [cacheKeys[0], 'first'],
            [cacheKeys[1], 'other']
        ]);
    });

    it.runIf(!IS_SAFARI)(
        'keeps restore successful if the optional cache fails after durable writes',
        async () => {
            await originalSettings();
            const manager = new BackupManager();
            const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
            const open = manager._openDatabase.getMockImplementation();
            let observed;
            manager._openDatabase.mockImplementation(async (name) => {
                if (name !== iconDb) return open(name);
                observed = {
                    rows: read(localDb).map(({ id }) => id),
                    meta: await browserServices.storage.local.get('backgroundFiles')
                };
                throw new Error('Optional cache unavailable');
            });
            await expect(manager.restoreFromBackup(incomingArchive())).resolves.toEqual({
                success: true
            });
            expect(observed).toEqual({
                rows: ['incoming'],
                meta: { backgroundFiles: { incoming: { id: 'incoming', name: 'Coast.jpg' } } }
            });
        }
    );

    it('applies a second tab’s local-file Undo after an already writing restore finishes', async () => {
        const { BackupManager, localFilesManager } = await loadLocalMediaModules();
        await originalSettings();
        const manager = new BackupManager();
        const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
        await browserServices.storage.local.set({
            backgroundFiles: { original: { id: 'original', size: 12 } }
        });
        await localFilesManager.init();
        const replace = manager._replaceRequiredStore.bind(manager);
        let undo;
        vi.spyOn(manager, '_replaceRequiredStore').mockImplementation(
            async (db, store, entries, ...args) => {
                const previous = await replace(db, store, entries, ...args);
                if (entries[0]?.id === 'incoming') {
                    undo = localFilesManager.restoreExportedFile({
                        id: 'second-tab',
                        file: { id: 'second-tab', size: 12 },
                        blobs: { full: new Blob(['photo']), small: new Blob(['preview']) }
                    });
                }
                return previous;
            }
        );
        const result = await manager.restoreFromBackup(incomingArchive());
        expect(result).toEqual({ success: true });
        await expect(undo).resolves.toBe(true);
        expect(
            (await browserServices.storage.local.get('backgroundFiles')).backgroundFiles
        ).toMatchObject({ incoming: { id: 'incoming' }, 'second-tab': { id: 'second-tab' } });
        expect(
            read(localDb)
                .map(({ id }) => id)
                .sort()
        ).toEqual(['incoming', 'second-tab']);
    });

    it('does not enter backup replacement while a local photo Undo still owns its pending metadata write', async () => {
        const { BackupManager, localFilesManager } = await loadLocalMediaModules();
        await originalSettings();
        const manager = new BackupManager();
        const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
        await browserServices.storage.local.set({
            backgroundFiles: { original: { id: 'original', size: 12 } }
        });
        await localFilesManager.init();
        const rawSet = chrome.storage.local.set.getMockImplementation();
        const defer = () => {
            let resolve;
            const promise = new Promise((done) => {
                resolve = done;
            });
            return { promise, resolve };
        };
        const metadataStarted = defer();
        const releaseMetadata = defer();
        const validated = defer();
        const replace = vi.spyOn(manager, '_replaceRequiredStore');
        chrome.storage.local.set.mockImplementation(async (updates) => {
            if (Object.hasOwn(updates, 'backgroundFilesWriteId')) {
                metadataStarted.resolve();
                await releaseMetadata.promise;
            }
            return rawSet(updates);
        });
        const undo = localFilesManager.restoreExportedFile({
            id: 'paired-write',
            file: { id: 'paired-write', size: 12 },
            blobs: { full: new Blob(['photo']), small: new Blob(['preview']) }
        });
        let restore;
        try {
            await metadataStarted.promise;
            expect(read(localDb).map(({ id }) => id)).toContain('paired-write');
            expect(
                (await browserServices.storage.local.get('backgroundFiles')).backgroundFiles
            ).not.toHaveProperty('paired-write');
            restore = manager.restoreFromBackup(incomingArchive(), {
                onProgress: ({ stage, percent }) => {
                    if (stage === 'validate' && percent === 55) validated.resolve();
                }
            });
            await validated.promise;
            // All mock database/storage operations settle in microtasks unless deliberately held.
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(replace).not.toHaveBeenCalled();
        } finally {
            releaseMetadata.resolve();
            await Promise.allSettled([undo, restore]);
            chrome.storage.local.set.mockImplementation(rawSet);
        }
        await expect(undo).resolves.toBe(true);
        await expect(restore).resolves.toEqual({
            success: false,
            error: 'restore_local_media_changed'
        });
        expect(read(localDb).map(({ id }) => id)).toContain('paired-write');
        expect(
            (await browserServices.storage.local.get('backgroundFiles')).backgroundFiles
        ).toHaveProperty('paired-write');
    });

    it('does not erase a second tab’s newly favorited local background', async () => {
        await originalSettings();
        const manager = new BackupManager();
        const read = backupIO(manager, { seed: { [localDb]: [media('original')] } });
        const replace = manager._replaceRequiredStore.bind(manager);
        vi.spyOn(manager, '_replaceRequiredStore').mockImplementation(async (...args) => {
            const previous = await replace(...args);
            if (args[2][0]?.id === 'incoming') {
                expect(
                    await libraryStore.addLocalFavoriteFromBackground({
                        id: 'original',
                        file: { id: 'original' }
                    })
                ).toBe(true);
            }
            return previous;
        });
        await expect(manager.restoreFromBackup(incomingArchive())).resolves.toEqual({
            success: false,
            error: 'restore_local_media_changed'
        });
        expect(await browserServices.storage.local.get('libraryItems')).toMatchObject({
            libraryItems: { original: { localFileId: 'original' } }
        });
        expect(read(localDb).map(({ id }) => id)).toEqual(['original']);
    });

    it('releases the temporary cloud backup file if opening its writer fails', async () => {
        const removeEntry = vi.fn();
        const getFileHandle = vi.fn(async () => ({
            createWritable: async () => {
                throw new Error('No writable file available');
            }
        }));
        vi.stubGlobal('navigator', {
            ...navigator,
            storage: {
                getDirectory: async () => ({
                    getDirectoryHandle: async () => ({ getFileHandle, removeEntry })
                })
            }
        });
        await expect(new BackupManager().createBackupForUpload()).rejects.toThrow(
            'No writable file available'
        );
        expect(removeEntry).toHaveBeenCalledExactlyOnceWith(getFileHandle.mock.calls[0][0]);
    });

    it.skipIf(IS_SAFARI)(
        'does not remove the chunks of a Chrome edit that is still publishing during restore',
        async () => {
            const { store } = await import('../scripts/domains/quicklinks/store.js');
            const { BackupManager } = await import('../scripts/platform/backup-manager.js');
            const initial = new store.constructor();
            const reopened = new store.constructor();
            const seed = (name, title) => ({
                quicklinksItems: ['__SYSTEM_PHOTOS__', '__SYSTEM_SETTINGS__', 'qlink_restore'],
                quicklinksDockPins: ['qlink_restore'],
                quicklinksActiveSet: name,
                [`quicklinksChunkSet_${name}_index`]: [`quicklinksChunkSet_${name}_0`],
                [`quicklinksChunkSet_${name}_0`]: {
                    qlink_restore: { _id: 'qlink_restore', title, url: 'https://example.test/' }
                }
            });
            await browserServices.storage.sync.set(seed('live', 'Live'));
            await initial.init();
            const manager = new BackupManager();
            backupIO(manager, { seed: { [localDb]: [media('original')] } });
            const rawSet = chrome.storage.sync.set.getMockImplementation();
            let readyToPublish;
            let finishEdit;
            const publishing = new Promise((resolve) => {
                readyToPublish = resolve;
            });
            const release = new Promise((resolve) => {
                finishEdit = resolve;
            });
            chrome.storage.sync.set.mockImplementation(async (patch) => {
                if (
                    patch.quicklinksActiveSet &&
                    !['live', 'archive'].includes(patch.quicklinksActiveSet)
                ) {
                    readyToPublish();
                    await release;
                }
                return rawSet(patch);
            });
            const editing = initial.updateItem('qlink_restore', {
                title: 'Edited in the other tab'
            });
            let restore;
            try {
                await Promise.race([
                    publishing,
                    editing.then(() => {
                        throw new Error('Expected the new chunk set to be staged');
                    })
                ]);
                let stagedRestore;
                const restoreWasValidated = new Promise((resolve) => {
                    stagedRestore = resolve;
                });
                restore = manager.restoreFromBackup(
                    incomingArchive({ sync: seed('archive', 'Restored') }),
                    {
                        onProgress: ({ stage, percent }) => {
                            if (stage === 'validate' && percent === 55) stagedRestore();
                        }
                    }
                );
                await restoreWasValidated;
                await new Promise((resolve) => setTimeout(resolve, 0));
            } finally {
                finishEdit();
                await Promise.allSettled([editing, restore]);
                chrome.storage.sync.set.mockImplementation(rawSet);
                initial.destroy();
            }
            try {
                await expect(restore).resolves.toEqual({ success: true });
                await reopened.init();
                expect(reopened.getItem('qlink_restore')?.title).toBe('Restored');
            } finally {
                reopened.destroy();
            }
        }
    );
});

function dav(remoteDir) {
    return new WebDAVClient({
        baseUrl: 'https://dav.example.test',
        username: 'reader',
        password: '',
        remoteDir
    });
}

function listResponse(path, filename, prefix = 'd') {
    return new Response(
        `<${prefix}:multistatus xmlns:${prefix}="DAV:"><${prefix}:response>
      <${prefix}:href>${path}/${filename}</${prefix}:href>
      <${prefix}:propstat><${prefix}:status>HTTP/1.1 200 OK</${prefix}:status>
      <${prefix}:prop><${prefix}:getcontentlength>6</${prefix}:getcontentlength></${prefix}:prop>
      </${prefix}:propstat></${prefix}:response></${prefix}:multistatus>`,
        { status: 207 }
    );
}

async function settings() {
    const container = document.body.appendChild(document.createElement('div'));
    let render;
    registerDataContent({
        registerContentRenderer: (_pane, renderer) => {
            render = renderer;
        }
    });
    await render(container, { isCurrent: () => false });
    const control = (id) => container.querySelector(`#${id}`);
    control('webdavServerUrl').value = 'https://dav.example.test';
    control('webdavUsername').value = 'reader';
    const folder = (name) => {
        control('webdavRemoteDir').value = name;
        control('webdavRemoteDir').dispatchEvent(new Event('input', { bubbles: true }));
    };
    return { container, control, folder };
}

describe('WebDAV collection and settings ownership', () => {
    it('finds backups using a valid DAV namespace prefix and missing optional metadata', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => listResponse('/AuraTabBackups', 'coast%20trip.zip', 'dav'))
        );
        await expect(dav().listFiles()).resolves.toEqual([
            expect.objectContaining({ filename: 'coast trip.zip', contentLength: 6 })
        ]);
    });

    it('keeps the result of the newest listing when the earlier server response arrives late', async () => {
        const { container, control, folder } = await settings();
        let deliverEarlier;
        const oldList = new Promise((resolve) => {
            deliverEarlier = resolve;
        });
        const ordinaryList = (path, filename) =>
            new Response(
                `<multistatus xmlns="DAV:">
            <response><href>${path}/${filename}</href><resourcetype/></response>
            </multistatus>`,
                { status: 207 }
            );
        // Use complete legacy-compatible responses so this test isolates view ownership.
        const fetch = vi
            .fn()
            .mockImplementationOnce(() => oldList)
            .mockResolvedValueOnce(ordinaryList('/Current', 'current.zip'));
        vi.stubGlobal('fetch', fetch);
        folder('Earlier');
        control('webdavRefreshList').click();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        folder('Current');
        control('webdavRefreshList').click();
        await vi.waitFor(() =>
            expect(container.querySelector('.webdav-version-name')?.textContent).toBe('current.zip')
        );
        const earlier = ordinaryList('/Earlier', 'earlier.zip');
        const onRead = vi.spyOn(earlier.body, 'pipeThrough');
        deliverEarlier(earlier);
        await vi.waitFor(() => {
            expect(fetch.mock.calls[0][1].signal.aborted || onRead.mock.calls.length > 0).toBe(
                true
            );
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(container.querySelector('.webdav-version-name')?.textContent).toBe('current.zip');
    });

    it('removes old restore and delete controls as soon as the configured collection changes', async () => {
        const { container, control, folder } = await settings();
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(
                        `<multistatus xmlns="DAV:"><response>
            <href>/Original/same-name.zip</href><resourcetype/></response></multistatus>`,
                        { status: 207 }
                    )
            )
        );
        folder('Original');
        control('webdavRefreshList').click();
        await vi.waitFor(() =>
            expect(container.querySelector('.webdav-delete-btn')).not.toBeNull()
        );
        folder('Another');
        expect(container.querySelector('.webdav-delete-btn')).toBeNull();
        expect(container.querySelector('.webdav-restore-btn')).toBeNull();
    });

    it('shows a load error rather than saying no versions when the server is unavailable', async () => {
        const { control } = await settings();
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(null, { status: 503 }))
        );
        control('webdavRefreshList').click();
        await vi.waitFor(() =>
            expect(control('webdavVersionsList').textContent).toContain('webdavListFailed')
        );
    });

    it('uses the same-origin canonical folder and an upload that cannot overwrite existing names', async () => {
        const scan = new Response(null, { status: 207 });
        Object.defineProperty(scan, 'url', {
            value: 'https://dav.example.test/canonical/Photos%20%23%20Trips/'
        });
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(scan)
            .mockResolvedValueOnce(new Response(null, { status: 201 }));
        vi.stubGlobal('fetch', fetch);
        const client = dav('Photos # Trips');
        expect(await client.ensureDir()).toBe(true);
        expect(await client.putFile('backup.zip', new Blob(['zip']))).toBe(true);
        expect(fetch.mock.calls[0][0]).toBe('https://dav.example.test/Photos%20%23%20Trips/');
        expect(fetch.mock.calls[1]).toEqual([
            'https://dav.example.test/canonical/Photos%20%23%20Trips/backup.zip',
            expect.objectContaining({
                redirect: 'error',
                headers: expect.objectContaining({ 'If-None-Match': '*' })
            })
        ]);
    });

    it('cancels an unused HTTP error body before retrying a cloud upload', async () => {
        const cancel = vi.fn();
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 503 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }));
        vi.stubGlobal('fetch', fetch);
        expect(await dav().putFile('coast.zip', new Blob(['archive']))).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(cancel).toHaveBeenCalledOnce();
    });
});
