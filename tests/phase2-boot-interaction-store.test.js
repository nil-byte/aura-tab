import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { getFavoritesRemoteShardKey } from '../scripts/platform/storage-model.js';
import { resetMocks, setStorageData } from './setup.js';

describe('Phase 2 cold boot, 120fps interactions, and Store acceleration', () => {
    beforeEach(() => {
        resetMocks();
        document.head.innerHTML = '';
        document.body.innerHTML = '';
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.resetModules();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    describe('Lazy photos stylesheet loading', () => {
        it('removes blocking photos.css link from newtab.html and injects it once on demand', async () => {
            const html = readFileSync(resolve(process.cwd(), 'newtab.html'), 'utf8');
            const headMatch = html.match(/<head>[\s\S]*?<\/head>/i)?.[0] || '';
            expect(headMatch).toContain('styles/bundle.css');
            expect(headMatch).not.toContain('styles/photos.css');

            document.head.innerHTML = '';
            const { ensurePhotosStylesheet } = await import('../scripts/domains/photos/window.js');
            ensurePhotosStylesheet();
            ensurePhotosStylesheet();

            const links = document.head.querySelectorAll('link[data-aura-photos-css="1"]');
            expect(links).toHaveLength(1);
            expect(links[0].getAttribute('href')).toContain('styles/photos.css');
        });
    });

    describe('Changelog deferred fetch', () => {
        it('skips fetching assets/changelog.json when current version was already seen', async () => {
            chrome.runtime.getManifest = vi.fn(() => ({ version: '4.0.1' }));
            setStorageData({ 'changelog:lastSeenVersion': '4.0.1' }, 'local');
            const fetchSpy = vi.fn();
            vi.stubGlobal('fetch', fetchSpy);

            const { initChangelog } = await import('../scripts/domains/changelog/index.js');
            await initChangelog();

            expect(fetchSpy).not.toHaveBeenCalled();
        });
    });

    describe('Parallel & non-blocking i18n startup', () => {
        it('speculatively fetches cached locale before sync storage resolves and does not block on en.json', async () => {
            globalThis.localStorage?.setItem?.('aura:localeHint:v1', 'zh-CN');

            let resolveSync;
            const getSpy = vi.spyOn(chrome.storage.sync, 'get').mockImplementation(
                () =>
                    new Promise((resolve) => {
                        resolveSync = resolve;
                    })
            );

            const requestedUrls = [];
            vi.stubGlobal(
                'fetch',
                vi.fn((url) => {
                    const str = String(url);
                    requestedUrls.push(str);
                    if (str.includes('en.json')) {
                        // Never resolves to prove non-English boot does not block on en.json
                        return new Promise(() => {});
                    }
                    return Promise.resolve({
                        ok: true,
                        json: async () => ({ pageTitle: 'Aura 标签页' })
                    });
                })
            );

            const { initLanguage, t } = await import('../scripts/platform/i18n.js');
            try {
                const bootPromise = initLanguage();

                await vi.waitFor(() => {
                    expect(requestedUrls.some((u) => u.includes('zh_CN.json'))).toBe(true);
                    expect(typeof resolveSync).toBe('function');
                });

                resolveSync({
                    interfaceLanguage: 'zh-CN',
                    'sync.appSettings.v1': { interfaceLanguage: 'zh-CN' }
                });
                await bootPromise;

                expect(t('pageTitle')).toBe('Aura 标签页');
            } finally {
                getSpy.mockRestore();
            }
        });
    });

    describe('Layout startup sync read coalescing', () => {
        it('fetches searchActive and visibility settings in a single getSyncSettings call', async () => {
            document.body.innerHTML = `
                <div class="layout-container">
                    <div id="searchContainer" inert><input id="searchInput" /></div>
                </div>
                <div id="cornerTopLeft"></div>
                <div id="cornerTopRight"></div>
                <div id="cornerBottomLeft"></div>
                <div id="cornerBottomRight"></div>
                <button id="searchToggleBtn"></button>
                <button id="refreshBgBtn"></button>
                <button id="downloadBgBtn"></button>
                <button id="favoriteBgBtn"></button>
            `;

            const syncGetSpy = vi.spyOn(chrome.storage.sync, 'get');
            const { LayoutManager } = await import('../scripts/domains/layout.js');
            const manager = new LayoutManager();
            await manager.init();

            if (!IS_SAFARI) {
                expect(syncGetSpy).toHaveBeenCalledTimes(1);
            } else {
                // On Safari managed sync docs coalesce appSettings+cloudConfig+quicklinksLayout to 1 batch read
                expect(syncGetSpy).toHaveBeenCalledTimes(1);
            }
            manager.destroy();
        });
    });

    describe('Search lazy engine button rendering', () => {
        it('defers #engineSwitcherButtons DOM creation until openSwitcher() while syncing trigger icon', async () => {
            setStorageData({ preferredSearchEngine: 'bing' }, 'sync');
            document.body.innerHTML = `
                <div class="layout-container">
                    <div class="search-container" id="searchContainer">
                        <button id="searchEngineBtn" type="button"></button>
                        <input id="searchInput" />
                    </div>
                </div>
                <div id="engineSwitcherOverlay" aria-hidden="true">
                    <div id="engineSwitcher">
                        <div id="engineSwitcherButtons"></div>
                    </div>
                </div>
            `;

            const { initSearch } = await import('../scripts/domains/search.js');
            const instance = initSearch();

            expect(document.querySelectorAll('#engineSwitcherButtons .engine-btn')).toHaveLength(0);

            await vi.waitFor(() => {
                expect(instance.currentEngine).toBe('bing');
                expect(document.getElementById('searchEngineBtn')?.dataset.engineIcon).toBe('bing');
            });
            expect(document.querySelectorAll('#engineSwitcherButtons .engine-btn')).toHaveLength(0);

            instance.openSwitcher();
            const buttons = document.querySelectorAll('#engineSwitcherButtons .engine-btn');
            expect(buttons.length).toBeGreaterThan(5);
            expect(
                document
                    .querySelector('#engineSwitcherButtons .engine-btn[data-engine="bing"]')
                    ?.getAttribute('aria-pressed')
            ).toBe('true');

            instance.destroy();
        });
    });

    describe('Dock magnifier zero forced reflow and tooltip bubble cache', () => {
        it('reads container rect before mutating --ql-icon-size and skips redundant writes on settled frames', async () => {
            const { dock } = await import('../scripts/domains/quicklinks/dock.js');
            const item = document.createElement('li');
            item.className = 'quicklink-item';
            const container = document.createElement('div');
            const surface = document.createElement('div');
            const list = document.createElement('ul');
            list.appendChild(item);
            container.append(surface, list);
            document.body.appendChild(container);

            dock.container = container;
            dock.surface = surface;
            dock.list = list;
            dock._timers = {
                requestAnimationFrame: vi.fn(),
                cancelAnimationFrame: vi.fn(),
                clearTimeout: vi.fn(),
                setTimeout: vi.fn(),
                hasTimeout: vi.fn(() => false)
            };
            dock._magnifierSprings = new Map();
            dock._magnifierLastWritten = new WeakMap();
            dock._magnifierParams = {
                baseIconSize: 48,
                baseWidth: 57.6,
                baseRadiusRatio: 0.22,
                maxScale: 1.35
            };
            dock._magnifierWidthInterpolator = () => 57.6 * 1.25;
            dock._hoverX = 120;

            const events = [];
            container.getBoundingClientRect = () => {
                events.push('read:rect');
                return { left: 100, top: 500, width: 400, height: 64, right: 500, bottom: 564, x: 100, y: 500, toJSON: () => ({}) };
            };
            item.getBoundingClientRect = () => ({ left: 110, top: 508, width: 48, height: 48, right: 158, bottom: 556, x: 110, y: 508, toJSON: () => ({}) });

            const origSetProperty = item.style.setProperty.bind(item.style);
            const iconWriteSpy = vi.fn((prop, value) => {
                if (prop === '--ql-icon-size') events.push(`write:${prop}:${value}`);
                origSetProperty(prop, value);
            });
            item.style.setProperty = iconWriteSpy;

            const spring = dock._getOrCreateMagnifierSpring(item, 57.6);
            spring.setTarget(57.6 * 1.25);

            dock._tickMagnifier(100);

            expect(events[0]).toBe('read:rect');
            expect(events.some((e) => e.startsWith('write:--ql-icon-size'))).toBe(true);
            // No read:rect occurs AFTER a write in the same tick
            const lastWriteIdx = events.findLastIndex((e) => e.startsWith('write:'));
            const readAfterWrite = events.slice(lastWriteIdx + 1).some((e) => e.startsWith('read:'));
            expect(readAfterWrite).toBe(false);

            // Once snapped/settled and timestamp unchanged, redundant style writes are skipped
            spring.snap(57.6 * 1.25);
            dock._tickMagnifier(120);
            const callsAtSettle = iconWriteSpy.mock.calls.filter(([p]) => p === '--ql-icon-size').length;
            dock._tickMagnifier(136);
            const callsAfterSettled = iconWriteSpy.mock.calls.filter(([p]) => p === '--ql-icon-size').length;
            expect(callsAfterSettled).toBe(callsAtSettle);

            dock._magnifierSprings.clear();
        });

        it('syncDockTooltipBubble accepts pre-measured dimensions and short-circuits on unchanged key', async () => {
            const { syncDockTooltipBubble } = await import(
                '../scripts/domains/quicklinks/dock-tooltip-shape.js'
            );
            const titleEl = document.createElement('span');
            titleEl.textContent = 'GitHub';

            const ok = syncDockTooltipBubble(titleEl, {
                direction: 'down',
                width: 80,
                height: 24,
                tailWidth: 22,
                tailHeight: 7.5
            });
            expect(ok).toBe(true);
            expect(titleEl.dataset.bubbleReady).toBe('true');

            const shadowEl = titleEl.querySelector('.quicklink-title-shadow');
            const setAttrSpy = vi.spyOn(shadowEl, 'setAttribute');
            const secondOk = syncDockTooltipBubble(titleEl, {
                direction: 'down',
                width: 80,
                height: 24,
                tailWidth: 22,
                tailHeight: 7.5
            });
            expect(secondOk).toBe(true);
            expect(setAttrSpy).not.toHaveBeenCalled();
        });
    });

    describe('Dock Lens fast neutral fill & LRU cache', () => {
        it.runIf(!IS_SAFARI)(
            'fills neutral center via Uint32Array, computes bezel pixels, and caches by rest size',
            async () => {
                vi.stubGlobal('CSS', { supports: vi.fn(() => true) });

            let capturedImageData = null;
            const createImageData = vi.fn((w, h) => {
                capturedImageData = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
                return capturedImageData;
            });
            const origCreateElement = document.createElement.bind(document);
            vi.spyOn(document, 'createElement').mockImplementation((tag, opts) => {
                const el = origCreateElement(tag, opts);
                if (tag === 'canvas') {
                    el.getContext = () => ({
                        createImageData,
                        putImageData: vi.fn()
                    });
                    el.toDataURL = () => 'data:image/png;base64,lens';
                }
                return el;
            });

            const { createDockLens } = await import('../scripts/domains/quicklinks/dock-lens.js');
            const host = document.createElement('div');
            const lens = createDockLens(host);

            expect(lens.active).toBe(true);
            lens.setRestSize(200, 64, 22);
            expect(createImageData).toHaveBeenCalledTimes(1);

            // Center pixel (100, 32) is flat neutral (128, 128, 128, 255)
            const centerIdx = (32 * 200 + 100) * 4;
            expect(Array.from(capturedImageData.data.slice(centerIdx, centerIdx + 4))).toEqual([
                128, 128, 128, 255
            ]);
            // Left rim pixel (2, 32) has non-128 x-displacement
            const leftIdx = (32 * 200 + 2) * 4;
            expect(capturedImageData.data[leftIdx]).toBeGreaterThan(128);
            expect(capturedImageData.data[leftIdx + 3]).toBe(255);

            // Different radius/size misses, identical restSize hits LRU cache without regenerating pixels
            lens.setRestSize(220, 64, 22);
            expect(createImageData).toHaveBeenCalledTimes(2);
            lens.setRestSize(200, 64, 22);
            expect(createImageData).toHaveBeenCalledTimes(2);

            lens.destroy();
            }
        );
    });

    describe('WindowDragController 120fps rAF coalescing', () => {
        it('commits leading edge immediately, coalesces mid-frame bursts, and flushes on pointerup', async () => {
            let nextId = 1;
            const rafCallbacks = new Map();
            vi.stubGlobal(
                'requestAnimationFrame',
                vi.fn((cb) => {
                    const id = nextId++;
                    rafCallbacks.set(id, cb);
                    return id;
                })
            );
            vi.stubGlobal(
                'cancelAnimationFrame',
                vi.fn((id) => {
                    rafCallbacks.delete(id);
                })
            );

            const { WindowDragController } = await import('../scripts/platform/window-interaction.js');
            const win = document.createElement('div');
            const handle = document.createElement('div');
            win.appendChild(handle);
            document.body.appendChild(win);

            const setPropSpy = vi.spyOn(win.style, 'setProperty');
            const drag = new WindowDragController({
                window: win,
                handle,
                clampToViewport: false
            });
            setPropSpy.mockClear();

            const firePointer = (type, clientX, clientY) =>
                handle.dispatchEvent(
                    new PointerEvent(type, {
                        bubbles: true,
                        button: 0,
                        pointerId: 1,
                        pointerType: 'mouse',
                        clientX,
                        clientY
                    })
                );

            firePointer('pointerdown', 100, 100);
            firePointer('pointermove', 110, 105); // leading edge (> 3px)
            expect(win.style.getPropertyValue('--mac-window-drag-x')).toBe('10px');
            expect(rafCallbacks.size).toBe(1);

            const callsAfterLead = setPropSpy.mock.calls.filter(([p]) => p === '--mac-window-drag-x').length;
            firePointer('pointermove', 120, 110);
            firePointer('pointermove', 130, 115);
            firePointer('pointermove', 145, 120);
            expect(setPropSpy.mock.calls.filter(([p]) => p === '--mac-window-drag-x').length).toBe(
                callsAfterLead
            );

            // Flush scheduled rAF
            const [rafCb] = Array.from(rafCallbacks.values());
            rafCallbacks.clear();
            rafCb(16);
            expect(win.style.getPropertyValue('--mac-window-drag-x')).toBe('45px');
            expect(win.style.getPropertyValue('--mac-window-drag-y')).toBe('20px');

            // Mid-frame move + immediate pointerup flushes final coordinates synchronously
            firePointer('pointermove', 160, 130);
            expect(win.style.getPropertyValue('--mac-window-drag-x')).toBe('60px');
            firePointer('pointermove', 175, 140);
            expect(win.style.getPropertyValue('--mac-window-drag-x')).toBe('60px');
            firePointer('pointerup', 175, 140);
            expect(win.style.getPropertyValue('--mac-window-drag-x')).toBe('75px');
            expect(win.style.getPropertyValue('--mac-window-drag-y')).toBe('40px');

            drag.destroy();
        });
    });

    describe('Clock zero-churn tick & Intl.DateTimeFormat cache', () => {
        it('caches formatter per locale and avoids rewriting unchanged date element across second ticks', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-12-06T15:00:00'));

            setStorageData({ clockFormat: '24', dateFormat: 'en', showSeconds: true }, 'sync');
            document.body.innerHTML = `<div id="clock"></div><div id="date"></div>`;

            const origDateTimeFormat = Intl.DateTimeFormat;
            let formatterConstructs = 0;
            const WrappedFormatter = function (locale, opts) {
                formatterConstructs += 1;
                return new origDateTimeFormat(locale, opts);
            };
            vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(/** @type {any} */ (WrappedFormatter));

            const dateEl = document.getElementById('date');
            let dateWrites = 0;
            let currentDateText = '';
            Object.defineProperty(dateEl, 'textContent', {
                get: () => currentDateText,
                set: (v) => {
                    dateWrites += 1;
                    currentDateText = String(v);
                },
                configurable: true
            });

            const { initClock } = await import('../scripts/domains/clock.js');
            const state = await initClock();

            expect(dateWrites).toBe(1);
            expect(formatterConstructs).toBe(1);

            await vi.advanceTimersByTimeAsync(3100);

            expect(dateWrites).toBe(1);
            expect(formatterConstructs).toBe(1);
            expect(document.getElementById('clock')?.textContent).toBe('15:00:03');

            state.destroy();
        });
    });

    describe('Store cold-boot read elimination and fast chunk / dirty-shard commits', () => {
        it.runIf(!IS_SAFARI)(
            'Chrome: packs UTF-8 byte-accurate chunks, skips extra init reads, and hydrates commits without reading sync again',
            async () => {
                const { store } = await import('../scripts/domains/quicklinks/store.js');

                // Verify multibyte CJK chunk packing respects UTF-8 byte limit
                const itemsMap = new Map();
                for (let i = 0; i < 40; i++) {
                    itemsMap.set(`qlink_cjk_${i}`, {
                        _id: `qlink_cjk_${i}`,
                        title: '中文标题'.repeat(60),
                        url: `https://example.com/${i}`
                    });
                }
                const packed = store._packItemMapToChunks(itemsMap, 'utf8test');
                expect(packed.chunkKeys.length).toBeGreaterThan(1);
                for (const key of packed.chunkKeys) {
                    const bytes = new TextEncoder().encode(JSON.stringify(packed.chunksByKey[key])).byteLength;
                    expect(bytes).toBeLessThanOrEqual(store.CONFIG.CHUNK_MAX_BYTES);
                }

                // Cold init with seeded chunk set should not issue extra quicklinksTags / chunk-index reads
                const setId = 'seed_fast_chrome';
                const indexKey = `quicklinksChunkSet_${setId}_index`;
                const chunkKey = `quicklinksChunkSet_${setId}_0`;
                setStorageData(
                    {
                        storageVersion: 6,
                        quicklinksItems: ['__SYSTEM_PHOTOS__', '__SYSTEM_SETTINGS__', 'qlink_seed'],
                        quicklinksDockPins: ['qlink_seed'],
                        quicklinksTags: ['dev'],
                        quicklinksRevision: 'rev-1',
                        quicklinksActiveSet: setId,
                        [indexKey]: [chunkKey],
                        [chunkKey]: {
                            qlink_seed: {
                                _id: 'qlink_seed',
                                title: 'Seed',
                                url: 'https://seed.example.com',
                                icon: ''
                            }
                        }
                    },
                    'sync'
                );

                const getSpy = vi.spyOn(chrome.storage.sync, 'get');
                await store.init();
                expect(getSpy).toHaveBeenCalledTimes(2); // loadSettings + loadData(null), no extra chunk/tag calls
                expect(store.getTags()).toEqual(['dev']);
                expect(store.getItem('qlink_seed')?.title).toBe('Seed');

                // Commit addItem & verify zero post-commit reads in _applyCommittedStateToMemory
                const loadDataItemsSpy = vi.spyOn(store, '_loadItemsData');
                const added = await store.addItem({
                    title: 'Added Fast',
                    url: 'https://added.example.com'
                });
                expect(loadDataItemsSpy).not.toHaveBeenCalled();
                expect(store.getItem(added._id)?.title).toBe('Added Fast');

                // Pure reorder should also skip _loadItemsData
                const beforeOrder = store.getPage(0).map((item) => item._id);
                await store.reorderFromDom([[...beforeOrder].reverse()]);
                expect(loadDataItemsSpy).not.toHaveBeenCalled();

                store.destroy();
            }
        );

        it.runIf(IS_SAFARI)(
            'Safari: skips extra init chunk reads and writes only quicklinksLayout + single dirty shard on addItem',
            async () => {
                setStorageData(
                    {
                        storageVersion: 6,
                        quicklinksItems: ['__SYSTEM_PHOTOS__', '__SYSTEM_SETTINGS__', 'qlink_safari_1'],
                        quicklinksDockPins: ['qlink_safari_1'],
                        quicklinksTags: ['work'],
                        qlink_safari_1: {
                            _id: 'qlink_safari_1',
                            title: 'Safari One',
                            url: 'https://safari1.example.com',
                            icon: ''
                        }
                    },
                    'sync'
                );
                // Keep unused remote favorite helper referenced only so shard helper check stays self-contained
                expect(getFavoritesRemoteShardKey(0)).toBe('sync.favorites.remote.v1.0');

                const { store } = await import('../scripts/domains/quicklinks/store.js');
                await store.init();
                expect(store.getItem('qlink_safari_1')?.title).toBe('Safari One');

                const loadDataItemsSpy = vi.spyOn(store, '_loadItemsData');
                const setSpy = vi.spyOn(chrome.storage.sync, 'set');
                setSpy.mockClear();

                const added = await store.addItem({
                    title: 'Safari Fast',
                    url: 'https://safarifast.example.com'
                });

                expect(loadDataItemsSpy).not.toHaveBeenCalled();
                expect(store.getItem(added._id)?.title).toBe('Safari Fast');

                const writePayload = setSpy.mock.calls.at(-1)?.[0] || {};
                const writtenKeys = Object.keys(writePayload);
                expect(writtenKeys).toContain('sync.quicklinks.layout.v1');
                expect(writtenKeys).not.toContain('sync.appSettings.v1');
                expect(writtenKeys).not.toContain('sync.cloudConfig.v1');
                const dirtyShardKeys = writtenKeys.filter((k) =>
                    k.startsWith('sync.quicklinks.entities.v1.')
                );
                expect(dirtyShardKeys).toHaveLength(1);
                expect(writePayload[dirtyShardKeys[0]][added._id]?.title).toBe('Safari Fast');

                store.destroy();
            }
        );
    });
});
