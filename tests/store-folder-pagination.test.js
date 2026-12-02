import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';

const SETTINGS_ID = '__SYSTEM_SETTINGS__';
const PHOTOS_ID = '__SYSTEM_PHOTOS__';
const PAGE_BREAK = '__PAGE_BREAK__';

function seedStore(entries, itemIds) {
    const chunk = {};
    for (const id of itemIds) {
        chunk[id] = {
            _id: id,
            title: id,
            url: `https://example.com/${id}`,
            icon: '',
            createdAt: 1000
        };
    }

    const syncData = {
        storageVersion: 6,
        quicklinksDockPins: [],
        quicklinksItems: entries,
        launchpadGridColumns: 6,
        launchpadGridRows: 4
    };

    if (itemIds.length > 0) {
        syncData.quicklinksActiveSet = 'seed_folder_pagination';
        syncData.quicklinksChunkSet_seed_folder_pagination_index = [
            'quicklinksChunkSet_seed_folder_pagination_0'
        ];
        syncData.quicklinksChunkSet_seed_folder_pagination_0 = chunk;
    }

    setStorageData(syncData, 'sync');
}

async function freshStore() {
    vi.resetModules();
    const mod = await import('../scripts/domains/quicklinks/store.js');
    return mod.store;
}

describe('Store folder creation & merge pagination preservation', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    it('keeps new folder at the end of Page 0 when merging onto the last item before an explicit PAGE_BREAK', async () => {
        const ids = ['qlink_a', 'qlink_b', 'qlink_c', 'qlink_d', 'qlink_e'];
        seedStore([PHOTOS_ID, SETTINGS_ID, 'qlink_a', 'qlink_b', 'qlink_c', PAGE_BREAK, 'qlink_d', 'qlink_e'], ids);

        const store = await freshStore();
        await store.init();

        const folder = await store.mergeItemsIntoFolder('qlink_a', 'qlink_c');
        expect(folder).not.toBeNull();
        expect(folder.children).toEqual(['qlink_c', 'qlink_a']);

        expect(store.getPageCount()).toBe(2);
        expect(store.getPage(0).map((x) => x._id)).toEqual([
            PHOTOS_ID,
            SETTINGS_ID,
            'qlink_b',
            folder._id
        ]);
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_d', 'qlink_e']);

        store.destroy();
    });

    it('keeps Page 0 and preserves Page 1 when merging the only 2 concrete items on Page 0', async () => {
        const ids = ['qlink_a', 'qlink_b', 'qlink_c'];
        // Put qlink_a and qlink_b together on Page 0 after a clean break would be empty,
        // or make Page 0 contain [qlink_a, qlink_b] and Page 1 contain [qlink_c] with system items on Page 2.
        seedStore(['qlink_a', 'qlink_b', PAGE_BREAK, 'qlink_c', PAGE_BREAK, PHOTOS_ID, SETTINGS_ID], ids);

        const store = await freshStore();
        await store.init();

        expect(store.getPageCount()).toBe(3);
        const folder = await store.mergeItemsIntoFolder('qlink_a', 'qlink_b');
        expect(folder).not.toBeNull();

        expect(store.getPageCount()).toBe(3);
        expect(store.getPage(0).map((x) => x._id)).toEqual([folder._id]);
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_c']);
        expect(store.getPage(2).map((x) => x._id)).toEqual([PHOTOS_ID, SETTINGS_ID]);

        store.destroy();
    });

    it('materializes implicit page boundary on a full 24-item Page 0 during merge so Page 1 items stay on Page 1', async () => {
        const ids = Array.from({ length: 24 }, (_, i) => `qlink_${String(i).padStart(2, '0')}`);
        // 2 system items + 22 user items = 24 items on Page 0 (implicit wrap before last 2 items).
        seedStore([PHOTOS_ID, SETTINGS_ID, ...ids], ids);

        const store = await freshStore();
        await store.init();
        store.setPageSizeHint(24);

        expect(store.getPageCount()).toBe(2);
        expect(store.getPage(0)).toHaveLength(24);
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_22', 'qlink_23']);

        const folder = await store.mergeItemsIntoFolder('qlink_00', 'qlink_01');
        expect(folder).not.toBeNull();

        expect(store.getPageCount()).toBe(2);
        expect(store.getPage(0)).toHaveLength(23);
        expect(store.getPage(0).map((x) => x._id)).toContain(folder._id);
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_22', 'qlink_23']);

        store.destroy();
    });

    it('materializes implicit page boundary during addToFolder so Page 1 items are not pulled onto Page 0', async () => {
        const ids = Array.from({ length: 24 }, (_, i) => `qlink_${String(i).padStart(2, '0')}`);
        seedStore([PHOTOS_ID, SETTINGS_ID, ...ids], ids);

        const store = await freshStore();
        await store.init();
        store.setPageSizeHint(24);

        const folder = await store.mergeItemsIntoFolder('qlink_00', 'qlink_01');
        expect(folder).not.toBeNull();
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_22', 'qlink_23']);

        const ok = await store.addToFolder(folder._id, 'qlink_02');
        expect(ok).toBe(true);
        expect(store.getPageCount()).toBe(2);
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_22', 'qlink_23']);

        store.destroy();
    });

    it('cleanly removes trailing Page 1 when its sole item merges into Page 0', async () => {
        const ids = ['qlink_a', 'qlink_b'];
        seedStore([PHOTOS_ID, SETTINGS_ID, 'qlink_a', PAGE_BREAK, 'qlink_b'], ids);

        const store = await freshStore();
        await store.init();
        expect(store.getPageCount()).toBe(2);

        const folder = await store.mergeItemsIntoFolder('qlink_b', 'qlink_a');
        expect(folder).not.toBeNull();
        expect(store.getPageCount()).toBe(1);
        expect(store.getPage(0).map((x) => x._id)).toEqual([PHOTOS_ID, SETTINGS_ID, folder._id]);

        store.destroy();
    });

    it('fallback createFolder(pageIndex, itemIndex) never overshoots PAGE_BREAK into the next page', async () => {
        const ids = ['qlink_a', 'qlink_b', 'qlink_c', 'qlink_d'];
        seedStore([PHOTOS_ID, SETTINGS_ID, 'qlink_a', 'qlink_b', PAGE_BREAK, 'qlink_c', 'qlink_d'], ids);

        const store = await freshStore();
        await store.init();

        // Removing both qlink_a (idx 2) and qlink_b (idx 3) leaves 2 items on Page 0 before PAGE_BREAK,
        // yet asking for pageIndex=0, itemIndex=3 must still clamp to the end of Page 0!
        const folder = await store.createFolder('', ['qlink_a', 'qlink_b'], 0, 3);
        expect(folder).not.toBeNull();

        expect(store.getPageCount()).toBe(2);
        expect(store.getPage(0).map((x) => x._id)).toEqual([PHOTOS_ID, SETTINGS_ID, folder._id]);
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_c', 'qlink_d']);

        store.destroy();
    });
});

