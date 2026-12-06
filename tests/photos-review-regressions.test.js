import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhotosWindow } from '../scripts/domains/photos/window.js';
import { assetsStore } from '../scripts/domains/backgrounds/assets-store.js';
import { libraryStore } from '../scripts/domains/backgrounds/library-store.js';
import { localFilesManager } from '../scripts/domains/backgrounds/source-local.js';
import { blobUrlManager } from '../scripts/domains/backgrounds/image-pipeline.js';
import { modalLayer } from '../scripts/platform/modal-layer.js';
import { WindowResizeController } from '../scripts/platform/window-interaction.js';

const thumbnail = 'blob:local-thumb';
const localItem = { id: 'local-1', source: 'local', thumbnail, fullImage: null };
const full = 'blob:local-original';
const file = { id: localItem.id, urls: { full, small: thumbnail } };
const deferred = () => {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
};
const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
};
const gallery = () => document.getElementById('photosBody');
const cards = () => [...gallery().querySelectorAll('.photos-card')];
const viewer = () => document.getElementById('photosImmersiveViewer');

describe('Photos composition regressions', () => {
    let photos;

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML =
            '<div class="mac-window-overlay" id="photosOverlay"><div class="mac-window photos-window" id="photosWindow"></div></div>';
        vi.stubGlobal(
            'IntersectionObserver',
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            }
        );
        vi.stubGlobal('requestIdleCallback', (cb) =>
            setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 1)
        );
        vi.stubGlobal('cancelIdleCallback', clearTimeout);
        vi.spyOn(libraryStore, 'init').mockResolvedValue();
        vi.spyOn(libraryStore, 'getAll').mockReturnValue([]);
        vi.spyOn(localFilesManager, 'init').mockResolvedValue();
        vi.spyOn(localFilesManager, 'getAllFiles').mockResolvedValue([]);
        vi.spyOn(localFilesManager, 'getAllFileIds').mockResolvedValue([]);
        vi.spyOn(assetsStore, 'getStats').mockResolvedValue({ thumbnailSize: 0, fullSize: 0 });
        photos = new PhotosWindow();
        photos.open();
    });

    afterEach(() => {
        photos?.destroy();
        modalLayer.destroy();
        document.body.replaceChildren();
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each(['load', 'error', 'timeout'])(
        'opens with the stable shell until stylesheet %s',
        async (outcome) => {
            // Install the critical styles without relying on jsdom to load external sheets.
            const style = document.createElement('style');
            style.textContent = readFileSync('styles/domains/photos-shell.css', 'utf8');
            document.head.append(style);
            // Force a fresh request, like the first click on the Photos dock item.
            document.querySelector('link[data-aura-photos-css]')?.remove();
            photos.close();
            photos.open();
            const win = document.getElementById('photosWindow');
            const link = document.querySelector('link[data-aura-photos-css]');
            try {
                const content = win.querySelector('.photos-content');
                expect(photos.isOpen).toBe(true);
                expect(getComputedStyle(win.querySelector('.photos-titlebar')).display).not.toBe(
                    'none'
                );
                expect(
                    getComputedStyle(win.querySelector('.photos-style-placeholder')).display
                ).toBe('block');
                expect(getComputedStyle(content).display).toBe('none');

                if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(2000);
                else link.dispatchEvent(new Event(outcome));
                await flush();

                expect(getComputedStyle(content).display).not.toBe('none');
                expect(photos.isOpen).toBe(true);
            } finally {
                style.remove();
            }
        }
    );

    it.each(['timer fallback', 'expired idle deadline'])(
        'renders a nonempty grid on %s',
        async (mode) => {
            vi.stubGlobal(
                'requestIdleCallback',
                mode === 'timer fallback'
                    ? undefined
                    : (cb) => setTimeout(() => cb({ didTimeout: true, timeRemaining: () => 0 }), 1)
            );
            vi.spyOn(photos, '_getItemsForCategory').mockResolvedValue(
                Array.from({ length: 49 }, (_, i) => ({ ...localItem, id: String(i) }))
            );
            void photos._renderCategory('local');
            await vi.advanceTimersByTimeAsync(100);
            expect(cards().map((card) => card.dataset.wallpaperId)).toEqual(
                Array.from({ length: 49 }, (_, i) => String(i))
            );
        }
    );

    it('rebuilds local favorite URLs after leaving their grid', async () => {
        libraryStore.getAll.mockReturnValue([{ kind: 'local', id: localItem.id }]);
        let reads = 0;
        localFilesManager.getAllFiles.mockImplementation(async () => [
            { id: localItem.id, urls: { small: 'blob:fav-' + ++reads } }
        ]);
        const render = async (category) => {
            const pending = photos._renderCategory(category);
            await vi.advanceTimersByTimeAsync(20);
            await pending;
        };
        await render('favorites');
        const first = cards()[0].querySelector('img').dataset.src;
        await render('bing');
        await render('favorites');
        expect(cards()[0].querySelector('img').dataset.src).not.toBe(first);
    });

    it.each([false, true])(
        'keeps undo actionable for its visible duration (close = %s)',
        async (close) => {
            const deletion = deferred();
            const snapshot = { id: localItem.id };
            vi.spyOn(localFilesManager, 'exportFileForUndo').mockResolvedValue(snapshot);
            vi.spyOn(localFilesManager, 'deleteFile').mockReturnValue(deletion.promise);
            const restore = vi
                .spyOn(localFilesManager, 'restoreExportedFile')
                .mockResolvedValue(true);
            vi.spyOn(localFilesManager, 'getFile').mockResolvedValue(file);
            const pending = photos._toggleLocalById(localItem.id);
            await vi.advanceTimersByTimeAsync(4000);
            deletion.resolve();
            await pending;
            if (close) photos.close();
            await vi.advanceTimersByTimeAsync(2000);
            const undo = document.querySelector('.toast-action');
            expect(undo).not.toBeNull();
            undo.click();
            await flush();
            expect(restore).toHaveBeenCalledWith(snapshot);
        }
    );

    it('does not insert an externally restored local card into a newer provider view', async () => {
        const read = deferred();
        const getFile = vi.spyOn(localFilesManager, 'getFile').mockReturnValue(read.promise);
        await vi.advanceTimersByTimeAsync(20);
        window.dispatchEvent(
            new CustomEvent('background:localfiles-changed', {
                detail: { action: 'restore', id: localItem.id }
            })
        );
        await flush();
        const switched = photos._renderCategory('bing');
        await vi.advanceTimersByTimeAsync(20);
        await switched;
        read.resolve(file);
        await flush();
        expect(cards()).toHaveLength(0);
        expect(gallery().querySelector('.photos-empty')).not.toBeNull();
        expect(photos._currentItems).toEqual([]);
        // A guarded single-card insert or a fresh grid render both satisfy the behavior.
        expect(getFile.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('finishes in-flight remote thumbnails while titlebar drag pauses the queue', async () => {
        const fetched = deferred();
        vi.stubGlobal(
            'fetch',
            vi.fn(() => fetched.promise)
        );
        vi.spyOn(assetsStore, 'isDegraded').mockReturnValue(false);
        vi.spyOn(assetsStore, 'getThumbnailWithMeta').mockResolvedValue(null);
        const card = photos._createWallpaperItemElement({
            id: 'remote-1',
            source: 'favorite',
            thumbnail: 'https://example.com/thumb.jpg'
        });
        gallery().append(card);
        const image = card.querySelector('img');
        image.decode = vi.fn().mockResolvedValue();
        photos._enqueueThumbnail(image);
        await flush();
        expect(fetch).toHaveBeenCalledTimes(1);
        photos._setWindowDragging(true);
        fetched.resolve({
            ok: true,
            type: 'basic',
            blob: async () => new Blob(['thumb'], { type: 'image/webp' })
        });
        await flush();
        photos._setWindowDragging(false);
        expect(image.getAttribute('src')).toMatch(/^blob:/);
        expect(image.dataset.thumbLoaded).toBe('1');
    });

    it('does not mark or persist a fetched thumbnail whose decode fails', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => ({
                ok: true,
                type: 'basic',
                blob: async () => new Blob(['invalid'], { type: 'image/webp' })
            }))
        );
        vi.stubGlobal(
            'Image',
            class {
                set src(_value) {
                    queueMicrotask(() => this.onerror?.());
                }
            }
        );
        vi.spyOn(assetsStore, 'isDegraded').mockReturnValue(false);
        vi.spyOn(assetsStore, 'getThumbnailWithMeta').mockResolvedValue(null);
        vi.spyOn(assetsStore, 'hasThumbnail').mockResolvedValue(false);
        vi.spyOn(assetsStore, 'saveThumbnail').mockResolvedValue();
        const card = photos._createWallpaperItemElement({
            id: 'corrupt-1',
            source: 'favorite',
            thumbnail: 'https://example.com/bad.webp'
        });
        gallery().append(card);
        const image = card.querySelector('img');
        image.decode = vi.fn().mockRejectedValue(new Error('decode failed'));
        photos._enqueueThumbnail(image);
        await vi.advanceTimersByTimeAsync(100);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(image.dataset.thumbLoaded).not.toBe('1');
        expect(assetsStore.saveThumbnail).not.toHaveBeenCalled();
    });

    it('aborts a pending thumbnail fetch on category change and does not save its result', async () => {
        const fetched = deferred();
        const fetchSpy = vi.fn(() => fetched.promise);
        vi.stubGlobal('fetch', fetchSpy);
        vi.spyOn(assetsStore, 'isDegraded').mockReturnValue(false);
        vi.spyOn(assetsStore, 'getThumbnailWithMeta').mockResolvedValue(null);
        vi.spyOn(assetsStore, 'saveThumbnail').mockResolvedValue();
        await vi.advanceTimersByTimeAsync(20);
        const card = photos._createWallpaperItemElement({
            id: 'pending',
            source: 'favorite',
            thumbnail: 'https://example.com/pending.webp'
        });
        gallery().append(card);
        const image = card.querySelector('img');
        photos._enqueueThumbnail(image);
        await flush();
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        await photos._renderCategory('bing');
        expect(fetchSpy.mock.calls[0][1].signal.aborted).toBe(true);
        fetched.resolve({
            ok: true,
            blob: async () => new Blob(['thumb'], { type: 'image/webp' })
        });
        await vi.advanceTimersByTimeAsync(50);
        expect(image.dataset.thumbLoaded).not.toBe('1');
        expect(assetsStore.saveThumbnail).not.toHaveBeenCalled();
    });

    it('settles a pending grid render when closed without committing any cards', async () => {
        await vi.advanceTimersByTimeAsync(20);
        vi.spyOn(photos, '_getItemsForCategory').mockResolvedValue([localItem]);
        let settled = false;
        void photos._renderCategory('local').then(() => {
            settled = true;
        });
        await flush(); // Item lookup finished, batch is waiting for its idle callback.
        photos.close();
        await flush();
        expect(settled).toBe(true);
        expect(cards()).toHaveLength(0);
    });

    it('downloads the local original even when the grid thumbnail is the only preview ready', async () => {
        const preview = deferred();
        const originalRead = vi
            .spyOn(localFilesManager, 'getFile')
            .mockImplementation((_id, _scope, opts) =>
                opts.includeSmall ? preview.promise : Promise.resolve(file)
            );
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => ({
                ok: true,
                type: 'basic',
                blob: async () => new Blob(['image'], { type: 'image/png' })
            }))
        );
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        photos._currentItems = [localItem];
        void photos._immersiveViewer.show(localItem.id, 'local');
        await flush();
        await photos._immersiveViewer._downloadCurrent();
        expect(originalRead).toHaveBeenCalledWith(
            localItem.id,
            expect.anything(),
            expect.objectContaining({
                includeFull: true,
                includeSmall: false
            })
        );
        expect(fetch).toHaveBeenCalledWith(full, expect.anything());
        preview.resolve(null);
    });

    it('Escape dismisses the immersive layer first, then the outer modal', async () => {
        await vi.advanceTimersByTimeAsync(20);
        const read = deferred();
        vi.spyOn(localFilesManager, 'getFile').mockReturnValue(read.promise);
        photos._currentItems = [localItem];
        void photos._immersiveViewer.show(localItem.id, 'local');
        const escape = () =>
            document.body.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Escape',
                    bubbles: true,
                    cancelable: true
                })
            );
        expect(viewer().classList.contains('is-visible')).toBe(true);
        escape();
        expect(viewer().classList.contains('is-visible')).toBe(false);
        expect(photos.isOpen).toBe(true);
        escape();
        expect(photos.isOpen).toBe(false);
        read.resolve(null);
    });

    it('reclaims Blob URLs returned after the preview was closed', async () => {
        const read = deferred();
        vi.spyOn(localFilesManager, 'getFile').mockReturnValue(read.promise);
        const release = vi.spyOn(blobUrlManager, 'release');
        photos._currentItems = [localItem];
        const opening = photos._immersiveViewer.show(localItem.id, 'local');
        await flush();
        expect(localFilesManager.getFile).toHaveBeenCalledTimes(1);
        photos._immersiveViewer.hide();
        await flush();
        read.resolve(file);
        await opening;
        expect(release.mock.calls.map(([url]) => url)).toEqual(
            expect.arrayContaining([full, thumbnail])
        );
        expect(viewer().classList.contains('is-visible')).toBe(false);
    });

    it('settles an unfinished preview load when the viewer is hidden', async () => {
        const imageStarted = vi.fn();
        vi.stubGlobal(
            'Image',
            class {
                set src(value) {
                    if (value) imageStarted(value);
                }
            }
        );
        vi.spyOn(localFilesManager, 'getFile').mockResolvedValue(file);
        photos._currentItems = [localItem];
        let settled = false;
        void photos._immersiveViewer.show(localItem.id, 'local').then(() => {
            settled = true;
        });
        await flush();
        expect(imageStarted).toHaveBeenCalled();
        photos._immersiveViewer.hide();
        await flush();
        expect(settled).toBe(true);
    });

    it('commits the last resize move on pointerup before the next frame', () => {
        const win = document.getElementById('photosWindow');
        const handle = win.querySelector('[data-resize="e"]');
        vi.spyOn(win, 'getBoundingClientRect').mockReturnValue({ width: 650, height: 450 });
        const resize = new WindowResizeController({ window: win, handles: [handle] });
        const fire = (type, x) =>
            handle.dispatchEvent(
                new MouseEvent(type, {
                    clientX: x,
                    button: 0,
                    bubbles: true,
                    cancelable: true
                })
            );
        try {
            fire('pointerdown', 100);
            fire('pointermove', 145);
            fire('pointerup', 145);
            expect(win.style.width).toBe('695px');
        } finally {
            resize.destroy();
        }
    });
});
