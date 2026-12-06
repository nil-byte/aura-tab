import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseBackupManager, LOCAL_FILES_IDB_CONFIG } from '../scripts/platform/backup-core.js';
import { browserServices } from '../scripts/platform/browser-services.js';
import { WebDAVClient } from '../scripts/shared/webdav-client.js';
import { registerDataContent } from '../scripts/domains/settings/content-data.js';

function requestFor(result) {
    const request = { result };
    queueMicrotask(() => request.onsuccess?.());
    return request;
}

function backupFixture(records, keys = [...records.keys()]) {
    const manager = new BaseBackupManager();
    manager._getPlatform = () => 'fixture';
    manager._getIdbConfigs = () => ({ localFiles: LOCAL_FILES_IDB_CONFIG });
    manager._getExportStages = () => [
        { configKey: 'localFiles', basePath: 'idb/local-files', startPercent: 10, spanPercent: 80 }
    ];
    const get = vi.fn((key) => requestFor(records.get(key)));
    const transaction = vi.fn(() => ({
        objectStore: () => ({ getAllKeys: () => requestFor(keys), get })
    }));
    manager._openDatabase = vi.fn(async () => ({ transaction, close: vi.fn() }));
    const files = new Map();
    manager._addFileToZip = (_zip, path, bytes) => files.set(path, new TextDecoder().decode(bytes));
    manager._addBlobToZip = vi.fn();
    return { manager, transaction, get, files };
}

function record(id) {
    const image = new Blob(['fixture image']);
    return { id, fullBlob: image, smallBlob: image };
}

function dav() {
    return new WebDAVClient({
        baseUrl: 'https://dav.example.test',
        username: 'test',
        password: ''
    });
}

