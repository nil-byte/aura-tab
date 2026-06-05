import { describe, expect, it, vi } from 'vitest';
import { BackupManager } from '../scripts/platform/backup-manager.js';
import { getFavoritesRemoteShardKey } from '../scripts/platform/storage-model.js';
import { resetMocks, setStorageData } from './setup.js';

describe('backup-manager legacy backup path compatibility', () => {
    it('accepts legacy local-files backup paths during integrity validation', async () => {
        const manager = new BackupManager();
        manager._parseStagingJsonFile = vi.fn(async (_db, path) => {
            if (path === 'storage/sync.json' || path === 'storage/local.json') {
                return {};
            }
            return null;
        });
        manager._getStagingFile = vi.fn(async (_db, path) => {
            if (path === 'idb/local-files/index.json') {
                return {
                    async text() {
                        return '[]';
                    }
                };
            }
            return null;
        });

        await expect(manager._validateStagingIntegrity({})).resolves.toBe(true);
    });

    it('exports only local favorites into storage/local.json', async () => {
        resetMocks();

        chrome.storage.sync._data[getFavoritesRemoteShardKey(0)] = {
            remote_sync_1: {
                id: 'remote_sync_1',
                kind: 'remote',
                provider: 'bing',
                remote: {
                    rawUrl: 'https://remote.example.com/full.jpg',
                    downloadUrl: 'https://remote.example.com/download.jpg',
                    smallUrl: 'https://remote.example.com/small.jpg',
                    thumbParams: ''
                },
                favoritedAt: '2026-06-04T00:00:00.000Z',
                downloadState: 'ready'
            }
        };
        setStorageData({
            libraryItems: {
                local_favorite_1: {
                    id: 'local_favorite_1',
                    kind: 'local',
                    provider: 'files',
                    localFileId: 'local_favorite_1',
                    favoritedAt: '2026-06-04T01:00:00.000Z',
                    downloadState: 'ready'
                }
            }
        }, 'local');

        const manager = new BackupManager();
        const capturedFiles = new Map();
        manager._addFileToZip = vi.fn((_zipper, path, payload) => {
            capturedFiles.set(path, new TextDecoder().decode(payload));
        });
        manager._exportIDBToZipStream = vi.fn(async () => ({
            entries: 0,
            totalSize: 0
        }));

        await manager._appendBackupDataToZipper({}, {}, 'test backup');

        const exportedLocalJson = capturedFiles.get('storage/local.json');
        expect(exportedLocalJson).toBeTruthy();

        const exportedLocalData = JSON.parse(exportedLocalJson);
        expect(Object.keys(exportedLocalData.libraryItems || {}).sort()).toEqual([
            'local_favorite_1'
        ]);
    });
});
