import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhotosWindow } from '../scripts/domains/photos/window.js';
import { assetsStore } from '../scripts/domains/backgrounds/assets-store.js';
import { libraryStore } from '../scripts/domains/backgrounds/library-store.js';
import { localFilesManager } from '../scripts/domains/backgrounds/source-local.js';
import { modalLayer } from '../scripts/platform/modal-layer.js';
import { t } from '../scripts/platform/i18n.js';

const remote = (id, provider = 'bing') => ({
    id,
    kind: 'remote',
    provider,
    username: id,
    favoritedAt: '2026-01-01T00:00:00.000Z',
    remote: {
        rawUrl: `https://example.com/${id}/original.jpg`,
        smallUrl: `https://example.com/${id}/thumbnail.jpg`
    }
});

const local = (id) => ({
    id,
    format: 'image',
    file: { id },
    urls: { full: `blob:${id}-full`, small: `blob:${id}-small` }
});

const byId = (id) => document.getElementById(id);
const card = (id) => document.querySelector(`.photos-card[data-wallpaper-id="${id}"]`);
const cardIds = () =>
    [...document.querySelectorAll('.photos-card')].map((element) => element.dataset.wallpaperId);
const select = (category) => document.querySelector(`[data-category="${category}"]`).click();
const advance = (ms = 30) => vi.advanceTimersByTimeAsync(ms);
const localChanged = (detail) =>
    window.dispatchEvent(new CustomEvent('background:localfiles-changed', { detail }));
const key = (element, value) =>
    element.dispatchEvent(
        new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })
    );

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function installImageLoader(canLoad = () => true) {
    vi.stubGlobal(
        'Image',
        class {
            set src(url) {
                this.url = url;
                if (!url) return;
                queueMicrotask(() => {
                    if (this.url !== url) return;
                    if (canLoad(url)) this.onload?.();
                    else this.onerror?.();
                });
            }
        }
    );
}

