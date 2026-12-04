import { describe, expect, it, vi } from 'vitest';
import { backgroundApplyMethods, runBackgroundTransition } from '../scripts/domains/backgrounds/image-pipeline.js';

describe('background transition pipeline', () => {
    it('includes the painted background in the applied event', () => {
        const background = { id: 'new-bg', username: 'New author' };
        const eventSpy = vi.fn();
        window.addEventListener('background:applied', eventSpy, { once: true });

        backgroundApplyMethods._emitBackgroundApplied.call({
            wrapper: { dataset: { type: 'unsplash' } }
        }, {
            type: 'unsplash',
            background,
            element: null,
            color: '#123456'
        });

        expect(eventSpy).toHaveBeenCalledOnce();
        expect(eventSpy.mock.calls[0][0].detail.background).toBe(background);
    });

    it('queues a refresh request through loadBackground while another load is locked', async () => {
        const system = {
            _loadMutex: { isLocked: true },
            loadBackground: vi.fn(async () => {})
        };

        await backgroundApplyMethods.refresh.call(system);

        expect(system.loadBackground).toHaveBeenCalledWith(true);
    });

    it('should run prepare, apply, persist and preload in a unified flow', async () => {
        const prepared = {
            format: 'image',
            id: 'u-1',
            urls: { full: 'https://example.com/full.jpg', small: 'https://example.com/small.jpg' },
            position: { x: '10.00%', y: '80.00%', size: 'cover' }
        };

        const system = {
            settings: { type: 'unsplash', smartCropEnabled: true },
            _prepareBackgroundForDisplay: vi.fn(async () => prepared),
            _applyBackgroundInternal: vi.fn(async () => {}),
            _saveBackgroundState: vi.fn(async () => {}),
            preloadNextBackground: vi.fn()
        };

        const result = await runBackgroundTransition(system, {
            background: prepared,
            type: 'unsplash',
            basePrepareTimeoutMs: 140,
            updateTimestamp: true,
            save: true,
            preload: true
        });

        expect(result).toBe(prepared);
        expect(system._prepareBackgroundForDisplay).toHaveBeenCalledWith(prepared, { timeoutMs: 360 });
        expect(system._applyBackgroundInternal).toHaveBeenCalledWith(prepared, { renderMode: 'single-stage' });
        expect(system._saveBackgroundState).toHaveBeenCalledWith(prepared);
        expect(system.preloadNextBackground).toHaveBeenCalledTimes(1);
        expect(system.currentBackground).toBe(prepared);
        expect(typeof system.lastChange).toBe('string');
        expect(system.lastChange.length).toBeGreaterThan(0);
    });

    it('should support no-save no-preload transition without timestamp update', async () => {
        const prepared = {
            format: 'image',
            id: 'f-1',
            urls: { full: 'chrome-extension://example/default.jpg', small: 'chrome-extension://example/default.jpg' }
        };

        const system = {
            settings: { type: 'files', smartCropEnabled: true },
            currentBackground: null,
            lastChange: '2024-01-01T00:00:00.000Z',
            _prepareBackgroundForDisplay: vi.fn(async () => prepared),
            _applyBackgroundInternal: vi.fn(async () => {}),
            _saveBackgroundState: vi.fn(async () => {}),
            preloadNextBackground: vi.fn()
        };

        await runBackgroundTransition(system, {
            background: prepared,
            type: 'files',
            basePrepareTimeoutMs: 140,
            updateTimestamp: false,
            save: false,
            preload: false
        });

        expect(system._prepareBackgroundForDisplay).toHaveBeenCalledWith(prepared, { timeoutMs: 140 });
        expect(system._applyBackgroundInternal).toHaveBeenCalledWith(prepared, { renderMode: 'progressive' });
        expect(system._saveBackgroundState).not.toHaveBeenCalled();
        expect(system.preloadNextBackground).not.toHaveBeenCalled();
        expect(system.lastChange).toBe('2024-01-01T00:00:00.000Z');
    });

    it('should pass startup phase to apply options for first paint transitions', async () => {
        const prepared = {
            format: 'image',
            id: 's-1',
            urls: { full: 'https://example.com/startup-full.jpg', small: 'https://example.com/startup-small.jpg' }
        };

        const system = {
            settings: { type: 'unsplash', smartCropEnabled: true },
            _prepareBackgroundForDisplay: vi.fn(async () => prepared),
            _applyBackgroundInternal: vi.fn(async () => {}),
            _saveBackgroundState: vi.fn(async () => {}),
            preloadNextBackground: vi.fn()
        };

        await runBackgroundTransition(system, {
            background: prepared,
            type: 'unsplash',
            phase: 'startup',
            updateTimestamp: false,
            save: false,
            preload: false
        });

        expect(system._applyBackgroundInternal).toHaveBeenCalledWith(prepared, {
            renderMode: 'single-stage',
            phase: 'startup'
        });
    });

    it('should skip preload for online source when frequency is tabs', async () => {
        const prepared = {
            format: 'image',
            id: 'u-tabs-1',
            urls: { full: 'https://example.com/full-tabs.jpg', small: 'https://example.com/small-tabs.jpg' }
        };

        const system = {
            settings: { type: 'unsplash', frequency: 'tabs', smartCropEnabled: true },
            _prepareBackgroundForDisplay: vi.fn(async () => prepared),
            _applyBackgroundInternal: vi.fn(async () => {}),
            _saveBackgroundState: vi.fn(async () => {}),
            preloadNextBackground: vi.fn()
        };

        await runBackgroundTransition(system, {
            background: prepared,
            type: 'unsplash',
            updateTimestamp: true,
            save: true,
            preload: true
        });

        expect(system.preloadNextBackground).not.toHaveBeenCalled();
    });

    it('keeps outgoing layer opaque during crossfade and cleans up on incoming opacity transitionend', async () => {
        const wrapper = document.createElement('div');
        wrapper.id = 'background-wrapper';
        const media = document.createElement('div');
        media.id = 'background-media';
        wrapper.appendChild(media);
        document.body.appendChild(wrapper);

        const oldItem = document.createElement('div');
        oldItem.className = 'background-image ready';
        oldItem.dataset.blobUrl = 'blob:old-1';
        oldItem.dataset.blobScope = 'scope-old-1';
        media.appendChild(oldItem);

        const incomingItem = document.createElement('div');
        incomingItem.className = 'background-image';

        const { blobUrlManager } = await import('../scripts/domains/backgrounds/image-pipeline.js');
        const releaseSpy = vi.spyOn(blobUrlManager, 'release').mockImplementation(() => {});
        const releaseScopeSpy = vi.spyOn(blobUrlManager, 'releaseScope').mockImplementation(() => {});

        const ctx = {
            wrapper,
            mediaContainer: media,
            settings: { type: 'files', fadein: 400, blur: 0, brightness: 100, overlay: 0 },
            _emitBackgroundApplied: vi.fn(),
            _cleanupOldBackgrounds: backgroundApplyMethods._cleanupOldBackgrounds
        };

        try {
            backgroundApplyMethods._commitBackgroundLayer.call(
                ctx,
                incomingItem,
                { id: 'bg-new' },
                'normal',
                null
            );

            expect(media.lastElementChild).toBe(incomingItem);
            expect(incomingItem.classList.contains('is-entering')).toBe(false);
            expect(oldItem.classList.contains('hiding')).toBe(false);
            expect(media.contains(oldItem)).toBe(true);

            const transitionEvent = new Event('transitionend', { bubbles: true });
            Object.defineProperty(transitionEvent, 'propertyName', { value: 'opacity' });
            incomingItem.dispatchEvent(transitionEvent);

            expect(media.contains(oldItem)).toBe(false);
            expect(releaseSpy).toHaveBeenCalledWith('blob:old-1', true);
            expect(releaseScopeSpy).toHaveBeenCalledWith('scope-old-1');
        } finally {
            releaseSpy.mockRestore();
            releaseScopeSpy.mockRestore();
            wrapper.remove();
        }
    });

    it('preserves newer incoming layers when a preceding crossfade finishes during rapid switches', async () => {
        const wrapper = document.createElement('div');
        wrapper.id = 'background-wrapper';
        const media = document.createElement('div');
        media.id = 'background-media';
        wrapper.appendChild(media);
        document.body.appendChild(wrapper);

        const layerA = document.createElement('div');
        layerA.className = 'background-image ready';
        layerA.dataset.blobUrl = 'blob:layer-a';
        layerA.dataset.blobScope = 'scope-a';
        media.appendChild(layerA);

        const layerB = document.createElement('div');
        layerB.className = 'background-image';
        layerB.dataset.blobUrl = 'blob:layer-b';
        layerB.dataset.blobScope = 'scope-b';

        const layerC = document.createElement('div');
        layerC.className = 'background-image';

        const { blobUrlManager } = await import('../scripts/domains/backgrounds/image-pipeline.js');
        const releaseSpy = vi.spyOn(blobUrlManager, 'release').mockImplementation(() => {});
        const releaseScopeSpy = vi.spyOn(blobUrlManager, 'releaseScope').mockImplementation(() => {});

        const ctx = {
            wrapper,
            mediaContainer: media,
            settings: { type: 'files', fadein: 400, blur: 0, brightness: 100, overlay: 0 },
            _emitBackgroundApplied: vi.fn(),
            _cleanupOldBackgrounds: backgroundApplyMethods._cleanupOldBackgrounds
        };

        try {
            backgroundApplyMethods._commitBackgroundLayer.call(ctx, layerB, { id: 'bg-b' }, 'normal', null);
            backgroundApplyMethods._commitBackgroundLayer.call(ctx, layerC, { id: 'bg-c' }, 'normal', null);

            expect(Array.from(media.children)).toEqual([layerA, layerB, layerC]);

            const evB = new Event('transitionend', { bubbles: true });
            Object.defineProperty(evB, 'propertyName', { value: 'opacity' });
            layerB.dispatchEvent(evB);

            expect(media.contains(layerA)).toBe(false);
            expect(media.contains(layerB)).toBe(true);
            expect(media.contains(layerC)).toBe(true);
            expect(releaseSpy).toHaveBeenCalledWith('blob:layer-a', true);
            expect(releaseScopeSpy).toHaveBeenCalledWith('scope-a');

            const evC = new Event('transitionend', { bubbles: true });
            Object.defineProperty(evC, 'propertyName', { value: 'opacity' });
            layerC.dispatchEvent(evC);

            expect(Array.from(media.children)).toEqual([layerC]);
            expect(releaseSpy).toHaveBeenCalledWith('blob:layer-b', true);
            expect(releaseScopeSpy).toHaveBeenCalledWith('scope-b');
        } finally {
            releaseSpy.mockRestore();
            releaseScopeSpy.mockRestore();
            wrapper.remove();
        }
    });

    it('keeps a ready layer behind a new fade when an older detached layer times out', async () => {
        vi.useFakeTimers();
        const media = document.createElement('div');
        document.body.append(media);
        const context = {
            wrapper: document.createElement('div'),
            mediaContainer: media,
            settings: { type: 'files', fadein: 400 },
            _emitBackgroundApplied() {},
            _cleanupOldBackgrounds: backgroundApplyMethods._cleanupOldBackgrounds
        };
        function mountLayer(id) {
            const item = document.createElement('div');
            item.className = 'background-image';
            backgroundApplyMethods._commitBackgroundLayer.call(context, item, { id });
            return item;
        }

        try {
            mountLayer('a');
            mountLayer('b');
            const layerC = mountLayer('c');
            await vi.advanceTimersByTimeAsync(400);
            const end = new Event('transitionend');
            Object.defineProperty(end, 'propertyName', { value: 'opacity' });
            layerC.dispatchEvent(end);
            expect([...media.children]).toEqual([layerC]);

            await vi.advanceTimersByTimeAsync(290);
            const layerD = mountLayer('d');
            await vi.advanceTimersByTimeAsync(15);
            expect([...media.children]).toEqual([layerC, layerD]);
        } finally {
            media.remove();
            vi.useRealTimers();
        }
    });

    it('drops a wallpaper superseded during decode without painting or saving it', async () => {
        let finishDecode;
        vi.stubGlobal('Image', class {
            set src(_url) { finishDecode = () => this.onload?.(); }
        });
        const context = {
            ...backgroundApplyMethods, wrapper: document.createElement('div'),
            mediaContainer: document.createElement('div'), settings: { type: 'unsplash', fadein: 0 },
            _prepareBackgroundForDisplay: async bg => bg, _emitBackgroundApplied: vi.fn(),
            _saveBackgroundState: vi.fn()
        };
        try {
            const transition = runBackgroundTransition(context, {
                background: { id: 'old', urls: { full: 'blob:old' }, color: '#123456' }
            });
            await vi.waitFor(() => expect(finishDecode).toBeTypeOf('function'));
            context.settings.type = 'color';
            finishDecode();
            await transition;
            expect(context.mediaContainer.children).toHaveLength(0);
            expect(context._saveBackgroundState).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('makes a zero-duration replacement ready before removing the old wallpaper', () => {
        const media = document.createElement('div');
        const previous = document.createElement('div');
        previous.className = 'background-image ready';
        media.append(previous);
        const next = document.createElement('div');
        next.className = 'background-image';
        backgroundApplyMethods._commitBackgroundLayer.call({
            ...backgroundApplyMethods, mediaContainer: media, wrapper: document.createElement('div'),
            settings: { type: 'files', fadein: 0 }, _emitBackgroundApplied() {}
        }, next, { id: 'next' });
        expect([...media.children]).toEqual([next]);
        expect(next.classList.contains('ready')).toBe(true);
    });

    it('shows a decoded primary without waiting for a stalled preview, even if the preview later succeeds', async () => {
        const full = 'https://example.test/full.jpg';
        const small = 'data:image/jpeg;base64,AAAA';
        let finishPreview;
        vi.stubGlobal('caches', { open: async () => { throw new Error('unavailable'); } });
        vi.stubGlobal('Image', class {
            set src(url) {
                if (url === small) finishPreview = () => this.onload?.();
                if (url === full) queueMicrotask(() => this.onload?.());
            }
        });
        const mediaContainer = document.createElement('div');
        const ctx = {
            ...backgroundApplyMethods, mediaContainer, wrapper: document.createElement('div'),
            settings: { type: 'unsplash', fadein: 0 }, _emitBackgroundApplied() {}
        };
        const apply = ctx._applyBackgroundInternal({ urls: { full, small }, color: '#112233' });
        try {
            await vi.waitFor(() => expect(finishPreview).toBeTypeOf('function'));
            expect(mediaContainer.children).toHaveLength(1);
            expect(mediaContainer.lastElementChild.style.backgroundImage).toContain(full);
        } finally {
            finishPreview?.();
            await apply;
            vi.unstubAllGlobals();
        }
        await Promise.resolve();
        expect(mediaContainer.children).toHaveLength(1);
        expect(mediaContainer.lastElementChild.style.backgroundImage).toContain(full);
    });

    it('skips fallback preview load when primary remote URL hits Cache API', async () => {
        vi.resetModules();
        const originalCaches = globalThis.caches;
        const originalFetch = globalThis.fetch;
        const originalCreateObjectURL = URL.createObjectURL;
        const originalRevokeObjectURL = URL.revokeObjectURL;
        const originalImage = globalThis.Image;

        const primaryUrl = 'https://example.com/cached-full.jpg';
        const fallbackUrl = 'https://example.com/small-preview.jpg';
        const cacheStore = new Map([
            [primaryUrl, new Response('cached-image-bytes', { status: 200 })]
        ]);
        const matchSpy = vi.fn(async (url) => cacheStore.get(url) || null);
        const fetchSpy = vi.fn(async () => {
            throw new Error('network fetch should not run');
        });
        const loadedImageSrcs = [];

        class MockImage {
            set src(value) {
                this._src = value;
                loadedImageSrcs.push(value);
                this.complete = true;
                this.naturalWidth = 1920;
                this.naturalHeight = 1080;
                queueMicrotask(() => this.onload?.());
            }
            get src() {
                return this._src;
            }
            decode() {
                return Promise.resolve();
            }
        }

        const wrapper = document.createElement('div');
        wrapper.id = 'background-wrapper';
        const media = document.createElement('div');
        media.id = 'background-media';
        wrapper.appendChild(media);
        document.body.appendChild(wrapper);

        try {
            globalThis.caches = {
                open: vi.fn(async () => ({
                    match: matchSpy,
                    put: vi.fn(async () => {}),
                    delete: vi.fn(async () => false)
                }))
            };
            globalThis.fetch = fetchSpy;
            URL.createObjectURL = vi.fn(() => 'blob:cached-full-url');
            URL.revokeObjectURL = vi.fn();
            globalThis.Image = MockImage;

            const { backgroundApplyMethods: freshMethods } = await import(
                '../scripts/domains/backgrounds/image-pipeline.js'
            );

            const ctx = {
                wrapper,
                mediaContainer: media,
                settings: { type: 'bing', fadein: 400, blur: 0, brightness: 100, overlay: 0 },
                createImageElement: freshMethods.createImageElement,
                _attachBlobMetadata: freshMethods._attachBlobMetadata,
                _commitBackgroundLayer: freshMethods._commitBackgroundLayer,
                _emitBackgroundApplied: vi.fn(),
                _cleanupOldBackgrounds: vi.fn()
            };

            await freshMethods._applyBackgroundInternal.call(
                ctx,
                {
                    id: 'cached-bg',
                    color: '#112233',
                    urls: { full: primaryUrl, small: fallbackUrl }
                },
                { renderMode: 'progressive', phase: 'normal' }
            );

            expect(matchSpy).toHaveBeenCalledWith(primaryUrl);
            expect(matchSpy).not.toHaveBeenCalledWith(fallbackUrl);
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(loadedImageSrcs).toEqual(['blob:cached-full-url']);
            expect(media.querySelectorAll('.background-image')).toHaveLength(1);
        } finally {
            globalThis.caches = originalCaches;
            globalThis.fetch = originalFetch;
            URL.createObjectURL = originalCreateObjectURL;
            URL.revokeObjectURL = originalRevokeObjectURL;
            globalThis.Image = originalImage;
            wrapper.remove();
        }
    });

    it.each(['local startup', 'remote cache'])('tries the preview if the full image fails to decode on %s', async (path) => {
        vi.resetModules();
        const remote = path === 'remote cache';
        const full = remote ? 'https://example.test/full.jpg' : 'data:image/jpeg;base64,AAAA';
        const small = 'data:image/jpeg;base64,BBBB';
        const primary = remote ? 'blob:corrupt-full' : full;
        const originalCreate = URL.createObjectURL;
        const originalRevoke = URL.revokeObjectURL;
        URL.createObjectURL = vi.fn(() => primary);
        URL.revokeObjectURL = vi.fn();
        vi.stubGlobal('caches', {
            open: async () => ({
                match: async (url) => url === full ? new Response('not an image') : null
            })
        });
        vi.stubGlobal('Image', class {
            set src(url) {
                if (url === primary) queueMicrotask(() => this.onerror?.());
                if (url === small) {
                    this.complete = true;
                    this.naturalWidth = 320;
                    this.naturalHeight = 180;
                    queueMicrotask(() => this.onload?.());
                }
            }
        });
        const { backgroundApplyMethods: methods, blobUrlManager } = await import(
            '../scripts/domains/backgrounds/image-pipeline.js'
        );
        const wrapper = document.createElement('div');
        const mediaContainer = document.createElement('div');
        wrapper.append(mediaContainer);
        document.body.append(wrapper);
        const context = {
            ...methods,
            wrapper,
            mediaContainer,
            settings: { type: remote ? 'bing' : 'files', fadein: 0 },
            _emitBackgroundApplied() {}
        };
        try {
            await context._applyBackgroundInternal(
                { id: 'fallback', color: '#123456', urls: { full, small } },
                { renderMode: 'progressive', phase: remote ? 'normal' : 'startup' }
            );
            expect(mediaContainer.children).toHaveLength(1);
            expect(mediaContainer.firstElementChild.style.backgroundImage).toContain(small);
        } finally {
            wrapper.remove();
            blobUrlManager.releaseAll();
            URL.createObjectURL = originalCreate;
            URL.revokeObjectURL = originalRevoke;
            vi.unstubAllGlobals();
        }
    });
});
