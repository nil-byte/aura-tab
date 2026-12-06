import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';

describe('Phase 1 performance optimizations and bug fixes', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.doUnmock('../scripts/domains/backgrounds/smart-crop.js');
        vi.doUnmock('../scripts/domains/backgrounds/assets-store.js');
        vi.doUnmock('../scripts/shared/storage.js');
        vi.doUnmock('../scripts/domains/backgrounds/source-local.js');
        vi.doUnmock('../scripts/domains/backgrounds/library-store.js');
        vi.resetModules();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    describe('net.js timeout and blob abort guards', () => {
        it('runWithTimeout invokes onTimeout when promise exceeds timeoutMs', async () => {
            vi.useFakeTimers();
            const { runWithTimeout } = await import('../scripts/shared/net.js');
            const onTimeout = vi.fn();
            const never = new Promise(() => {});

            const pending = runWithTimeout(never, 120, { onTimeout });
            await vi.advanceTimersByTimeAsync(120);
            const result = await pending;

            expect(onTimeout).toHaveBeenCalledTimes(1);
            expect(result).toEqual({ timedOut: true, result: null });
        });

        it('fetchBlobWithTimeout aborts stalled response.blob() reads past timeoutMs', async () => {
            vi.useFakeTimers();
            const { fetchBlobWithTimeout } = await import('../scripts/shared/net.js');

            vi.stubGlobal(
                'fetch',
                vi.fn((_url, init = {}) => {
                    const signal = init.signal;
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        blob: () =>
                            new Promise((_resolve, reject) => {
                                signal?.addEventListener(
                                    'abort',
                                    () => reject(new DOMException('Aborted', 'AbortError')),
                                    { once: true }
                                );
                            })
                    });
                })
            );

            const blobPromise = fetchBlobWithTimeout('https://example.com/slow.jpg', {}, 150);
            const assertion = expect(blobPromise).rejects.toMatchObject({ name: 'AbortError' });
            await vi.advanceTimersByTimeAsync(150);
            await assertion;
        });
    });

    describe('source-remote.js batch metadata and viewport WebP sizing', () => {
        it('unsplashProvider.fetchBatch uses single request, WebP display caps, and preserves downloadUrl', async () => {
            const { unsplashProvider } = await import('../scripts/domains/backgrounds/source-remote.js');
            const fetchMock = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => [
                    {
                        id: 'u-1',
                        urls: {
                            raw: 'https://images.unsplash.com/photo-1?ixid=raw1',
                            small: 'https://images.unsplash.com/photo-1?w=400'
                        },
                        user: { name: 'Alice' },
                        links: {
                            html: 'https://unsplash.com/photos/1',
                            download_location: 'https://api.unsplash.com/photos/1/download'
                        },
                        color: '#112233',
                        width: 4000,
                        height: 3000
                    },
                    {
                        id: 'u-2',
                        urls: {
                            raw: 'https://images.unsplash.com/photo-2?ixid=raw2',
                            small: 'https://images.unsplash.com/photo-2?w=400'
                        },
                        user: { name: 'Bob' },
                        links: {
                            html: 'https://unsplash.com/photos/2',
                            download_location: 'https://api.unsplash.com/photos/2/download'
                        },
                        color: '#445566',
                        width: 3000,
                        height: 2000
                    }
                ]
            });
            vi.stubGlobal('fetch', fetchMock);

            const items = await unsplashProvider.fetchBatch('valid-unsplash-api-key-1234', 2, '', {
                targetWidth: 1920
            });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(items).toHaveLength(2);
            const first = items.find((item) => item.id === 'u-1');
            expect(first).toBeTruthy();
            const fullUrl = new URL(first.urls.full);
            expect(fullUrl.searchParams.get('fm')).toBe('webp');
            expect(fullUrl.searchParams.get('q')).toBe('82');
            expect(fullUrl.searchParams.get('fit')).toBe('max');
            expect(fullUrl.searchParams.get('w')).toBe('1920');
            expect(first.downloadUrl).toBe('https://images.unsplash.com/photo-1?ixid=raw1');
        });

        it('pexelsProvider.fetchBatch uses single request, WebP display caps, and preserves downloadUrl', async () => {
            const { pexelsProvider } = await import('../scripts/domains/backgrounds/source-remote.js');
            const fetchMock = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    photos: [
                        {
                            id: 101,
                            src: {
                                original: 'https://images.pexels.com/photos/101/original.jpeg',
                                medium: 'https://images.pexels.com/photos/101/medium.jpeg'
                            },
                            photographer: 'Pat',
                            url: 'https://pexels.com/photo/101',
                            avg_color: '#223344',
                            width: 4000,
                            height: 2500
                        },
                        {
                            id: 102,
                            src: {
                                original: 'https://images.pexels.com/photos/102/original.jpeg',
                                medium: 'https://images.pexels.com/photos/102/medium.jpeg'
                            },
                            photographer: 'Sam',
                            url: 'https://pexels.com/photo/102',
                            avg_color: '#334455',
                            width: 4000,
                            height: 2500
                        }
                    ]
                })
            });
            vi.stubGlobal('fetch', fetchMock);

            const items = await pexelsProvider.fetchBatch('valid-pexels-api-key-1234', 2, '', {
                targetWidth: 2560
            });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(items).toHaveLength(2);
            const first = items.find((item) => item.id === '101');
            expect(first).toBeTruthy();
            const fullUrl = new URL(first.urls.full);
            expect(fullUrl.searchParams.get('fm')).toBe('webp');
            expect(fullUrl.searchParams.get('q')).toBe('82');
            expect(fullUrl.searchParams.get('fit')).toBe('max');
            expect(fullUrl.searchParams.get('w')).toBe('2560');
            expect(first.downloadUrl).toBe('https://images.pexels.com/photos/101/original.jpeg');
        });

        it('bingProvider.fetchRandom caps display URL to 1080p or UHD while keeping UHD downloadUrl', async () => {
            const { bingProvider } = await import('../scripts/domains/backgrounds/source-remote.js');
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValue({
                    ok: true,
                    status: 200,
                    json: async () => ({
                        images: [
                            {
                                startdate: '20260227',
                                urlbase: '/th?id=OHR.Phase1Bing',
                                copyright: 'Bing Test'
                            }
                        ]
                    })
                })
            );

            const fhd = await bingProvider.fetchRandom('', '', { targetWidth: 1920 });
            expect(fhd.urls.full).toContain('_1920x1080.jpg');
            expect(fhd.downloadUrl).toContain('_UHD.jpg');

            const uhd = await bingProvider.fetchRandom('', '', { targetWidth: 3840 });
            expect(uhd.urls.full).toContain('_UHD.jpg');
            expect(uhd.downloadUrl).toContain('_UHD.jpg');
        });
    });

    describe('smart-crop.js 0-decode fast path and non-cached aborts', () => {
        it('controller uses 0-decode computeCoverPosition when focalPoint, width, and height exist', async () => {
            vi.resetModules();
            const analyzeMock = vi.fn(async () => {
                throw new Error('analyzeCropForBackground should not run on 0-decode fast path');
            });

            const actualSmartCrop = await vi.importActual('../scripts/domains/backgrounds/smart-crop.js');
            vi.doMock('../scripts/domains/backgrounds/smart-crop.js', () => ({
                ...actualSmartCrop,
                analyzeCropForBackground: analyzeMock
            }));

            const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
            backgroundSystem.settings = {
                ...backgroundSystem.settings,
                type: 'unsplash',
                smartCropEnabled: true
            };

            Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
            Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });

            const prepared = await backgroundSystem._prepareBackgroundForDisplay({
                format: 'image',
                id: 'fast-crop-1',
                urls: { full: 'https://example.com/full.jpg', small: 'https://example.com/small.jpg' },
                focalPoint: { x: 0.25, y: 0.75 },
                width: 2000,
                height: 1000
            });

            expect(analyzeMock).not.toHaveBeenCalled();
            expect(prepared.position).toEqual(
                actualSmartCrop.computeCoverPosition({ x: 0.25, y: 0.75 }, 2000, 1000, 1920 / 1080)
            );
            expect(prepared.cropMeta?.viewportAspect).toBe((1920 / 1080).toFixed(3));
            vi.doUnmock('../scripts/domains/backgrounds/smart-crop.js');
        });

        it('analyzeCropForBackground returns null on abort without caching the failure', async () => {
            vi.resetModules();
            const { analyzeCropForBackground, clearCropAnalysisCache } = await import(
                '../scripts/domains/backgrounds/smart-crop.js'
            );
            clearCropAnalysisCache();

            let loadAttempts = 0;
            let clearedSrcOnAbort = false;
            const controller = new AbortController();
            class MockImage {
                constructor() {
                    loadAttempts += 1;
                    this.onload = null;
                    this.onerror = null;
                    this.naturalWidth = 120;
                    this.naturalHeight = 80;
                }
                set src(val) {
                    this._src = val;
                    if (val === '' && loadAttempts === 1) {
                        clearedSrcOnAbort = true;
                        return;
                    }
                    if (val && loadAttempts === 1) {
                        queueMicrotask(() => controller.abort());
                    } else if (val && loadAttempts === 2) {
                        queueMicrotask(() => this.onload?.());
                    }
                }
                get src() {
                    return this._src || '';
                }
            }
            vi.stubGlobal('Image', MockImage);

            const ctxStub = {
                drawImage: vi.fn(),
                getImageData: vi.fn(() => ({
                    data: new Uint8ClampedArray(64 * 48 * 4).fill(180)
                }))
            };
            const getContextSpy = vi
                .spyOn(HTMLCanvasElement.prototype, 'getContext')
                .mockReturnValue(/** @type {any} */ (ctxStub));

            try {
                const firstResult = await analyzeCropForBackground(
                    'https://example.com/abort-test.jpg',
                    16 / 9,
                    { signal: controller.signal }
                );
                expect(clearedSrcOnAbort).toBe(true);
                expect(firstResult).toMatchObject({
                    focalPoint: { x: 0.5, y: 0.5 },
                    position: { x: '50.00%', y: '50.00%', size: 'cover' }
                });

                const secondResult = await analyzeCropForBackground(
                    'https://example.com/abort-test.jpg',
                    16 / 9
                );
                expect(loadAttempts).toBe(2);
                expect(secondResult).toBeTruthy();
                expect(secondResult?.position?.size).toBe('cover');
            } finally {
                getContextSpy.mockRestore();
            }
        });
    });

    describe('prewarm-pool.js FIFO pop and refill', () => {
        it('refillPrewarmPool populates entries and popPrewarmedBackground returns them FIFO', async () => {
            vi.resetModules();
            const fetchMock = vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => [
                    {
                        id: 'pw-1',
                        urls: { raw: 'https://images.unsplash.com/pw1', small: 'https://images.unsplash.com/pw1?w=400' },
                        user: { name: 'U1' },
                        links: { html: 'https://unsplash.com/pw1' }
                    },
                    {
                        id: 'pw-2',
                        urls: { raw: 'https://images.unsplash.com/pw2', small: 'https://images.unsplash.com/pw2?w=400' },
                        user: { name: 'U2' },
                        links: { html: 'https://unsplash.com/pw2' }
                    }
                ]
            });
            vi.stubGlobal('fetch', fetchMock);
            vi.stubGlobal('caches', undefined);

            const {
                saveDisplayTargetWidth,
                refillPrewarmPool,
                popPrewarmedBackground,
                clearPrewarmPool
            } = await import('../scripts/domains/backgrounds/prewarm-pool.js');

            await clearPrewarmPool();
            await saveDisplayTargetWidth(2560);

            const added = await refillPrewarmPool({
                source: 'unsplash',
                apiKey: 'valid-pool-api-key-1234',
                poolSize: 2,
                targetWidth: 2560
            });
            expect(added).toBe(2);

            const first = await popPrewarmedBackground('unsplash');
            const second = await popPrewarmedBackground('unsplash');
            const third = await popPrewarmedBackground('unsplash');

            expect(first?.id).toBe('pw-1');
            expect(new URL(first?.urls?.full || '').searchParams.get('w')).toBe('2560');
            expect(second?.id).toBe('pw-2');
            expect(third).toBeNull();
        });
    });

    describe('library-store.js queue lock release and Cache API reuse', () => {
        it('releases queue Web Lock before downloadFullImage runs and reuses Cache API blob', async () => {
            vi.resetModules();
            let activeLockCount = 0;
            let lockObservedDuringDownload = null;

            Object.defineProperty(globalThis, 'navigator', {
                value: {
                    ...globalThis.navigator,
                    locks: {
                        request: vi.fn(async (_name, optionsOrCb, cbMaybe) => {
                            const cb = typeof optionsOrCb === 'function' ? optionsOrCb : cbMaybe;
                            activeLockCount += 1;
                            try {
                                return await cb();
                            } finally {
                                activeLockCount -= 1;
                            }
                        })
                    }
                },
                configurable: true,
                writable: true
            });

            const sampleBlob = new Blob(['img-bytes'], { type: 'image/jpeg' });
            const downloadFullImage = vi.fn(async () => {
                lockObservedDuringDownload = activeLockCount;
                return sampleBlob;
            });

            vi.doMock('../scripts/domains/backgrounds/assets-store.js', () => ({
                assetsStore: {
                    init: vi.fn(async () => true),
                    isDegraded: vi.fn(() => false),
                    hasThumbnail: vi.fn(async () => false),
                    hasFullImage: vi.fn(async () => false),
                    downloadFullImage,
                    compressBlobToThumbnail: vi.fn(async () => sampleBlob),
                    saveThumbnail: vi.fn(async () => true),
                    saveFullImage: vi.fn(async () => true)
                }
            }));

            setStorageData(
                {
                    libraryItems: {
                        'remote-1': {
                            id: 'remote-1',
                            kind: 'remote',
                            provider: 'unsplash',
                            favoritedAt: '2026-01-01T00:00:00Z',
                            downloadState: 'queued',
                            remote: {
                                downloadUrl: 'https://example.com/full-1.jpg',
                                rawUrl: 'https://example.com/raw-1.jpg'
                            }
                        }
                    },
                    libraryDownloadQueueV1: {
                        'remote-1': { attempts: 0, nextAt: 0 }
                    }
                },
                'local'
            );

            vi.stubGlobal('caches', undefined);
            const { libraryStore } = await import('../scripts/domains/backgrounds/library-store.js');
            await libraryStore.processQueue();

            expect(downloadFullImage).toHaveBeenCalledTimes(1);
            expect(lockObservedDuringDownload).toBe(0);
            expect(libraryStore.get('remote-1')?.downloadState).toBe('ready');

            // Second scenario: Cache API hit skips downloadFullImage
            downloadFullImage.mockClear();
            setStorageData(
                {
                    libraryItems: {
                        'remote-cached': {
                            id: 'remote-cached',
                            kind: 'remote',
                            provider: 'unsplash',
                            favoritedAt: '2026-01-01T00:00:00Z',
                            downloadState: 'queued',
                            remote: {
                                downloadUrl: 'https://example.com/cached-full.jpg',
                                rawUrl: 'https://example.com/cached-raw.jpg'
                            }
                        }
                    },
                    libraryDownloadQueueV1: {
                        'remote-cached': { attempts: 0, nextAt: 0 }
                    }
                },
                'local'
            );
            vi.stubGlobal('caches', {
                open: vi.fn(async () => ({
                    match: vi.fn(async () => ({
                        ok: true,
                        blob: async () => sampleBlob
                    }))
                }))
            });

            vi.resetModules();
            vi.doMock('../scripts/domains/backgrounds/assets-store.js', () => ({
                assetsStore: {
                    init: vi.fn(async () => true),
                    isDegraded: vi.fn(() => false),
                    hasThumbnail: vi.fn(async () => false),
                    hasFullImage: vi.fn(async () => false),
                    downloadFullImage,
                    compressBlobToThumbnail: vi.fn(async () => sampleBlob),
                    saveThumbnail: vi.fn(async () => true),
                    saveFullImage: vi.fn(async () => true)
                }
            }));
            const { libraryStore: libraryStoreCached } = await import(
                '../scripts/domains/backgrounds/library-store.js'
            );
            await libraryStoreCached.processQueue();

            expect(downloadFullImage).not.toHaveBeenCalled();
            expect(libraryStoreCached.get('remote-cached')?.downloadState).toBe('ready');
        });
    });

    describe('icon-cache.js lazy init and folder item retention', () => {
        it('init() avoids store.getAll() and pruneUnreferencedQuicklinkIcons preserves folder children via getAllItemsFlat()', async () => {
            vi.resetModules();
            const rootItem = { _id: 'q1', url: 'https://q1.example.com' };
            const nestedItem = { _id: 'nested', parentId: 'folder-1', url: 'https://nested.example.com' };
            const keysHolder = { keys: [] };
            const deletedKeys = [];

            vi.doMock('../scripts/shared/storage.js', () => ({
                openIdb: vi.fn(async () => ({ close: vi.fn() })),
                idbRequest: vi.fn(async (_db, _storeName, _mode, op) =>
                    op({
                        getAllKeys: () => keysHolder.keys,
                        get: () => null
                    })
                ),
                idbBatch: vi.fn(async (_db, _storeName, op) => {
                    op({
                        delete: (key) => deletedKeys.push(key)
                    });
                }),
                idbCursorAll: vi.fn(async () => []),
                idbCursorEach: vi.fn(async () => {})
            }));

            const { IconCacheManager } = await import('../scripts/platform/icon-cache.js');
            const manager = new IconCacheManager();

            keysHolder.keys = [
                manager._buildCacheKeyFromItem(rootItem),
                manager._buildCacheKeyFromItem(nestedItem),
                'icon-orphan-key'
            ];

            const fakeStore = {
                getAll: vi.fn(() => {
                    throw new Error('store.getAll must not be called');
                }),
                getAllItems: vi.fn(() => [rootItem]),
                getAllItemsFlat: vi.fn(() => [rootItem, nestedItem])
            };

            await manager.init();
            expect(manager.isDegraded()).toBe(false);
            expect(fakeStore.getAll).not.toHaveBeenCalled();

            const removedCount = await manager.pruneUnreferencedQuicklinkIcons(fakeStore);
            expect(fakeStore.getAllItemsFlat).toHaveBeenCalledTimes(1);
            expect(removedCount).toBe(1);
            expect(deletedKeys).toEqual(['icon-orphan-key']);
            manager.destroy();
        });
    });

    describe('quicklinks/store.js O(1) lookup and dock.js delta compute', () => {
        it('store.getItem checks _itemsCache first and dock._computeChanges classifies new items as adds only', async () => {
            const { store } = await import('../scripts/domains/quicklinks/store.js');
            const { dock } = await import('../scripts/domains/quicklinks/dock.js');

            const fastItem = { _id: 'qlink_fast', title: 'Fast', url: 'https://fast.example.com' };
            store._itemsCache = new Map([[fastItem._id, fastItem]]);
            const getAllSpy = vi.spyOn(store, 'getAllItems').mockImplementation(() => {
                throw new Error('should not iterate all items on cache hit');
            });

            expect(store.getItem('qlink_fast')).toBe(fastItem);
            expect(getAllSpy).not.toHaveBeenCalled();

            dock._renderedState = new Map([['qlink_1', 'h1']]);
            const diff = dock._computeChanges(
                new Map([
                    ['qlink_1', 'h1'],
                    ['qlink_2', 'h2']
                ])
            );
            expect(diff).toEqual({
                type: 'incremental',
                adds: ['qlink_2'],
                updates: [],
                removes: [],
                reorder: true
            });
        });
    });

    describe('favicon-offscreen.js SVG & precomposed icon parsing', () => {
        it('gives unsized .svg and sizes="any" sizeHint 512 and classifies apple-touch-icon-precomposed', async () => {
            const { parsePage } = await import('../scripts/platform/favicon-offscreen.js');
            const result = parsePage(
                `
                <link rel="icon" href="/brand.svg">
                <link rel="icon" href="/flex.png" sizes="any">
                <link rel="apple-touch-icon-precomposed" href="/pre.png" sizes="152x152">
                `,
                'https://example.com/'
            );

            expect(result.candidates).toEqual([
                expect.objectContaining({ url: 'https://example.com/brand.svg', sourceKind: 'html-icon', sizeHint: 512 }),
                expect.objectContaining({ url: 'https://example.com/flex.png', sourceKind: 'html-icon', sizeHint: 512 }),
                expect.objectContaining({ url: 'https://example.com/pre.png', sourceKind: 'apple-touch', sizeHint: 152 })
            ]);
        });
    });

    describe('photos/data-source.js single local file scan in _getAllItems', () => {
        it('calls localFilesManager.getAllFiles only once even with local favorites', async () => {
            vi.resetModules();
            const getAllFilesMock = vi.fn(async () => [
                {
                    id: 'local-1',
                    urls: { full: 'blob:local-full-1', small: 'blob:local-small-1' }
                }
            ]);

            vi.doMock('../scripts/domains/backgrounds/source-local.js', () => ({
                localFilesManager: {
                    init: vi.fn(async () => {}),
                    getAllFiles: getAllFilesMock
                }
            }));
            vi.doMock('../scripts/domains/backgrounds/library-store.js', () => ({
                libraryStore: {
                    init: vi.fn(async () => {}),
                    getAll: vi.fn(() => [
                        { id: 'local-1', kind: 'local', localFileId: 'local-1', favoritedAt: '2026-01-01T00:00:00Z' }
                    ])
                }
            }));

            const { PHOTOS_DATA_METHODS } = await import('../scripts/domains/photos/data-source.js');
            const ctx = {
                ...PHOTOS_DATA_METHODS,
                _isAppendableRemoteUrl: () => true,
                _buildUrlWithParams: (url) => url
            };

            const items = await ctx._getAllItems({ localScope: 'photos-grid-test' });
            expect(getAllFilesMock).toHaveBeenCalledTimes(1);
            expect(items).toHaveLength(1);
            expect(items[0]).toMatchObject({
                id: 'local-1',
                source: 'favorite',
                thumbnail: 'blob:local-small-1'
            });
        });
    });
});
