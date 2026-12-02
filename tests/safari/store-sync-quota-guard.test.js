import { describe, it, expect, vi } from 'vitest';
import { getStorageData, setStorageData } from '../setup.js';

async function freshStore() {
    vi.resetModules();
    const mod = await import('../../scripts/domains/quicklinks/store.js');
    return mod.store;
}

describe('Store sync quota guard', () => {
    it('should fail fast with quota error code before write when sync quota is exhausted', async () => {
        const store = await freshStore();
        await store.init();

        const base = getStorageData('sync');
        const padded = { ...base };
        for (let i = 0; i < 300; i++) {
            padded[`quota_pad_${i}`] = 'x'.repeat(420);
        }
        setStorageData(padded, 'sync');

        chrome.storage.sync.set.mockClear();

        const result = await store.bulkAddItems([
            {
                pageIndex: store.getPageCount(),
                items: [
                    { title: 'Quota Test', url: 'https://quota.example.com', icon: '' }
                ]
            }
        ]);

        expect(result.success).toBe(0);
        expect(result.failed).toBe(1);
        expect(result.errorCode).toBe('SYNC_QUOTA_EXCEEDED');
        expect(result.errorMessage).toContain('quota');
        expect(chrome.storage.sync.set).not.toHaveBeenCalled();

        store.destroy?.();
    });

    it('should fail closed when quota precheck throws and avoid writes', async () => {
        const store = await freshStore();
        await store.init();

        const getSpy = vi.spyOn(chrome.storage.sync, 'get').mockRejectedValue(new Error('sync read failed'));

        chrome.storage.sync.set.mockClear();

        const result = await store.bulkAddItems([
            {
                pageIndex: store.getPageCount(),
                items: [
                    { title: 'Precheck Fail Test', url: 'https://precheck.example.com', icon: '' }
                ]
            }
        ]);

        expect(result.status).toBe('failed');
        expect(result.success).toBe(0);
        expect(result.failed).toBe(1);
        expect(result.errorCode).toBe('SYNC_QUOTA_PRECHECK_FAILED');
        expect(result.errorMessage).toContain('precheck');
        expect(chrome.storage.sync.set).not.toHaveBeenCalled();

        getSpy.mockRestore();
        store.destroy?.();
    });

});
