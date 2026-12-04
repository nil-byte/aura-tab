import { describe, expect, it } from 'vitest';
import { BackupManager } from '../../scripts/platform/backup-manager.js';
import { browserServices } from '../../scripts/platform/browser-services.js';
import { getQuicklinksEntityShardKey, SYNC_BUDGET } from '../../scripts/platform/storage-model.js';

const { local, sync } = browserServices.storage;
const shard = getQuicklinksEntityShardKey(0);
const oldLinks = { qlink_old: { id: 'qlink_old', title: 'Reading', url: 'https://example.test/' } };
const newLinks = { qlink_new: { id: 'qlink_new', title: 'Travel', url: 'https://travel.example/' } };
const oldMedia = {
    backgroundFiles: { old: { id: 'old', name: 'mountain.jpg' } },
    libraryItems: { old: { id: 'old', kind: 'local', localFileId: 'old' } },
    libraryItemsWriteId: 'old-write'
};

describe('Safari backup storage replacement', () => {
    it('keeps the selected engine, shortcuts and media catalog after a sync quota rejection', async () => {
        const settings = { preferredSearchEngine: 'bing', quicklinksItems: ['qlink_old'], [shard]: oldLinks };
        await sync.set(settings);
        await local.set(oldMedia);
        await expect(new BackupManager()._restoreStorageAreas({
            preferredSearchEngine: 'google',
            [shard]: { qlink_new: { title: 'a'.repeat(SYNC_BUDGET.maxBytesPerKey) } }
        }, {})).rejects.toMatchObject({ code: 'SYNC_KEY_BUDGET_EXCEEDED' });

        expect(await sync.get(null)).toMatchObject(settings);
        expect(await local.get(null)).toMatchObject(oldMedia);
    });

    it('keeps the local media catalog on write failure and replaces it on retry', async () => {
        const manager = new BackupManager();
        await local.set({ ...oldMedia, oldCache: 'cached', searchOnlineSuggestionsEnabled: true });
        await sync.set({ quicklinksItems: ['qlink_old'], [shard]: oldLinks });
        const newSync = { [shard]: newLinks, quicklinksItems: ['qlink_new'] };
        const newLocal = { backgroundFiles: { new: { id: 'new', name: 'coast.jpg' } } };
        chrome.storage.local.set.mockRejectedValueOnce(new Error('Local storage unavailable'));
        await expect(manager._restoreStorageAreas(newSync, newLocal)).rejects.toThrow('Local storage unavailable');
        expect(await local.get(null)).toMatchObject({
            ...oldMedia, oldCache: 'cached', searchOnlineSuggestionsEnabled: true
        });

        await manager._restoreStorageAreas(newSync, newLocal);
        const restored = await local.get(null);
        expect(restored.backgroundFiles).toEqual(newLocal.backgroundFiles);
        expect(restored.libraryItems).toEqual({});
        expect(restored.libraryItemsWriteId).toBeNull();
        expect(restored.searchOnlineSuggestionsEnabled).toBe(true);
        expect(restored).not.toHaveProperty('oldCache');
        expect((await sync.get(null))[shard]).toEqual(newLinks);
        expect((await sync.get(null)).quicklinksItems).toEqual(['qlink_new']);
    });
});
