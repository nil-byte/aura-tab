import { expect, it, vi } from 'vitest';
import { store } from '../../scripts/domains/quicklinks/store.js';
import { patchSyncSettings } from '../../scripts/platform/settings-repo.js';
import { getStorageData, setStorageData } from '../setup.js';

it('preserves both a Dock reorder and a setting changed while its Safari write is pending', async () => {
    const a = 'qlink_handoff_a';
    const b = 'qlink_handoff_b';
    setStorageData({
        quicklinksItems: ['__SYSTEM_PHOTOS__', '__SYSTEM_SETTINGS__', a, b],
        quicklinksDockPins: [a, b],
        quicklinksDockCount: 15,
        [a]: { _id: a, title: 'A', url: 'https://example.test/a' },
        [b]: { _id: b, title: 'B', url: 'https://example.test/b' }
    });
    await store.init();

    const raw = chrome.storage.sync;
    const get = raw.get.getMockImplementation();
    let reachedBudgetRead;
    let unblock;
    const delayedRead = new Promise((resolve) => { reachedBudgetRead = resolve; });
    const canWrite = new Promise((resolve) => { unblock = resolve; });
    let held = false;
    vi.spyOn(raw, 'get').mockImplementation(async (keys) => {
        if (!held && keys === null) {
            held = true;
            reachedBudgetRead();
            await canWrite;
        }
        return get(keys);
    });

    const reorder = store.reorderDock([b, a]);
    let settings;
    try {
        await Promise.race([
            delayedRead,
            reorder.then(() => { throw new Error('Expected the Dock reorder to reach quota preflight'); })
        ]);
        settings = patchSyncSettings({ quicklinksDockCount: 5 });
        // Without the shared write boundary, settings can finish while the Dock write is held.
        await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
        unblock();
    }
    try {
        await Promise.all([reorder, settings]);
        expect(getStorageData().quicklinksDockPins).toEqual([b, a]);
        expect(getStorageData().quicklinksDockCount).toBe(5);
    } finally {
        vi.restoreAllMocks();
        store.destroy();
    }
});