describe('Launchpad drag-merge hover timer and single consolidated rerender', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    async function setupLaunchpadWithPages() {
        vi.resetModules();

        const sortableInstances = [];
        vi.doMock('../scripts/libs/sortable-loader.js', () => {
            class FakeSortable {
                constructor(pageEl, config) {
                    this.pageEl = pageEl;
                    this.config = config;
                    sortableInstances.push(this);
                }
                destroy() {}
            }
            return { getSortable: vi.fn(async () => FakeSortable) };
        });
        vi.doMock('../scripts/domains/quicklinks/context-menu.js', () => ({
            contextMenu: { close: vi.fn(), show: vi.fn() }
        }));
        vi.doMock('../scripts/shared/toast.js', () => ({
            toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), show: vi.fn() })
        }));
        vi.doMock('../scripts/platform/i18n.js', () => ({ t: (k) => k }));
        vi.doMock('../scripts/shared/dom.js', () => ({
            readCssVarMs: (_n, f) => f,
            readCssVarString: (_n, f) => f,
            updateElement: (el) => el
        }));
        vi.doMock('../scripts/shared/favicon.js', () => ({
            getFaviconUrlCandidates: () => [],
            setImageSrcWithFallback: vi.fn(),
            buildIconCacheKey: vi.fn(() => 'k')
        }));
        vi.doMock('../scripts/platform/modal-layer.js', () => ({
            modalLayer: {
                register: vi.fn(),
                unregister: vi.fn(),
                bringToFront: vi.fn(),
                shouldHandleClick: vi.fn(() => true),
                constructor: { LEVEL: { OVERLAY: 1, DIALOG: 2 } }
            }
        }));

        document.body.innerHTML = `
            <div id="launchpadOverlay">
                <div id="launchpadContainer">
                    <input id="launchpadSearchInput" />
                    <div id="launchpadSearchResults"></div>
                    <div class="launchpad-pages-wrapper"><div id="launchpadPages"></div></div>
                    <div id="launchpadIndicator"></div>
                </div>
            </div>
        `;

        const ids = ['qlink_a', 'qlink_b', 'qlink_c'];
        seedStore([PHOTOS_ID, SETTINGS_ID, 'qlink_a', 'qlink_b', PAGE_BREAK, 'qlink_c'], ids);

        const storeMod = await import('../scripts/domains/quicklinks/store.js');
        const lpMod = await import('../scripts/domains/quicklinks/launchpad.js');
        await storeMod.store.init();
        await lpMod.launchpad.init();
        await lpMod.launchpad.open();
        await lpMod.launchpad._gridSortableManager.preload();

        return { store: storeMod.store, launchpad: lpMod.launchpad, sortableInstances };
    }

    it('confirms merge via stationary hover timer, clears pending merge when dragging away, and rerenders once on drop', async () => {
        const { store, launchpad, sortableInstances } = await setupLaunchpadWithPages();

        const draggedEl = document.querySelector('.launchpad-item[data-id="qlink_a"]');
        const targetEl = document.querySelector('.launchpad-item[data-id="qlink_b"]');
        const page0 = document.querySelector('.launchpad-page[data-page="0"]');
        expect(draggedEl).not.toBeNull();
        expect(targetEl).not.toBeNull();

        const targetIcon = targetEl.querySelector('.launchpad-icon');
        targetIcon.getBoundingClientRect = () => ({
            left: 100,
            right: 172,
            top: 100,
            bottom: 172,
            width: 72,
            height: 72
        });

        const originalElementsFromPoint = document.elementsFromPoint;
        document.elementsFromPoint = vi.fn((x, y) => {
            if (x >= 96 && x <= 176 && y >= 96 && y <= 176) {
                return [targetIcon, targetEl, page0];
            }
            return [page0];
        });

        const page0Sortable = sortableInstances[0];
        page0Sortable.config.onStart({ item: draggedEl, from: page0, to: page0 });

        // Hover at center of targetEl and hold still — stationary timer should confirm merge.
        launchpad._handlePointerMove({ clientX: 136, clientY: 136 });
        expect(targetEl.classList.contains('folder-merge-hover')).toBe(true);
        expect(launchpad._pendingFolderMerge).toBeNull();

        vi.advanceTimersByTime(launchpad._FOLDER_MERGE_HOVER_MS_ITEM);
        expect(launchpad._pendingFolderMerge).toEqual({
            draggedId: 'qlink_a',
            targetId: 'qlink_b'
        });
        expect(targetEl.classList.contains('folder-merge-confirmed')).toBe(true);

        // Moving completely outside target icon cancels _pendingFolderMerge cleanly.
        launchpad._handlePointerMove({ clientX: 300, clientY: 300 });
        expect(launchpad._pendingFolderMerge).toBeNull();
        expect(targetEl.classList.contains('folder-merge-confirmed')).toBe(false);

        // Hover again and let timer confirm before releasing.
        launchpad._handlePointerMove({ clientX: 136, clientY: 136 });
        vi.advanceTimersByTime(launchpad._FOLDER_MERGE_HOVER_MS_ITEM);
        expect(launchpad._pendingFolderMerge).toEqual({
            draggedId: 'qlink_a',
            targetId: 'qlink_b'
        });

        const rerenderSpy = vi.spyOn(launchpad, '_rerenderPages');
        page0Sortable.config.onEnd({ item: draggedEl, from: page0, to: page0 });
        await vi.runAllTimersAsync();

        expect(rerenderSpy).toHaveBeenCalledTimes(1);
        expect(store.getPageCount()).toBe(2);
        expect(store.getPage(1).map((x) => x._id)).toEqual(['qlink_c']);
        expect(document.body.classList.contains('launchpad-dragging')).toBe(false);
        expect(document.body.classList.contains('app-dragging')).toBe(false);

        if (originalElementsFromPoint) {
            document.elementsFromPoint = originalElementsFromPoint;
        } else {
            delete document.elementsFromPoint;
        }
        launchpad.close();
        launchpad.destroy();
        store.destroy();
    });

    it('cleans up drag classes and ghost pages even when mergeItemsIntoFolder rejects', async () => {
        const { store, launchpad, sortableInstances } = await setupLaunchpadWithPages();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(store, 'mergeItemsIntoFolder').mockRejectedValueOnce(new Error('merge boom'));

        const draggedEl = document.querySelector('.launchpad-item[data-id="qlink_a"]');
        const page0 = document.querySelector('.launchpad-page[data-page="0"]');
        const page0Sortable = sortableInstances[0];

        page0Sortable.config.onStart({ item: draggedEl, from: page0, to: page0 });
        launchpad._createGhostPage();
        expect(store.getPageCount()).toBe(3);

        launchpad._pendingFolderMerge = { draggedId: 'qlink_a', targetId: 'qlink_b' };
        const rerenderSpy = vi.spyOn(launchpad, '_rerenderPages');

        page0Sortable.config.onEnd({ item: draggedEl, from: page0, to: page0 });
        await vi.runAllTimersAsync();

        expect(rerenderSpy).toHaveBeenCalledTimes(1);
        expect(store.getPageCount()).toBe(2);
        expect(document.body.classList.contains('launchpad-dragging')).toBe(false);
        expect(document.body.classList.contains('app-dragging')).toBe(false);

        launchpad.close();
        launchpad.destroy();
        store.destroy();
    });
});