function mockBodyThatStallsAfterHeaders(status) {
    let bodyStarted = false;
    const fetch = vi.fn(async (_url, { signal }) => {
        const body = () => {
            bodyStarted = true;
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
        };
        return { status, ok: true, headers: new Headers(), text: body, blob: body };
    });
    vi.stubGlobal('fetch', fetch);
    return { fetch, bodyStarted: () => bodyStarted };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

describe('required backup media', () => {
    it('reads every required media record from a single IDB transaction', async () => {
        const { manager, transaction, files } = backupFixture(
            new Map([
                ['a', record('a')],
                ['b', record('b')]
            ])
        );
        await manager._appendBackupDataToZipper({}, {}, '');
        expect(JSON.parse(files.get('idb/local-files/index.json'))).toHaveLength(2);
        expect(transaction).toHaveBeenCalledTimes(1);
    });

    it('fails instead of silently skipping an enumerated required record that is missing', async () => {
        const { manager } = backupFixture(new Map([['a', record('a')]]), ['a', 'missing']);
        await expect(manager._appendBackupDataToZipper({}, {}, '')).rejects.toThrow(
            'backup_media_inconsistent'
        );
    });

    it.each([
        { backgroundFiles: { missing: { id: 'missing' } } },
        { libraryItems: { favorite: { kind: 'local', localFileId: 'missing' } } },
        { currentBackground: { id: 'missing', file: { id: 'missing' } } }
    ])('rejects dangling local-media references in %j', async (metadata) => {
        await browserServices.storage.local.set(metadata);
        const { manager, files } = backupFixture(new Map([['a', record('a')]]));
        await expect(manager._appendBackupDataToZipper({}, {}, '')).rejects.toThrow(
            'backup_media_inconsistent'
        );
        expect(files.has('meta.json')).toBe(false);
    });

    it('rejects a referenced record missing its original Blob', async () => {
        await browserServices.storage.local.set({ backgroundFiles: { a: { id: 'a' } } });
        const { manager } = backupFixture(new Map([['a', { ...record('a'), fullBlob: null }]]));
        await expect(manager._appendBackupDataToZipper({}, {}, '')).rejects.toThrow(
            'backup_media_inconsistent'
        );
    });

    it('exports matching metadata and both blobs', async () => {
        await browserServices.storage.local.set({ backgroundFiles: { a: { id: 'a' } } });
        const { manager, files } = backupFixture(new Map([['a', record('a')]]));
        await manager._appendBackupDataToZipper({}, {}, '');
        expect(JSON.parse(files.get('idb/local-files/index.json'))).toEqual([
            expect.objectContaining({
                id: 'a',
                fullBlob: expect.objectContaining({ size: 13 }),
                smallBlob: expect.objectContaining({ size: 13 })
            })
        ]);
        expect(files.has('meta.json')).toBe(true);
    });
});

describe('restore staging', () => {
    it('opens and cleans up only its own staging database, including early validation failure', async () => {
        const managers = [new BaseBackupManager(), new BaseBackupManager()];
        for (const manager of managers) {
            vi.spyOn(manager, '_openDatabase').mockResolvedValue({ close: vi.fn() });
            vi.spyOn(manager, '_streamUnzipToStaging').mockResolvedValue();
            vi.spyOn(manager, '_getStagingFile').mockResolvedValue(null);
            vi.spyOn(manager, '_deleteStagingDb').mockResolvedValue();
        }
        const results = await Promise.all(
            managers.map((manager) => manager.restoreFromBackup(new Blob()))
        );
        expect(results).toEqual(
            managers.map(() => ({ success: false, error: 'invalid_backup_no_meta' }))
        );
        const names = managers.map((manager) => manager._openDatabase.mock.calls[0][0]);
        expect(new Set(names).size).toBe(2);
        for (const [i, manager] of managers.entries()) {
            expect(manager._deleteStagingDb).toHaveBeenCalledExactlyOnceWith(names[i]);
        }
        expect(navigator.locks.request).toHaveBeenCalledTimes(2);
        expect(navigator.locks.request).toHaveBeenCalledWith(
            'aura-tab:backup-restore',
            { mode: 'exclusive' },
            expect.any(Function)
        );
    });
});

describe('atomic replacement of required media', () => {
    function fixture({ failure, missingBlob = false, empty = false } = {}) {
        // Model IDB's pending writes and rollback, rather than mutating the live map per request.
        const old = record('original');
        let committed = new Map([[old.id, old]]);
        const completedPuts = [];
        const terminalEvents = [];
        const abort = vi.fn();
        const transaction = vi.fn(() => {
            const pending = new Map(committed);
            let aborted = false;
            const tx = {
                error: null,
                abort() {
                    aborted = true;
                    abort();
                    queueMicrotask(() => tx.onabort?.());
                },
                objectStore: () => ({
                    clear: () => enqueue(() => pending.clear()),
                    put: (entry) => {
                        if (entry.id === 'second' && failure === 'sync') {
                            throw new DOMException('Write setup failed', 'DataError');
                        }
                        return enqueue(() => {
                            if (entry.id === 'second' && failure === 'async') {
                                throw new DOMException('Write failed', 'QuotaExceededError');
                            }
                            pending.set(entry.id, entry);
                            completedPuts.push(entry.id);
                        });
                    }
                })
            };
            const enqueue = (operation) => {
                const request = { result: undefined, error: null };
                queueMicrotask(() => {
                    if (aborted) return;
                    try {
                        operation();
                        request.onsuccess?.();
                    } catch (error) {
                        request.error = error;
                        tx.error = error;
                        request.onerror?.();
                        tx.onerror?.({ target: request });
                        tx.abort();
                    }
                });
                return request;
            };
            // All requests in a readwrite batch are enqueued in the same turn.
            terminalEvents.push(
                new Promise((resolve) => {
                    setTimeout(() => {
                        if (!aborted) {
                            committed = pending;
                            tx.oncomplete?.();
                        }
                        resolve();
                    }, 0);
                })
            );
            return tx;
        });
        // Exercise idbRequest's native readwrite completion path in the unfixed implementation.
        vi.stubGlobal(
            'IDBTransaction',
            class {
                static [Symbol.hasInstance]() {
                    return true;
                }
            }
        );
        const manager = new BaseBackupManager();
        manager._getIdbConfigs = () => ({ localFiles: LOCAL_FILES_IDB_CONFIG });
        const entries = empty
            ? []
            : ['first', 'second'].map((id) => ({
                  id,
                  fullBlob: { _blobRef: `blobs/${id}/full.bin`, size: 13 },
                  smallBlob: { _blobRef: `blobs/${id}/small.bin`, size: 13 }
              }));
        vi.spyOn(manager, '_openDatabase').mockResolvedValue({ transaction, close: vi.fn() });
        vi.spyOn(manager, '_getStagingFile').mockImplementation(async (_db, path) => {
            if (path.endsWith('/index.json')) return new Blob([JSON.stringify(entries)]);
            if (missingBlob && path.endsWith('/second/full.bin')) return null;
            return new Blob(['fixture image']);
        });
        const progress = vi.fn();
        return {
            old,
            manager,
            transaction,
            completedPuts,
            abort,
            progress,
            drain: () => Promise.all(terminalEvents),
            read: () => [...committed.values()],
            restore: () =>
                manager._importIDBFromStaging('localFiles', {}, 'idb/local-files', progress)
        };
    }

    it.each([
        ['async', 'Write failed'],
        ['sync', 'Write setup failed']
    ])('keeps original media after a %s write failure', async (failure, error) => {
        const db = fixture({ failure });
        await expect(db.restore()).rejects.toThrow(error);
        await db.drain();
        if (failure === 'async') expect(db.completedPuts).toEqual(['first']);
        expect(db.abort).toHaveBeenCalledOnce();
        expect(db.read()).toEqual([db.old]);
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.progress).not.toHaveBeenCalledWith(100);
    });

    it('fails before opening the target if a staged media blob is missing', async () => {
        const db = fixture({ missingBlob: true });
        await expect(db.restore()).rejects.toThrow('backup_integrity_check_failed');
        expect(db.manager._openDatabase).not.toHaveBeenCalled();
        expect(db.read()).toEqual([db.old]);
    });

    it.each([false, true])('commits one complete replacement (empty=%s)', async (empty) => {
        const db = fixture({ empty });
        await db.restore();
        expect(db.read().map(({ id }) => id)).toEqual(empty ? [] : ['first', 'second']);
        expect(db.transaction).toHaveBeenCalledExactlyOnceWith('files', 'readwrite');
        expect(db.progress).toHaveBeenLastCalledWith(100);
    });
});

