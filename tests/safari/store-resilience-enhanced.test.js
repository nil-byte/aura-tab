/**
 * Store resilience tests
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getStorageData, setStorageData, resetMocks, triggerStorageChange } from '../setup.js';

async function freshStore() {
    vi.resetModules();
    const mod = await import('../../scripts/domains/quicklinks/store.js');
    return mod.store;
}

function seedItems(items, extras = {}) {
    const itemIds = items.filter((e) => typeof e === 'string' && e !== '__PAGE_BREAK__' && !e.startsWith('__SYSTEM_'));

    const data = {
        quicklinksItems: items,
        quicklinksDockPins: extras.dockPins || [],
        quicklinksTags: extras.quicklinksTags || [],
        ...extras
    };

    for (const id of itemIds) {
        data[id] = {
            _id: id,
            title: `Title ${id}`,
            url: `https://example.com/${encodeURIComponent(id)}`,
            icon: '',
            createdAt: Date.now()
        };
    }

    setStorageData(data, 'sync');
    return itemIds;
}

describe('Store current schema', () => {
    const SETTINGS_ID = '__SYSTEM_SETTINGS__';
    const PHOTOS_ID = '__SYSTEM_PHOTOS__';

    it('does not rewrite current quicklink structure on init', async () => {
        const id1 = 'qlink_keep';
        seedItems([id1]);

        const store = await freshStore();
        await store.init();

        const persisted = getStorageData('sync');
        expect(persisted.quicklinksItems).toEqual([PHOTOS_ID, SETTINGS_ID, id1]);
        expect(store.getAllItems().map((x) => x._id)).toEqual([PHOTOS_ID, SETTINGS_ID, id1]);

        store.destroy?.();
    });
});

describe('Storage change handling', () => {
    it('storage_change_structure_detects_quicklinksItems_only', async () => {
        const id1 = 'qlink_structure_detect';
        seedItems([id1]);

        const store = await freshStore();
        await store.init();

        const reorderSpy = vi.fn();
        store.subscribe((event) => {
            if (event === 'reordered') reorderSpy();
        });

        triggerStorageChange({
            quicklinksItems: { newValue: [id1] }
        }, 'sync');

        await new Promise((r) => setTimeout(r, 120));
        expect(reorderSpy.mock.calls.length).toBeGreaterThan(0);

        store.destroy?.();
    });

    it('should handle external quicklink structure updates', async () => {
        const id1 = 'qlink_1';
        const id2 = 'qlink_2';
        seedItems([id1]);

        const store = await freshStore();
        await store.init();

        const newData = {
            ...getStorageData('sync'),
            quicklinksItems: ['__SYSTEM_PHOTOS__', '__SYSTEM_SETTINGS__', id1, id2],
            [id2]: {
                _id: id2,
                title: `Title ${id2}`,
                url: `https://example.com/${encodeURIComponent(id2)}`,
                icon: '',
                createdAt: Date.now()
            }
        };
        setStorageData(newData, 'sync');

        triggerStorageChange({
            quicklinksItems: { newValue: newData.quicklinksItems },
        }, 'sync');

        await new Promise((r) => setTimeout(r, 120));
        expect(store.getAllItems().map((x) => x._id)).toContain(id2);

        store.destroy?.();
    });

    it('should tolerate same-structure storage echoes without corrupting state', async () => {
        const id1 = 'qlink_own';
        seedItems([id1]);

        const store = await freshStore();
        await store.init();

        const reloadSpy = vi.fn();
        store.subscribe((event) => {
            if (event === 'reordered') reloadSpy();
        });

        const persisted = getStorageData('sync');

        triggerStorageChange({
            quicklinksItems: { newValue: persisted.quicklinksItems },
        }, 'sync');

        await new Promise((r) => setTimeout(r, 50));
        expect(store.getAllItems().map((x) => x._id)).toContain(id1);
        expect(reloadSpy).toHaveBeenCalledTimes(1);

        store.destroy?.();
    });

    it('serializes storage reloads so older reads cannot finish last', async () => {
        seedItems(['qlink_reload']);
        const store = await freshStore();
        await store.init();
        let releaseFirstReload;
        const loadSpy = vi.spyOn(store, 'loadData')
            .mockImplementationOnce(() => new Promise((resolve) => {
                releaseFirstReload = resolve;
            }))
            .mockResolvedValueOnce();

        store._reloadDataFromStorage();
        store._reloadDataFromStorage();
        await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

        releaseFirstReload();
        await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(2));

        loadSpy.mockRestore();
        store.destroy?.();
    });
});

describe('Dock pin snapshot validation', () => {
    const SETTINGS_ID = '__SYSTEM_SETTINGS__';
    const PHOTOS_ID = '__SYSTEM_PHOTOS__';

    it('keeps dock reads free of persistence side effects', async () => {
        const store = await freshStore();
        store.dockPins = ['qlink_missing'];
        await new Promise((resolve) => setTimeout(resolve, 0));
        chrome.storage.sync.set.mockClear();

        expect(store.getDockItems()).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(chrome.storage.sync.set).not.toHaveBeenCalled();
        store.destroy?.();
    });

    it('reconciles invalid dock pins during initialization', async () => {
        seedItems(['qlink_valid'], { dockPins: ['qlink_missing', 'qlink_valid'] });

        const store = await freshStore();
        await store.init();

        await vi.waitFor(() => {
            expect(getStorageData('sync').quicklinksDockPins).toEqual(['qlink_valid']);
        });
        expect(store.dockPins).toEqual(['qlink_valid']);
        store.destroy?.();
    });

    it('should allow pinning folder child when child exists in committed snapshot', async () => {
        const folderId = 'qfolder_pin_snapshot_ok';
        const childId = 'qlink_pin_snapshot_ok_child';

        setStorageData({
            quicklinksItems: [PHOTOS_ID, SETTINGS_ID, folderId],
            quicklinksDockPins: [],
            quicklinksTags: [],
            [folderId]: {
                _id: folderId,
                type: 'folder',
                title: 'Folder',
                children: [childId],
                createdAt: Date.now()
            },
            [childId]: {
                _id: childId,
                title: 'Child',
                url: 'https://example.com/pin-snapshot-ok',
                icon: '',
                createdAt: Date.now()
            }
        }, 'sync');

        const store = await freshStore();
        await store.init();

        const result = await store.pinToDock(childId);

        expect(result?.ok).toBe(true);
        expect(store.isPinned(childId)).toBe(true);
        expect(getStorageData('sync').quicklinksDockPins).toContain(childId);

        store.destroy?.();
    });

    it('should not persist stale dock pin when snapshot no longer contains that item', async () => {
        const folderId = 'qfolder_pin_snapshot_stale';
        const childId = 'qlink_pin_snapshot_stale_child';

        setStorageData({
            quicklinksItems: [PHOTOS_ID, SETTINGS_ID, folderId],
            quicklinksDockPins: [],
            quicklinksTags: [],
            [folderId]: {
                _id: folderId,
                type: 'folder',
                title: 'Folder',
                children: [childId],
                createdAt: Date.now()
            },
            [childId]: {
                _id: childId,
                title: 'Child',
                url: 'https://example.com/pin-snapshot-stale',
                icon: '',
                createdAt: Date.now()
            }
        }, 'sync');

        const store = await freshStore();
        await store.init();

        expect(store.getItem(childId)?._id).toBe(childId);

        setStorageData({
            quicklinksItems: [PHOTOS_ID, SETTINGS_ID],
            quicklinksDockPins: [],
            quicklinksTags: [],
        }, 'sync');

        const result = await store.pinToDock(childId);

        expect(result?.ok).toBe(true);
        expect(store.isPinned(childId)).toBe(false);
        expect(getStorageData('sync').quicklinksDockPins).not.toContain(childId);

        store.destroy?.();
    });
});

describe('Undo restore', () => {
    const SETTINGS_ID = '__SYSTEM_SETTINGS__';
    const PHOTOS_ID = '__SYSTEM_PHOTOS__';

    beforeEach(() => resetMocks());

    it('should restore deleted item with original id, order, and dock pin', async () => {
        const a = 'qlink_a';
        const b = 'qlink_b';
        const c = 'qlink_c';
        seedItems([PHOTOS_ID, SETTINGS_ID, a, b, c], { dockPins: [b, a] });

        const store = await freshStore();
        await store.init();

        const snapshots = store.captureRestoreSnapshot([b]);
        await store.deleteItem(b);

        expect(store.getItem(b)).toBe(null);
        expect(store.dockPins.includes(b)).toBe(false);

        await store.restoreItemsFromSnapshot(snapshots);

        expect(store.getItem(b)?._id).toBe(b);
        expect(store.dockPins.slice(0, 2)).toEqual([b, a]);
        expect(store.getAllItems().map((x) => x._id)).toEqual([PHOTOS_ID, SETTINGS_ID, a, b, c]);

        store.destroy?.();
    });
});

describe('Commit retry and shard persistence', () => {
    const SETTINGS_ID = '__SYSTEM_SETTINGS__';
    const PHOTOS_ID = '__SYSTEM_PHOTOS__';

    it('should surface QUOTA_BYTES errors without hidden retry loops', async () => {
        seedItems([PHOTOS_ID, SETTINGS_ID, 'qlink_1']);

        const store = await freshStore();
        await store.init();

        let setCallCount = 0;
        const mockStorageData = chrome.storage.sync._data;

        chrome.storage.sync.set.mockImplementation(async (items) => {
            setCallCount++;
            if (setCallCount === 1) {
                throw new Error('QUOTA_BYTES exceeded');
            }
            Object.assign(mockStorageData, items);
        });

        await expect(store.addItem({
            title: 'New Item',
            url: 'https://new.com'
        })).rejects.toThrow('QUOTA_BYTES exceeded');

        expect(setCallCount).toBe(1);

        store.destroy?.();
    });

    it('should persist directly into fixed sync shards', async () => {
        seedItems([PHOTOS_ID, SETTINGS_ID, 'qlink_pointer_retry']);

        const store = await freshStore();
        await store.init();

        const syncSetSpy = vi.spyOn(chrome.storage.sync, 'set');
        const added = await store.addItem({
            title: 'Pointer Retry Item',
            url: 'https://pointer-retry.example.com'
        });

        const lastPayload = syncSetSpy.mock.calls.at(-1)?.[0] || {};
        const storedInShard = Object.entries(lastPayload).some(([key, value]) => (
            key.startsWith('sync.quicklinks.entities.v1.')
            && value
            && typeof value === 'object'
            && Object.hasOwn(value, added._id)
        ));

        expect(added?._id).toBeTruthy();
        expect(storedInShard).toBe(true);
        syncSetSpy.mockRestore();

        store.destroy?.();
    });
});
