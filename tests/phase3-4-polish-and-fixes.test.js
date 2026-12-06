import fs from 'node:fs';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { ImmersiveViewer } from '../scripts/domains/photos/immersive-viewer.js';
import { assetsStore } from '../scripts/domains/backgrounds/assets-store.js';
import { libraryStore } from '../scripts/domains/backgrounds/library-store.js';
import { getZoneColors } from '../scripts/domains/backgrounds/smart-crop.js';
import { backgroundApplyMethods } from '../scripts/domains/backgrounds/background-apply.js';
import { initSearch } from '../scripts/domains/search.js';
import { BackupManager } from '../scripts/platform/backup-manager.js';
import { WebDAVClient } from '../scripts/shared/webdav-client.js';
import { freshDockWithMocks, mountDockDom } from './dock-test-helpers.js';

function createViewerDom(items = []) {
    document.body.innerHTML = `
        <div id="photosWin">
            <div class="photos-gallery">
                ${items
                    .map(
                        (it) =>
                            `<div class="photos-card" data-id="${it.id}" data-source="${it.source}">
                                <img class="photos-card-img" src="${it.thumbnail || ''}" />
                            </div>`
                    )
                    .join('')}
            </div>
            <div id="photosImmersiveViewer" class="photos-immersive-viewer">
                <span id="immersiveTopbarMeta"></span>
                <img id="immersiveImage" class="immersive-image" />
                <div id="immersiveLoading" style="display:none"></div>
                <div id="immersiveError" style="display:none"><span id="immersiveErrorText"></span></div>
                <div id="immersiveToolbar">
                    <span id="immersiveCounter"></span>
                    <button id="immersiveToolbarPrev"></button>
                    <button id="immersiveToolbarNext"></button>
                    <button id="immersiveInfo"></button>
                    <button id="immersiveFavorite"></button>
                    <button id="immersiveApply"></button>
                </div>
                <div id="immersiveInfoPanel"></div>
            </div>
        </div>
    `;
    const winEl = document.getElementById('photosWin');
    return {
        _window: winEl,
        _currentItems: items,
        _currentCategory: 'favorites',
        _events: { add: vi.fn() },
        _timers: {
            setTimeout: vi.fn(),
            clearTimeout: vi.fn()
        },
        _pendingLocalDeletes: new Set(),
        _clearElement(el) {
            if (el) el.innerHTML = '';
        },
        _safeUrl: (u) => u,
        _isSafeUrl: () => true,
        _isAppendableRemoteUrl: () => true,
        _buildUrlWithParams: (url) => url,
        _safeFilenamePart: (s) => s,
        _requestIdle: vi.fn(),
        _getCardElementsById(id) {
            return [...winEl.querySelectorAll(`.photos-card[data-id="${id}"]`)];
        },
        _getFavoriteItems: () => items.filter((i) => i.source === 'favorite'),
        _getLocalItems: () => [],
        _getAllItems: () => items,
        _applyWallpaper: vi.fn(async () => {})
    };
}