describe('WebDAV response boundary', () => {
    it('times out while reading a listing body, not only while waiting for headers', async () => {
        vi.useFakeTimers();
        const mock = mockBodyThatStallsAfterHeaders(207);
        const result = dav().listFiles();
        let settled = false;
        void result.catch(() => {
            settled = true;
        });
        const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(0);
        expect(mock.bodyStarted()).toBe(true);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(settled).toBe(true);
        await rejected;
    });

    it('aborts a stalled download body and respects the timeout retry budget', async () => {
        vi.useFakeTimers();
        const mock = mockBodyThatStallsAfterHeaders(200);
        const result = dav().getFile('normal-backup.zip');
        let settled = false;
        void result.then(() => {
            settled = true;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(mock.bodyStarted()).toBe(true);
        await vi.advanceTimersByTimeAsync(2 * 1_800_000 + 1_000);
        expect(settled).toBe(true);
        expect(mock.fetch).toHaveBeenCalledTimes(2);
        await expect(result).resolves.toBeNull();
    });

    it('does not read a ZIP declared larger than the restore limit', async () => {
        const blob = vi.fn(async () => new Blob(['backup']));
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => ({
                status: 200,
                ok: true,
                headers: new Headers({ 'content-length': String(2 * 1024 ** 3 + 1) }),
                blob
            }))
        );
        await expect(dav().getFile('large-backup.zip')).resolves.toBeNull();
        expect(blob).not.toHaveBeenCalled();
    });

    it('cancels an oversized listing while reading it without a Content-Length', async () => {
        const cancel = vi.fn();
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
            },
            cancel
        });
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(stream, { status: 207 }))
        );
        await expect(dav().listFiles()).rejects.toThrow('Directory listing too large');
        expect(cancel).toHaveBeenCalledOnce();
    });

    it('parses an ordinary streamed listing and downloads a complete backup', async () => {
        const xml = `<d:multistatus xmlns:d="DAV:"><d:response>
            <d:href>/AuraTabBackups/archive.zip</d:href>
            <d:resourcetype/><d:getcontentlength>6</d:getcontentlength>
            <d:getlastmodified>Wed, 04 Mar 2026 12:00:00 GMT</d:getlastmodified>
        </d:response></d:multistatus>`;
        vi.stubGlobal(
            'fetch',
            vi
                .fn()
                .mockResolvedValueOnce(new Response(xml, { status: 207 }))
                .mockResolvedValueOnce(
                    new Response('backup', {
                        status: 200,
                        headers: { 'Content-Type': 'application/zip' }
                    })
                )
        );
        const client = dav();
        await expect(client.listFiles()).resolves.toEqual([
            expect.objectContaining({ filename: 'archive.zip', contentLength: 6 })
        ]);
        const blob = await client.getFile('archive.zip');
        expect(blob.type).toBe('application/zip');
        await expect(blob.text()).resolves.toBe('backup');
    });

    it('renders valid dates and an inert placeholder for unparseable service dates', async () => {
        const files = [
            { filename: 'valid.zip', lastModified: '2026-03-04T12:00:00Z', contentLength: 10 },
            {
                filename: 'other & copy.zip',
                lastModified: 'Date unavailable from server',
                contentLength: 20
            }
        ];
        vi.spyOn(WebDAVClient.prototype, 'listFiles').mockResolvedValue(files);
        const container = document.body.appendChild(document.createElement('div'));
        let render;
        registerDataContent({
            registerContentRenderer: (_name, renderer) => {
                render = renderer;
            }
        });
        await render(container, { isCurrent: () => false });
        container.querySelector('#webdavServerUrl').value = 'https://dav.example.test';
        container.querySelector('#webdavUsername').value = 'test';
        container.querySelector('#webdavRefreshList').click();

        await vi.waitFor(() =>
            expect(container.querySelectorAll('.webdav-version-item')).toHaveLength(2)
        );
        const rows = [...container.querySelectorAll('.webdav-version-item')];
        expect(rows[0].querySelector('.webdav-version-meta').textContent).toMatch(
            /2026\/03\/04.*10 B/
        );
        expect(rows[1].querySelector('.webdav-version-meta').textContent.trim()).toBe('— · 20 B');
        expect(rows[1].querySelector('.webdav-version-name').textContent).toBe(files[1].filename);
        expect(rows[1].querySelector('.webdav-delete-btn').dataset.filename).toBe(
            files[1].filename
        );
    });
});
