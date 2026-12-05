import { describe, expect, it, vi } from 'vitest';
import { BackupManager } from '../scripts/platform/backup-manager.js';
import { browserServices } from '../scripts/platform/browser-services.js';
import { IS_SAFARI } from '../scripts/platform/target.js';

const key = 'searchOnlineSuggestionsEnabled';

describe('Backup of search suggestion consent', () => {
    it('does not put the consent in exportable local settings', () => {
        const manager = new BackupManager();
        expect(manager._filterLocalDataForExport({ [key]: true })).not.toHaveProperty(key);
    });

    it.each([
        [false, true],
        [true, false],
        [true, 'google'],
        ['google', true],
        [undefined, true]
    ])('keeps current consent %s when the backup says %s', async (current, imported) => {
        const manager = new BackupManager();
        if (current !== undefined) await browserServices.storage.local.set({ [key]: current });
        await manager._restoreStorageAreas({}, { [key]: imported });
        expect((await browserServices.storage.local.get({ [key]: null }))[key]).toBe(
            current ?? null
        );
    });

    it.runIf(IS_SAFARI)(
        'does not overwrite an opt-out made while Safari clears old backup data',
        async () => {
            const local = browserServices.api.storage.local;
            await local.set({ [key]: true, staleBackupValue: 'old' });
            const get = local.get.bind(local);
            const spy = vi.spyOn(local, 'get').mockImplementationOnce(async (request) => {
                const snapshot = await get(request);
                await local.set({ [key]: false });
                return snapshot;
            });

            try {
                await new BackupManager()._restoreStorageAreas(
                    {},
                    {
                        currentBackground: null,
                        [key]: true
                    }
                );
                expect(await local.get(null)).toMatchObject({ [key]: false });
                expect(await local.get(null)).not.toHaveProperty('staleBackupValue');
            } finally {
                spy.mockRestore();
            }
        }
    );
});

describe('portable backup settings', () => {
    it('omits local consent and WebDAV settings from both archive storage files', async () => {
        const manager = new BackupManager();
        const deviceSettings = { [key]: true, webdavConfig: { baseUrl: 'https://example.test/' } };
        await browserServices.storage.sync.set({
            ...deviceSettings,
            preferredSearchEngine: 'bing'
        });
        await browserServices.storage.local.set(deviceSettings);
        const files = new Map();
        manager._addFileToZip = (_zip, path, bytes) => files.set(path, bytes);
        manager._exportIDBToZipStream = async () => ({ entries: 0, totalSize: 0 });
        await manager._appendBackupDataToZipper({}, {}, '');
        for (const name of ['sync', 'local']) {
            const data = JSON.parse(new TextDecoder().decode(files.get(`storage/${name}.json`)));
            expect(data).not.toHaveProperty(key);
            expect(data).not.toHaveProperty('webdavConfig');
        }
    });

    it('restores ordinary settings while preserving device and legacy WebDAV configurations', async () => {
        const device = { baseUrl: 'https://device.example.test/' };
        const legacy = { baseUrl: 'https://legacy.example.test/' };
        const incoming = { [key]: true, webdavConfig: { baseUrl: 'https://backup.example.test/' } };
        await browserServices.storage.local.set({ webdavConfig: device, [key]: false });
        await browserServices.storage.sync.set({ webdavConfig: legacy, [key]: true });
        await new BackupManager()._restoreStorageAreas(
            { ...incoming, preferredSearchEngine: 'bing' },
            incoming
        );
        expect(await browserServices.storage.local.get(null)).toMatchObject({
            webdavConfig: device,
            [key]: false
        });
        const sync = await browserServices.storage.sync.get(null);
        expect(sync).toMatchObject({ preferredSearchEngine: 'bing', webdavConfig: legacy });
        expect(sync).not.toHaveProperty(key);
    });

    it('leaves unconfigured devices free of imported WebDAV settings', async () => {
        const incoming = { webdavConfig: { baseUrl: 'https://backup.example.test/' } };
        await new BackupManager()._restoreStorageAreas({}, incoming);
        expect(await browserServices.storage.local.get(null)).not.toHaveProperty('webdavConfig');
    });
});