describe('Photos ownership and sequencing', () => {
    let photos;
    let favorites;
    let localFiles;
    let observers;
    let links;

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML =
            '<button id="launchPhotos">Photos</button><div class="mac-window-overlay" id="photosOverlay"><div class="mac-window photos-window" id="photosWindow"></div></div>';
        favorites = [];
        localFiles = [];
        observers = [];
        links = [];

        vi.stubGlobal(
            'IntersectionObserver',
            class {
                constructor(callback) {
                    this.callback = callback;
                    this.observed = new Set();
                    this.disconnect = vi.fn(() => this.observed.clear());
                    observers.push(this);
                }
                observe(card) {
                    this.observed.add(card);
                }
                unobserve(card) {
                    this.observed.delete(card);
                }
                intersect(cards = this.observed) {
                    this.callback([...cards].map((target) => ({ target, isIntersecting: true })));
                }
            }
        );
        vi.stubGlobal('requestIdleCallback', (callback) =>
            setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 20 }), 1)
        );
        vi.stubGlobal('cancelIdleCallback', clearTimeout);
        installImageLoader();

        vi.spyOn(libraryStore, 'init').mockResolvedValue();
        vi.spyOn(libraryStore, 'getAll').mockImplementation(({ provider } = {}) =>
            favorites.filter((entry) => !provider || entry.provider === provider)
        );
        vi.spyOn(libraryStore, 'get').mockImplementation(
            (id) => favorites.find((entry) => entry.id === id) || null
        );
        vi.spyOn(libraryStore, 'has').mockImplementation((id) => Boolean(libraryStore.get(id)));
        vi.spyOn(libraryStore, 'enqueueDownload').mockResolvedValue();
        vi.spyOn(localFilesManager, 'init').mockResolvedValue();
        vi.spyOn(localFilesManager, 'getAllFiles').mockImplementation(async () => [...localFiles]);
        vi.spyOn(localFilesManager, 'getAllFileIds').mockImplementation(async () =>
            localFiles.map((file) => file.id)
        );
        vi.spyOn(localFilesManager, 'getFile').mockImplementation(
            async (id) => localFiles.find((file) => file.id === id) || null
        );
        vi.spyOn(assetsStore, 'isDegraded').mockReturnValue(true);
        vi.spyOn(assetsStore, 'getFullImage').mockResolvedValue(null);
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
            links.push(this.download);
        });
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => ({ ok: false, status: 404 }))
        );

        photos = new PhotosWindow();
    });

    afterEach(() => {
        photos?.destroy();
        modalLayer.destroy();
        document.body.replaceChildren();
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    async function open() {
        byId('launchPhotos').focus();
        photos.open();
        document.querySelector('link[data-aura-photos-css]')?.dispatchEvent(new Event('load'));
        await advance();
    }

    it('keeps remote favorites visible when the single local scan fails', async () => {
        favorites = [remote('available')];
        localFilesManager.getAllFiles.mockRejectedValueOnce(new Error('local IDB read failed'));
        await open();

        expect(localFilesManager.getAllFiles).toHaveBeenCalledTimes(1);
        expect(cardIds()).toEqual(['available']);
    });

    it('keeps the Local upload controls pointer-reachable after the gallery stylesheet fails', async () => {
        const styles = document.createElement('style');
        styles.textContent =
            readFileSync('styles/components/mac-window-settings.css', 'utf8') +
            readFileSync('styles/domains/photos-shell.css', 'utf8');
        document.head.append(styles);
        document.querySelector('link[data-aura-photos-css]')?.remove();
        try {
            photos.open();
            document.querySelector('link[data-aura-photos-css]').dispatchEvent(new Event('error'));
            await advance();
            select('local');
            await advance();

            expect(getComputedStyle(byId('photosUploadBtn')).display).not.toBe('none');
            expect(getComputedStyle(byId('photosUploadBtn')).pointerEvents).toBe('auto');
        } finally {
            styles.remove();
        }
    });

    it('does not apply a different selected wallpaper after the chosen local file disappears', async () => {
        localFiles = [local('chosen'), local('unrelated')];
        const fallback = vi
            .spyOn(localFilesManager, 'getSelectedFile')
            .mockResolvedValue(localFiles[1]);
        const applyBackground = vi.fn().mockResolvedValue();
        photos._backgroundSystem = { applyBackground };
        await open();
        localFiles.shift();
        card('chosen').querySelector('[data-action="apply"]').click();
        await advance();

        expect(localFilesManager.getFile.mock.calls[0][0]).toBe('chosen');
        expect(localFilesManager.getFile.mock.calls[0][2]).toMatchObject({ includeFull: true });
        expect(fallback).not.toHaveBeenCalled();
        expect(applyBackground).not.toHaveBeenCalled();
        expect(document.querySelector('.toast-text')?.textContent).toBe(t('photosApplyError'));
    });

    it('removes a local favorite from All when its underlying file is deleted', async () => {
        localFiles = [local('physical')];
        favorites = [
            {
                id: 'physical',
                provider: 'files',
                kind: 'local',
                localFileId: 'physical',
                favoritedAt: '2026-01-01T00:00:00.000Z'
            }
        ];
        await open();
        expect(card('physical')?.dataset.source).toBe('favorite');
        localFiles = [];
        localChanged({ action: 'delete', id: 'physical' });
        await advance(350);

        expect(cardIds()).toEqual([]);
    });

    it('does not count a favorite whose local file is absent from the gallery', async () => {
        favorites = [
            {
                id: 'orphan-record',
                provider: 'files',
                kind: 'local',
                localFileId: 'missing-file',
                favoritedAt: '2026-01-01T00:00:00.000Z'
            },
            remote('available')
        ];
        await open();

        expect(cardIds()).toEqual(['available']);
        expect(byId('count-all').textContent).toBe('1');
        expect(byId('count-favorites').textContent).toBe('1');
    });

    it('does not append a local card deleted between the item read and the first render batch', async () => {
        localFiles = [local('removed'), local('survivor')];
        const missedBatch = [];
        vi.stubGlobal('requestIdleCallback', (callback) => {
            missedBatch.push(callback);
            return setTimeout(() => {}, 10000);
        });

        photos.open();
        await advance();
        expect(localFilesManager.getAllFiles).toHaveBeenCalled();
        expect(observers).toHaveLength(1);
        expect(cardIds()).toEqual([]);
        localFiles.shift();
        localChanged({ action: 'delete', id: 'removed' });
        await advance();
        for (const run of missedBatch.splice(0)) run({ didTimeout: true, timeRemaining: () => 0 });

        expect(cardIds()).toEqual(['survivor']);
    });

    it('does not leave a new grid or observer installed by an upload that finishes while closed', async () => {
        await open();
        select('local');
        await advance();
        const upload = deferred();
        const addFiles = vi.spyOn(localFilesManager, 'addFiles').mockReturnValue(upload.promise);
        const input = byId('photosUploadInput');
        Object.defineProperty(input, 'files', { value: [new File(['photo'], 'photo.jpg')] });
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await advance();
        expect(addFiles).toHaveBeenCalledTimes(1);
        photos.close();
        const readsAtClose = localFilesManager.getAllFiles.mock.calls.length;
        const observersAtClose = observers.length;

        localFiles.push(local('uploaded'));
        upload.resolve(localFiles);
        await advance();
        expect(photos.isOpen).toBe(false);
        expect(localFilesManager.getAllFiles).toHaveBeenCalledTimes(readsAtClose);
        expect(observers).toHaveLength(observersAtClose);

        await open();
        expect(cardIds()).toEqual(['uploaded']);
    });

    it('offers another Undo if restoring a deleted local original fails transiently', async () => {
        localFiles = [local('undo-me')];
        const snapshot = { id: 'undo-me', blobs: { full: new Blob(['original']) } };
        vi.spyOn(localFilesManager, 'exportFileForUndo').mockResolvedValue(snapshot);
        vi.spyOn(localFilesManager, 'deleteFile').mockImplementation(async () => {
            localFiles = [];
            localChanged({ action: 'delete', id: 'undo-me', origin: 'photos-window' });
        });
        const restore = vi
            .spyOn(localFilesManager, 'restoreExportedFile')
            .mockResolvedValueOnce(false)
            .mockImplementationOnce(async () => {
                localFiles = [local('undo-me')];
                localChanged({ action: 'restore', id: 'undo-me' });
                return true;
            });
        await open();
        card('undo-me').querySelector('[data-action="toggle"]').click();
        await advance(350);
        document.querySelector('.toast-action').click();
        await advance(350);
        expect(restore).toHaveBeenCalledTimes(1);
        const retry = [...document.querySelectorAll('.toast-action')].at(-1);
        expect(retry).toBeDefined();
        retry.click();
        await advance();

        expect(restore.mock.calls).toEqual([[snapshot], [snapshot]]);
        expect(cardIds()).toEqual(['undo-me']);
    });

    it('cancels the card removal if the same favorite is restored before the fade finishes', async () => {
        const favorite = remote('middle');
        const neighbors = [remote('first'), remote('third')];
        favorites = [...neighbors, favorite];
        vi.spyOn(libraryStore, 'remove').mockImplementation(async () => {
            favorites = neighbors;
            return true;
        });
        const upsert = vi.spyOn(libraryStore, 'upsert').mockImplementation(async (entry) => {
            favorites = [...neighbors, entry];
            return true;
        });
        await open();
        card(favorite.id).querySelector('[data-action="toggle"]').click();
        await advance();
        document.querySelector('.toast-action').click();
        await advance(400);

        expect(upsert).toHaveBeenCalledWith(favorite);
        expect(cardIds()).toEqual(['first', 'middle', 'third']);
        expect(card(favorite.id).style.opacity).not.toBe('0');
        card(favorite.id).click();
        await advance();
        expect(byId('immersiveCounter').textContent).toBe('2 / 3');
    });

    it('does not offer Undo to resurrect a favorite concurrently removed outside Photos', async () => {
        const favorite = remote('external-remove');
        favorites = [favorite];
        const remove = vi.spyOn(libraryStore, 'remove').mockImplementation(async () => {
            favorites = [];
            return false; // The authoritative storage record disappeared before the lock.
        });
        await open();
        card(favorite.id).querySelector('[data-action="toggle"]').click();
        await advance(400);

        expect(remove).toHaveBeenCalledWith(favorite.id);
        expect(cardIds()).toEqual([]);
        expect(document.querySelector('.toast-action')).toBeNull();
    });

    it('does not exhaust the new grid queue on reads from an abandoned observer generation', async () => {
        favorites = Array.from({ length: 6 }, (_, index) => remote(`hold-${index}`));
        localFiles = [local('can-decode')];
        await open();
        select('bing');
        await advance();
        const oldObserver = observers.at(-1);
        const oldCards = [...oldObserver.observed];
        expect(oldCards).toHaveLength(6);
        const oldReads = deferred();
        assetsStore.isDegraded.mockReturnValue(false);
        const lookup = vi
            .spyOn(assetsStore, 'getThumbnailWithMeta')
            .mockReturnValue(oldReads.promise);
        oldObserver.intersect();
        await advance();
        expect(lookup).toHaveBeenCalledTimes(6);

        select('local');
        await advance();
        expect(oldObserver.disconnect).toHaveBeenCalled();
        oldObserver.intersect(oldCards);
        const image = card('can-decode').querySelector('img');
        image.decode = vi.fn().mockResolvedValue();
        observers.at(-1).intersect();
        await advance();
        try {
            expect(image.getAttribute('src')).toBe('blob:can-decode-small');
            expect(image.dataset.thumbLoaded).toBe('1');
        } finally {
            oldReads.resolve(null);
            await advance();
        }
        expect(lookup).toHaveBeenCalledTimes(6);
    });

    it('does not recreate a thumbnail after Clear Cache commits during compression', async () => {
        favorites = [remote('stale-cache-write')];
        const compressed = deferred();
        const fetched = new Blob(['jpeg'], { type: 'image/jpeg' });
        assetsStore.isDegraded.mockReturnValue(false);
        vi.spyOn(assetsStore, 'getThumbnailWithMeta').mockResolvedValue(null);
        vi.spyOn(assetsStore, 'getStats').mockResolvedValue({ thumbnailSize: 0, fullSize: 0 });
        vi.spyOn(assetsStore, 'hasThumbnail').mockResolvedValue(false);
        const compress = vi
            .spyOn(assetsStore, 'compressBlobToThumbnail')
            .mockReturnValue(compressed.promise);
        const save = vi.spyOn(assetsStore, 'saveThumbnail').mockResolvedValue(true);
        const clear = vi.spyOn(assetsStore, 'clear').mockResolvedValue();
        fetch.mockResolvedValue({ ok: true, blob: async () => fetched });
        await open();
        card('stale-cache-write').querySelector('img').decode = vi.fn().mockResolvedValue();
        observers.at(-1).intersect();
        await advance();
        expect(compress).toHaveBeenCalledWith(fetched);
        byId('photosStorageClear').click();
        document.querySelector('.toast-action').click();
        await advance();
        expect(clear).toHaveBeenCalledTimes(1);
        compressed.resolve(new Blob(['webp'], { type: 'image/webp' }));
        await advance();

        expect(save).not.toHaveBeenCalled();
    });

    it.each(['retained', 'fading out', 'detached', 'new category'])(
        'persists a legacy thumbnail network upgrade only while its card is current (%s)',
        async (state) => {
            const favorite = remote('legacy-thumb');
            favorites = [favorite];
            const network = deferred();
            const legacy = new Blob(['old'], { type: 'image/webp' });
            const upgraded = new Blob(['new'], { type: 'image/webp' });
            assetsStore.isDegraded.mockReturnValue(false);
            vi.spyOn(assetsStore, 'getStats').mockResolvedValue({ thumbnailSize: 0, fullSize: 0 });
            vi.spyOn(assetsStore, 'getThumbnailWithMeta').mockResolvedValue({
                blob: legacy,
                thumbnailVersion: 1
            });
            const tryCached = vi
                .spyOn(assetsStore, 'upgradeThumbnailFromCache')
                .mockResolvedValue(null);
            const compress = vi
                .spyOn(assetsStore, 'compressToThumbnail')
                .mockReturnValue(network.promise);
            const save = vi.spyOn(assetsStore, 'saveThumbnail').mockResolvedValue(true);
            vi.spyOn(libraryStore, 'remove').mockImplementation(async () => {
                favorites = [];
                return true;
            });
            await open();
            const oldCard = card(favorite.id);
            observers.at(-1).intersect();
            await advance();
            expect(tryCached).toHaveBeenCalledWith(favorite.id);
            expect(compress).toHaveBeenCalledWith(favorite.remote.smallUrl);
            expect(oldCard.querySelector('img').dataset.thumbLoaded).toBe('1');

            if (state === 'fading out' || state === 'detached') {
                oldCard.querySelector('[data-action="toggle"]').click();
                await advance(state === 'fading out' ? 30 : 350);
            } else if (state === 'new category') {
                select('local');
                await advance();
            }
            expect(oldCard.isConnected).toBe(['retained', 'fading out'].includes(state));
            network.resolve(upgraded);
            await advance();

            if (state === 'retained') {
                expect(save).toHaveBeenCalledWith(
                    favorite.id,
                    upgraded,
                    expect.objectContaining({ sourceUrl: favorite.remote.smallUrl })
                );
            } else {
                expect(save).not.toHaveBeenCalled();
            }
            if (state === 'new category') {
                select('all');
                await advance();
                observers.at(-1).intersect();
                await advance();
                expect(compress).toHaveBeenCalledTimes(2);
                expect(save).toHaveBeenCalledTimes(1);
            }
        }
    );

    it('commits the freshest viewer list even if Next is clicked while it is being read', async () => {
        favorites = ['first', 'second', 'removed'].map((id) => remote(id));
        await open();
        card('first').click();
        await advance();
        expect(byId('immersiveCounter').textContent).toBe('1 / 3');
        const list = deferred();
        localFilesManager.getAllFiles.mockResolvedValueOnce([]).mockReturnValueOnce(list.promise);
        favorites.pop();
        localChanged({ reason: 'storage' });
        await advance();
        expect(localFilesManager.getAllFiles.mock.calls.at(-1)[0]).toMatch(/^photos-viewer-list-/);
        byId('immersiveToolbarNext').click();
        await advance();
        list.resolve([]);
        await advance();

        expect(byId('immersiveCounter').textContent).toBe('2 / 2');
        expect(byId('immersiveToolbarNext').disabled).toBe(true);
        expect(byId('immersiveTopbarMeta').textContent).toBe('@second');
    });

    it('shows the new item metadata and counter even when that preview fails to decode', async () => {
        favorites = [remote('a-working'), remote('b-broken')];
        installImageLoader((url) => !url.includes('/b-broken/'));
        await open();
        card('a-working').click();
        await advance();
        byId('immersiveInfo').click();
        expect(byId('immersiveInfoPanel').textContent).toContain('@a-working');
        byId('immersiveToolbarNext').click();
        await advance();

        expect(byId('immersiveError').style.display).toBe('flex');
        expect(byId('immersiveCounter').textContent).toBe('2 / 2');
        expect(byId('immersiveTopbarMeta').textContent).toBe('@b-broken');
        expect(byId('immersiveInfoPanel').textContent).toContain('@b-broken');
        expect(byId('immersiveInfoPanel').textContent).not.toContain('@a-working');
    });

    it('uses the viewer-owned preview if a grid reload invalidates the original card URL', async () => {
        localFiles = [local('kept')];
        installImageLoader((url) => url === 'blob:viewer-small');
        const read = deferred();
        localFilesManager.getFile.mockReturnValue(read.promise);
        await open();
        card('kept').click();
        await advance();
        expect(localFilesManager.getFile).toHaveBeenCalledTimes(1);
        localFiles = [{ ...localFiles[0], urls: { small: 'blob:new-grid-small' } }];
        localChanged({ reason: 'storage' });
        await advance();
        expect(card('kept').querySelector('img').dataset.src).toBe('blob:new-grid-small');
        read.resolve({
            id: 'kept',
            urls: { small: 'blob:viewer-small', full: 'blob:broken-full' }
        });
        await advance();

        expect(byId('immersiveImage').getAttribute('src')).toBe('blob:viewer-small');
        expect(byId('immersiveError').style.display).toBe('none');
    });

    it('opens a card through a keyboard-focusable control and returns focus on Back', async () => {
        favorites = [remote('keyboard')];
        await open();
        const preview = card('keyboard').querySelector('button[data-action="preview"]');
        expect(preview).not.toBeNull();
        preview.focus();
        expect(document.activeElement).toBe(preview);
        preview.click(); // Native keyboard button activation dispatches this same click.
        await advance();
        const viewer = byId('photosImmersiveViewer');
        expect(viewer.contains(document.activeElement)).toBe(true);
        expect(document.querySelector('.photos-content').hasAttribute('inert')).toBe(true);
        byId('immersiveClose').click();
        expect(document.activeElement).toBe(preview);
        expect(document.querySelector('.photos-content').hasAttribute('inert')).toBe(false);
    });

    it('does not hijack Enter on an immersive control to apply the wallpaper', async () => {
        favorites = [remote('key-action')];
        const applyBackground = vi.fn().mockResolvedValue();
        photos._backgroundSystem = { applyBackground };
        await open();
        card('key-action').click();
        await advance();
        const back = byId('immersiveClose');
        back.focus();
        expect(key(back, 'Enter')).toBe(true);
        await advance();
        expect(applyBackground).not.toHaveBeenCalled();
    });

    it('does not carry the previous viewer wheel throttle across Back and reopen', async () => {
        favorites = [remote('a-start'), remote('b-next')];
        await open();
        const wheel = () =>
            byId('photosImmersiveViewer').dispatchEvent(
                new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true })
            );
        card('a-start').click();
        await advance();
        wheel();
        await advance();
        expect(byId('immersiveCounter').textContent).toBe('2 / 2');
        byId('immersiveClose').click();
        card('a-start').click();
        await advance();
        expect(byId('immersiveCounter').textContent).toBe('1 / 2');
        wheel();
        await advance();

        expect(byId('immersiveCounter').textContent).toBe('2 / 2');
    });

    it('retains the slider’s latest value and the gallery width through rapid close and reopen', async () => {
        await open();
        const slider = byId('photosDensitySlider');
        for (const value of ['220', '260']) {
            slider.value = value;
            slider.dispatchEvent(new Event('input', { bubbles: true }));
        }
        photos.close();
        await open();

        expect(slider.value).toBe('260');
        expect(byId('photosBody').style.getPropertyValue('--photos-card-min-width')).toBe('260px');
    });

    it('downloads the captured GIF with its original type after navigating and closing', async () => {
        localFiles = [local('animated'), local('other-image')];
        const download = deferred();
        globalThis.fetch.mockImplementation(() => download.promise);
        await open();
        card('animated').click();
        await advance();
        byId('immersiveDownload').click();
        await advance();
        expect(fetch).toHaveBeenCalledWith('blob:animated-full', expect.anything());
        byId('immersiveToolbarNext').click();
        photos.close();
        download.resolve({
            ok: true,
            blob: async () => new Blob(['GIF89a'], { type: 'image/gif' })
        });
        await advance();

        expect(links).toEqual(['wallpaper-animated.gif']);
    });
    it('propagates the real AssetsStore clear failure to the Photos toast', async () => {
        assetsStore.isDegraded.mockReturnValue(false);
        vi.spyOn(assetsStore, 'init').mockResolvedValue();
        vi.spyOn(assetsStore, 'getStats').mockResolvedValue({ thumbnailSize: 10, fullSize: 0 });
        const openDb = vi
            .spyOn(assetsStore, '_openDb')
            .mockRejectedValue(new Error('IDB unavailable'));
        await open();
        byId('photosStorageClear').click();
        document.querySelector('.toast-action').click();
        await advance();
        expect(openDb).toHaveBeenCalled();
        expect([...document.querySelectorAll('.toast-text')].map((n) => n.textContent)).toContain(
            t('photosStorageClearFailed')
        );
    });

    it('leaves focus on the launcher after closing before the shared open frame', async () => {
        byId('launchPhotos').focus();
        photos.open();
        photos.close();
        expect(document.activeElement.id).toBe('launchPhotos');
        await advance();
        expect(document.activeElement.id).toBe('launchPhotos');
    });
});