function makeFakeIdbRequest(result) {
    const req = { result, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
}

describe('P0 & Phase 3–4 optimizations and bug fixes', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        const root = document.documentElement;
        delete root.dataset.topTone;
        delete root.dataset.clockTone;
        delete root.dataset.bottomTone;
        root.style.removeProperty('--ct-wallpaper-color');
        root.style.removeProperty('--ct-wallpaper-color-top');
        root.style.removeProperty('--ct-wallpaper-color-center');
        root.style.removeProperty('--ct-wallpaper-color-bottom');
        root.style.removeProperty('--bg-overlay');
        vi.doUnmock('../scripts/domains/quicklinks/store.js');
        vi.doUnmock('../scripts/libs/sortable-loader.js');
        vi.doUnmock('../scripts/shared/favicon.js');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    describe('P0 ImmersiveViewer blur placeholder cleanup', () => {
        it('clears is-blur-placeholder via smooth sharp reveal for cached favorite blobs', async () => {
            vi.useFakeTimers();
            const favItem = {
                id: 'fav-unsplash-1',
                source: 'favorite',
                kind: 'remote',
                provider: 'unsplash',
                thumbnail: 'https://images.unsplash.com/thumb.jpg',
                rawUrl: 'https://images.unsplash.com/full.jpg',
                remote: {
                    rawUrl: 'https://images.unsplash.com/full.jpg',
                    downloadUrl: 'https://images.unsplash.com/full.jpg'
                }
            };
            const host = createViewerDom([favItem]);
            const viewer = new ImmersiveViewer(host);

            vi.spyOn(libraryStore, 'init').mockResolvedValue();
            vi.spyOn(libraryStore, 'get').mockReturnValue(favItem);
            vi.spyOn(assetsStore, 'getFullImage').mockResolvedValue(
                new Blob(['full-jpeg'], { type: 'image/jpeg' })
            );
            vi.spyOn(assetsStore, 'isDegraded').mockReturnValue(true);
            vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-full-fav-1');
            vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

            class MockImage {
                constructor() {
                    this.onload = null;
                    this.onerror = null;
                    this.decoding = 'async';
                    this._src = '';
                }
                set src(val) {
                    this._src = val;
                    if (val) {
                        queueMicrotask(() => this.onload?.());
                    }
                }
                get src() {
                    return this._src;
                }
                decode() {
                    return Promise.resolve();
                }
            }
            vi.stubGlobal('Image', MockImage);

            await viewer.show('fav-unsplash-1', 'favorite');

            const imageEl = document.getElementById('immersiveImage');
            expect(imageEl.getAttribute('src')).toBe('blob:mock-full-fav-1');
            expect(imageEl.classList.contains('is-sharp')).toBe(true);
            expect(imageEl.classList.contains('is-transitioning')).toBe(false);

            vi.advanceTimersByTime(550);
            expect(imageEl.classList.contains('is-blur-placeholder')).toBe(false);
            expect(imageEl.classList.contains('is-sharp')).toBe(false);
            expect(imageEl.classList.contains('is-transitioning')).toBe(false);
            viewer.destroy();
        });

        it('opens preloaded _preloadCache images without adding is-blur-placeholder', async () => {
            const item = {
                id: 'sys-1',
                source: 'system',
                thumbnail: 'https://example.com/thumb.jpg',
                fullImage: 'https://example.com/full.jpg'
            };
            const host = createViewerDom([item]);
            const viewer = new ImmersiveViewer(host);
            viewer._preloadCache.set('system:sys-1', 'blob:preloaded-full-1');

            class InstantImage {
                set src(val) {
                    this._src = val;
                    if (val) queueMicrotask(() => this.onload?.());
                }
                get src() {
                    return this._src;
                }
                decode() {
                    return Promise.resolve();
                }
            }
            vi.stubGlobal('Image', InstantImage);

            const imageEl = document.getElementById('immersiveImage');
            const showPromise = viewer.show('sys-1', 'system');
            // Before awaiting preload/swap microtasks, cached preview must already avoid blur placeholder.
            expect(imageEl.classList.contains('is-blur-placeholder')).toBe(false);
            await showPromise;
            expect(imageEl.classList.contains('is-blur-placeholder')).toBe(false);
            expect(imageEl.classList.contains('is-sharp')).toBe(false);
            viewer.destroy();
        });

        it('guards sharp cleanup timers against rapid navigation and clears classes on hide()', async () => {
            vi.useFakeTimers();
            const items = [
                {
                    id: 'u1',
                    source: 'favorite',
                    kind: 'remote',
                    provider: 'unsplash',
                    thumbnail: 'https://example.com/t1.jpg',
                    rawUrl: 'https://example.com/f1.jpg',
                    remote: { rawUrl: 'https://example.com/f1.jpg', downloadUrl: 'https://example.com/f1.jpg' }
                },
                {
                    id: 'u2',
                    source: 'favorite',
                    kind: 'remote',
                    provider: 'unsplash',
                    thumbnail: 'https://example.com/t2.jpg',
                    rawUrl: 'https://example.com/f2.jpg',
                    remote: { rawUrl: 'https://example.com/f2.jpg', downloadUrl: 'https://example.com/f2.jpg' }
                }
            ];
            const host = createViewerDom(items);
            const viewer = new ImmersiveViewer(host);

            vi.spyOn(libraryStore, 'init').mockResolvedValue();
            vi.spyOn(libraryStore, 'get').mockImplementation((id) => items.find((i) => i.id === id) || null);
            vi.spyOn(assetsStore, 'getFullImage').mockResolvedValue(null);
            vi.spyOn(assetsStore, 'isDegraded').mockReturnValue(true);

            let holdSecondLoad = false;
            const seenSrcs = [];
            const pendingLoadResolvers = [];
            class ControlledImage {
                set src(val) {
                    this._src = val;
                    if (!val) return;
                    seenSrcs.push(val);
                    if (holdSecondLoad && val.includes('f2.jpg')) {
                        pendingLoadResolvers.push(() => this.onload?.());
                    } else {
                        queueMicrotask(() => this.onload?.());
                    }
                }
                get src() {
                    return this._src;
                }
                decode() {
                    return Promise.resolve();
                }
            }
            vi.stubGlobal('Image', ControlledImage);

            await viewer.show('u1', 'favorite');
            const imageEl = document.getElementById('immersiveImage');
            expect(imageEl.classList.contains('is-blur-placeholder')).toBe(true);
            expect(imageEl.classList.contains('is-sharp')).toBe(true);

            // Switch to item 2 mid-transition before item 1's 520ms cleanup fires
            vi.advanceTimersByTime(300);
            holdSecondLoad = true;
            viewer._currentImageIndex = 1;
            const nav2Promise = viewer._loadCurrentImage();
            await vi.advanceTimersByTimeAsync(10);
            expect(seenSrcs.some((s) => s.includes('f2.jpg'))).toBe(true);
            expect(pendingLoadResolvers.length).toBeGreaterThan(0);
            expect(imageEl.classList.contains('is-blur-placeholder')).toBe(true);
            expect(imageEl.classList.contains('is-sharp')).toBe(false);

            // Advance past item 1's 520ms mark; seq guard must keep item 2's placeholder intact
            vi.advanceTimersByTime(300);
            expect(imageEl.classList.contains('is-blur-placeholder')).toBe(true);

            // Finish item 2 load -> enters sharp transition -> hide() clears all visual states immediately
            pendingLoadResolvers.forEach((fn) => fn());
            await nav2Promise;
            expect(imageEl.classList.contains('is-sharp')).toBe(true);

            viewer.hide();
            expect(imageEl.classList.contains('is-blur-placeholder')).toBe(false);
            expect(imageEl.classList.contains('is-sharp')).toBe(false);
            expect(imageEl.classList.contains('is-transitioning')).toBe(false);
            viewer.destroy();
        });
    });

    describe('Phase 3 3-zone luminance sampling and restrained glass wiring', () => {
        it('extracts accurate top, center, bottom, and overall zone colors in getZoneColors()', () => {
            const size = 12;
            const pixels = new Uint8ClampedArray(size * size * 4);
            for (let y = 0; y < size; y++) {
                const [r, g, b] = y < 3 ? [240, 240, 240] : y >= 9 ? [238, 238, 238] : [16, 16, 16];
                for (let x = 0; x < size; x++) {
                    const i = (y * size + x) * 4;
                    pixels[i] = r;
                    pixels[i + 1] = g;
                    pixels[i + 2] = b;
                    pixels[i + 3] = 255;
                }
            }

            const origCreate = document.createElement.bind(document);
            vi.spyOn(document, 'createElement').mockImplementation((tag, opts) => {
                if (tag === 'canvas') {
                    return /** @type {any} */ ({
                        width: 0,
                        height: 0,
                        getContext: () => ({
                            drawImage: vi.fn(),
                            getImageData: () => ({ data: pixels })
                        })
                    });
                }
                return origCreate(tag, opts);
            });

            const zones = getZoneColors(/** @type {any} */ ({}));
            expect(zones).toEqual({
                top: '#f0f0f0',
                center: '#101010',
                bottom: '#eeeeee',
                overall: '#808080'
            });
        });

        it('publishes zone CSS vars, sets root zone tones, and handles standalone receiver safely', () => {
            const events = [];
            const handler = (e) => events.push(e.detail);
            window.addEventListener('background:applied', handler);
            try {
                backgroundApplyMethods._emitBackgroundApplied.call(
                    {},
                    {
                        type: 'color',
                        color: '#7d7d7d',
                        zones: {
                            top: '#f0f0f0',
                            center: '#101010',
                            bottom: '#eeeeee',
                            overall: '#7d7d7d'
                        }
                    }
                );

                const root = document.documentElement;
                expect(root.style.getPropertyValue('--ct-wallpaper-color-top')).toBe('#f0f0f0');
                expect(root.style.getPropertyValue('--ct-wallpaper-color-center')).toBe('#101010');
                expect(root.style.getPropertyValue('--ct-wallpaper-color-bottom')).toBe('#eeeeee');
                expect(root.dataset.topTone).toBe('light');
                expect(root.dataset.clockTone).toBe('dark');
                expect(root.dataset.bottomTone).toBe('light');
                expect(events).toHaveLength(1);
                expect(events[0].zones).toMatchObject({
                    top: '#f0f0f0',
                    center: '#101010',
                    bottom: '#eeeeee'
                });
            } finally {
                window.removeEventListener('background:applied', handler);
            }
        });

        it('wires Search to center zone and Dock to position-specific top/bottom zones with overlay compensation', async () => {
            const template = new DOMParser().parseFromString(
                fs.readFileSync('newtab.html', 'utf8'),
                'text/html'
            );
            document.body.replaceChildren(
                template.querySelector('.layout-container').cloneNode(true),
                template.querySelector('#engineSwitcherOverlay').cloneNode(true)
            );
            const search = initSearch();
            try {
                window.dispatchEvent(
                    new CustomEvent('background:applied', {
                        detail: {
                            color: '#cccccc',
                            zones: {
                                top: '#ffffff',
                                center: '#101010',
                                bottom: '#ffffff',
                                overall: '#cccccc'
                            }
                        }
                    })
                );
                expect(document.getElementById('searchContainer')?.dataset.backdropTone).toBe('dark');
            } finally {
                search.destroy();
            }

            mountDockDom();
            const { dock, store } = await freshDockWithMocks({ silenceConsole: true });
            try {
                dock.init();
                window.dispatchEvent(
                    new CustomEvent('background:applied', {
                        detail: {
                            color: '#888888',
                            zones: {
                                top: '#111111',
                                center: '#888888',
                                bottom: '#eeeeee',
                                overall: '#888888'
                            }
                        }
                    })
                );
                expect(dock.container.dataset.position).toBe('bottom');
                expect(dock.container.dataset.backdropTone).toBe('light');

                store.settings.dockPosition = 'top';
                dock._applySettings();
                expect(dock.container.dataset.position).toBe('top');
                expect(dock.container.dataset.backdropTone).toBe('dark');

                store.settings.dockPosition = 'bottom';
                dock._applySettings();
                expect(dock.container.dataset.backdropTone).toBe('light');

                window.dispatchEvent(
                    new CustomEvent('background:filters-changed', { detail: { overlay: 0.85 } })
                );
                expect(dock.container.dataset.backdropTone).toBe('dark');
            } finally {
                dock.destroy();
            }
        });
    });

    describe('Phase 4 streaming backup, WebDAV fast-path, and slimmed assets', () => {
        it('streams IDB records key-by-key in _exportIDBToZipStream without calling getAll()', async () => {
            const manager = new BackupManager();
            const [configKey, config] =
                Object.entries(manager._getIdbConfigs()).find(([, cfg]) => cfg.required) ||
                Object.entries(manager._getIdbConfigs())[0];
            vi.spyOn(manager, '_getIdbConfigs').mockReturnValue({ [configKey]: config });
            const blobField = config.blobFields[0];

            const records = new Map([
                [
                    'rec-1',
                    {
                        id: 'rec-1',
                        name: 'alpha.jpg',
                        [blobField]: new Blob(['blob-1'], { type: 'image/jpeg' })
                    }
                ],
                [
                    'rec-2',
                    {
                        id: 'rec-2',
                        name: 'beta.jpg',
                        [blobField]: new Blob(['blob-2'], { type: 'image/jpeg' })
                    }
                ]
            ]);

            const getAllSpy = vi.fn(() => {
                throw new Error('getAll should not be called');
            });
            const getAllKeysSpy = vi.fn(() => makeFakeIdbRequest([...records.keys()]));
            const getSpy = vi.fn((key) => makeFakeIdbRequest(records.get(key)));
            const closeSpy = vi.fn();

            vi.spyOn(manager, '_openDatabase').mockResolvedValue(
                /** @type {any} */ ({
                    close: closeSpy,
                    transaction: () => ({
                        objectStore: () => ({
                            getAll: getAllSpy,
                            getAllKeys: getAllKeysSpy,
                            get: getSpy
                        })
                    })
                })
            );

            const emittedFiles = new Map();
            const emittedBlobs = new Map();
            vi.spyOn(manager, '_addFileToZip').mockImplementation((_z, path, u8) => {
                emittedFiles.set(path, new TextDecoder().decode(u8));
            });
            vi.spyOn(manager, '_addBlobToZip').mockImplementation(async (_z, path, blob) => {
                emittedBlobs.set(path, blob.size);
            });

            const basePath = `idb/${manager._getIdbPathMap()[configKey] || configKey}`;
            const stats = await manager._exportIDBToZipStream(configKey, {}, basePath);

            expect(getAllSpy).not.toHaveBeenCalled();
            expect(getAllKeysSpy).toHaveBeenCalledTimes(1);
            expect(getSpy).toHaveBeenCalledTimes(2);
            expect(closeSpy).toHaveBeenCalledTimes(1);
            expect(stats.entries).toBe(2);
            expect(stats.totalSize).toBe(12);

            const parsedIndex = JSON.parse(emittedFiles.get(`${basePath}/index.json`));
            expect(parsedIndex).toHaveLength(2);
            expect(emittedBlobs.get(`${basePath}/blobs/rec-1/${blobField}.bin`)).toBe(6);
            expect(emittedBlobs.get(`${basePath}/blobs/rec-2/${blobField}.bin`)).toBe(6);
        });

        it('checks staging blob existence via O(1) store.getKey() without reading Blob payloads', async () => {
            const manager = new BackupManager();
            const [configKey, config] =
                Object.entries(manager._getIdbConfigs()).find(([, cfg]) => cfg.required) ||
                Object.entries(manager._getIdbConfigs())[0];
            vi.spyOn(manager, '_getIdbConfigs').mockReturnValue({ [configKey]: config });
            const blobField = config.blobFields[0];
            const basePath = `idb/${manager._getIdbPathMap()[configKey] || configKey}`;
            const expectedBlobPath = `${basePath}/blobs/item-1/${blobField}.bin`;

            const jsonFiles = new Map([
                ['storage/sync.json', new Blob(['{}'], { type: 'application/json' })],
                ['storage/local.json', new Blob(['{}'], { type: 'application/json' })],
                [
                    `${basePath}/index.json`,
                    new Blob(
                        [
                            JSON.stringify([
                                {
                                    id: 'item-1',
                                    [blobField]: { _blobRef: `blobs/item-1/${blobField}.bin` }
                                }
                            ])
                        ],
                        { type: 'application/json' }
                    )
                ]
            ]);

            const blobKeys = new Set([expectedBlobPath]);
            const getSpy = vi.fn((path) => {
                const blob = jsonFiles.get(path);
                return makeFakeIdbRequest(blob ? { path, blob } : undefined);
            });
            const getKeySpy = vi.fn((path) =>
                makeFakeIdbRequest(blobKeys.has(path) ? path : undefined)
            );

            const fakeDb = /** @type {any} */ ({
                transaction: () => ({
                    objectStore: () => ({
                        get: getSpy,
                        getKey: getKeySpy
                    })
                })
            });

            expect(await manager._validateStagingIntegrity(fakeDb)).toBe(true);
            expect(getKeySpy).toHaveBeenCalledWith(expectedBlobPath);
            expect(getSpy).not.toHaveBeenCalledWith(expectedBlobPath);

            blobKeys.delete(expectedBlobPath);
            expect(await manager._validateStagingIntegrity(fakeDb)).toBe(false);
        });

        it('caches WebDAV Basic auth header and fast-paths nested ensureDir() when dir exists', async () => {
            const client = new WebDAVClient({
                baseUrl: 'https://dav.example.com',
                username: 'alice',
                password: 'secret-password',
                remoteDir: 'Aura/Sub/Dir'
            });

            const header1 = client._buildAuthHeader();
            const header2 = client._buildAuthHeader();
            expect(header1).toBe(header2);
            expect(header1.startsWith('Basic ')).toBe(true);

            client.password = 'rotated-password';
            const header3 = client._buildAuthHeader();
            expect(header3).not.toBe(header1);

            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
                /** @type {any} */ ({ status: 207, ok: true })
            );
            const ok = await client.ensureDir();
            expect(ok).toBe(true);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(fetchSpy.mock.calls[0][0]).toBe('https://dav.example.com/Aura/Sub/Dir/');
            expect(fetchSpy.mock.calls[0][1].method).toBe('PROPFIND');
        });

        it('keeps slimmed built-in JPEG assets within tight byte budgets', () => {
            const bgSize = fs.statSync('assets/backgrounds/Background1.jpg').size;
            const settingSize = fs.statSync('assets/icons/setting.jpg').size;
            const photoSize = fs.statSync('assets/icons/photo.jpg').size;

            expect(bgSize).toBeGreaterThan(0);
            expect(bgSize).toBeLessThanOrEqual(1.2 * 1024 * 1024);
            expect(settingSize).toBeGreaterThan(0);
            expect(settingSize).toBeLessThanOrEqual(25 * 1024);
            expect(photoSize).toBeGreaterThan(0);
            expect(photoSize).toBeLessThanOrEqual(25 * 1024);
        });
    });
});
