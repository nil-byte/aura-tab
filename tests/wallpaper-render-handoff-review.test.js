import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../scripts/boot/first-paint.js';
import { blobUrlManager } from '../scripts/domains/backgrounds/blob-url-manager.js';
import { backgroundSystem } from '../scripts/domains/backgrounds/controller.js';
import * as prewarmPool from '../scripts/domains/backgrounds/prewarm-pool.js';
import { localFilesManager } from '../scripts/domains/backgrounds/source-local.js';
import { getStorageData, setStorageData, triggerStorageChange } from './setup.js';

const imageUrl = (id) => `data:image/png;base64,${id}`;
const wallpaper = (id, urls = { full: imageUrl(id) }) => ({
    id,
    format: 'image',
    urls,
    color: '#334455'
});

function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function stubImageLoads(hold = () => false) {
    const pending = new Map();
    vi.stubGlobal(
        'Image',
        class {
            complete = false;
            naturalWidth = 1000;
            naturalHeight = 500;

            set src(url) {
                this.url = url;
                const loaded = (dimensions) => {
                    Object.assign(this, dimensions);
                    this.complete = true;
                    this.onload?.();
                };
                if (hold(url)) {
                    const queue = pending.get(url) || [];
                    queue.push(loaded);
                    pending.set(url, queue);
                } else {
                    queueMicrotask(loaded);
                }
            }
        }
    );
    return {
        pending,
        release(url, dimensions) {
            const load = pending.get(url)?.shift();
            expect(load, `pending load for ${url}`).toBeTypeOf('function');
            load(dimensions);
        }
    };
}

function syncSelection(background) {
    triggerStorageChange({ currentBackground: { newValue: background } }, 'local');
}

function viewport(width, height) {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    Object.defineProperties(backgroundSystem.mediaContainer, {
        clientWidth: { configurable: true, value: width },
        clientHeight: { configurable: true, value: height }
    });
}

let applied;
let idle;
let onApplied;

beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('style');
    delete document.documentElement.dataset.firstPaint;
    document.getElementById('first-paint-overlay')?.remove();
    document.body.replaceChildren();
    backgroundSystem.currentBackground = null;
    backgroundSystem.lastChange = null;
    backgroundSystem.settings = {
        ...backgroundSystem.settings,
        type: 'files',
        frequency: 'never',
        smartCropEnabled: false,
        fadein: 0
    };
    backgroundSystem.createDOMStructure();
    vi.spyOn(localFilesManager, 'init').mockResolvedValue(undefined);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    idle = [];
    vi.stubGlobal('requestIdleCallback', (callback) => idle.push(callback));
    let drawn;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage(image) {
            drawn = image.url;
        },
        getImageData(_x, _y, width, height) {
            const data = new Uint8ClampedArray(width * height * 4);
            for (let y = 0; y < height; y += 1) {
                for (let x = Math.floor(width * 0.8); x < Math.floor(width * 0.9); x += 1) {
                    data[(y * width + x) * 4] = 255;
                }
            }
            return { data };
        }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(
        () => `data:image/webp;base64,${drawn?.split(',').at(-1)}`
    );
    applied = [];
    onApplied = (event) => applied.push(event.detail);
    window.addEventListener('background:applied', onApplied);
});

afterEach(() => {
    backgroundSystem.destroy();
    backgroundSystem.currentBackground = null;
    window.removeEventListener('background:applied', onApplied);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('does not mount or persist an older sync image that was already decoding when a newer one arrived', async () => {
    backgroundSystem.initStorageListener();
    const older = wallpaper('older');
    const newer = wallpaper('newer');
    const loader = stubImageLoads(() => true);

    syncSelection(older);
    await vi.waitFor(() => expect(loader.pending.get(older.urls.full)).toHaveLength(1));
    syncSelection(newer);
    loader.release(older.urls.full);
    await vi.waitFor(() => expect(loader.pending.get(newer.urls.full)).toHaveLength(1));
    const appliedWhileNewerDecodes = applied.map(({ background }) => background.id);

    loader.release(newer.urls.full);
    await vi.waitFor(() => expect(backgroundSystem.currentBackground?.id).toBe('newer'));
    await vi.waitFor(() => expect(applied.at(-1)?.background?.id).toBe('newer'));
    for (const callback of idle.splice(0)) await callback();

    expect(appliedWhileNewerDecodes).toEqual([]);
    expect(applied.map(({ background }) => background.id)).toEqual(['newer']);
    expect(globalThis.__AURA_FIRST_PAINT__.readStoredSnapshot().previewDataUrl).toBe(
        'data:image/webp;base64,newer'
    );
});

it('keeps a local upload from applying after the user changes away from files while it waits', async () => {
    const older = wallpaper('older');
    const upload = {
        ...wallpaper('upload'),
        file: { name: 'upload.png' }
    };
    const loader = stubImageLoads((url) => url === older.urls.full);
    backgroundSystem.initStorageListener();
    const add = vi.spyOn(localFilesManager, 'addFiles').mockResolvedValue([upload]);
    const select = vi.spyOn(localFilesManager, 'selectFile').mockResolvedValue(undefined);

    const rendering = backgroundSystem.applyBackground(older);
    await vi.waitFor(() => expect(loader.pending.get(older.urls.full)).toHaveLength(1));
    const acquire = vi.spyOn(backgroundSystem._loadMutex, 'acquire');
    const adding = backgroundSystem.addLocalFiles([new File(['pixels'], 'upload.png')]);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    triggerStorageChange(
        { backgroundSettings: { newValue: { type: 'bing', frequency: 'day', fadein: 0 } } },
        'sync'
    );
    loader.release(older.urls.full);
    await Promise.all([rendering, adding]);
    for (const callback of idle.splice(0)) await callback();

    expect(add).toHaveBeenCalledOnce();
    expect(applied).toEqual([]);
    expect(select).not.toHaveBeenCalled();
    expect(getStorageData('local').currentBackground).toBeUndefined();
    expect(globalThis.__AURA_FIRST_PAINT__.readStoredSnapshot()).toBeNull();
});

it('lets a newer cross-tab selection win before startup finishes waiting on prewarm', async () => {
    const older = wallpaper('warm-older');
    const newer = wallpaper('warm-newer');
    stubImageLoads();
    setStorageData({
        backgroundSettings: {
            type: 'unsplash',
            frequency: 'tabs',
            smartCropEnabled: false,
            fadein: 0
        }
    });
    setStorageData({ currentBackground: older }, 'local');
    const waiting = deferred();
    const prewarm = vi
        .spyOn(prewarmPool, 'popPrewarmedBackground')
        .mockReturnValue(waiting.promise);

    const init = backgroundSystem.init();
    await vi.waitFor(() => expect(prewarm).toHaveBeenCalledOnce());
    syncSelection(newer);
    waiting.resolve(null);
    await init;
    for (const callback of idle.splice(0)) await callback();

    expect(backgroundSystem.currentBackground?.id).toBe(newer.id);
    expect(applied.map(({ background }) => background.id)).toEqual([newer.id]);
    expect(globalThis.__AURA_FIRST_PAINT__.readStoredSnapshot().previewDataUrl).toBe(
        'data:image/webp;base64,warm-newer'
    );
});

it('focuses a synced wallpaper against the receiving viewport, not the sender crop', async () => {
    const image = wallpaper('sender-crop');
    Object.assign(image, {
        position: { x: '70%', y: '50%', size: 'cover' },
        focalPoint: { x: 0.6, y: 0.5 },
        width: 1000,
        height: 500,
        cropMeta: { analysisUrl: image.urls.full, viewportAspect: '1.000' }
    });
    backgroundSystem.settings.smartCropEnabled = true;
    viewport(900, 600);
    stubImageLoads();
    backgroundSystem.initStorageListener();

    syncSelection(image);
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    expect(backgroundSystem.mediaContainer.lastElementChild.style.backgroundPosition).toBe(
        '90% 50%'
    );
});

it('revalidates a prepared focal crop when resize happens during primary decode', async () => {
    const image = wallpaper('resize-crop');
    Object.assign(image, {
        focalPoint: { x: 0.6, y: 0.5 },
        width: 1000,
        height: 500
    });
    backgroundSystem.settings.smartCropEnabled = true;
    viewport(600, 600);
    const loader = stubImageLoads(() => true);

    const started = backgroundSystem.applyBackground(image);
    await vi.waitFor(() => expect(loader.pending.get(image.urls.full)).toHaveLength(1));
    expect(image.position.x).toBe('70.00%');
    viewport(900, 600);
    loader.release(image.urls.full);
    await started;

    expect(applied).toHaveLength(1);
    expect(applied[0].position).toBe('90% 50%');
});

it('upgrades the boot snapshot after a progressive preview has already been saved', async () => {
    const preview = imageUrl('preview');
    const primary = imageUrl('primary');
    const image = wallpaper('progressive', { full: primary, small: preview });
    const loader = stubImageLoads((url) => url === primary);

    const rendering = backgroundSystem.applyBackground(image);
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    const read = globalThis.__AURA_FIRST_PAINT__.readStoredSnapshot;
    await idle.shift()();
    expect(read().previewDataUrl).toBe('data:image/webp;base64,preview');

    loader.release(primary);
    await rendering;
    expect(applied).toHaveLength(2);
    for (const callback of idle.splice(0)) await callback();
    expect(read().previewDataUrl).toBe('data:image/webp;base64,primary');
});

it('does not let another controller crop request inherit an expired preload deadline', async () => {
    vi.useFakeTimers();
    try {
        const small = imageUrl('concurrent-small');
        const full = imageUrl('concurrent-full');
        const bg = wallpaper('crop', { full, small });
        backgroundSystem.settings.smartCropEnabled = true;
        backgroundSystem.settings.type = 'unsplash';
        viewport(600, 600);
        vi.spyOn(backgroundSystem._metadataCache, 'pop').mockReturnValueOnce(
            wallpaper('crop', bg.urls)
        );
        const loader = stubImageLoads((url) => url === small);

        const preload = backgroundSystem.preloadNextBackground();
        await vi.advanceTimersByTimeAsync(650);
        expect(loader.pending.get(small)).toHaveLength(1);
        const applying = backgroundSystem.applyBackground(bg);
        await vi.advanceTimersByTimeAsync(55);

        // The first saved callback points at the cancelled preload's Image.
        // Resolve the foreground image if its own request still exists.
        while (loader.pending.get(small)?.length) loader.release(small);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([preload, applying]);

        expect(applied.length).toBeGreaterThan(0);
        expect(applied.at(-1).position).toBe('100% 50%');
    } finally {
        vi.useRealTimers();
    }
});

it('drains a deferred per-tab refresh on the same activation as a deferred sync', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    stubImageLoads();
    setStorageData({
        backgroundSettings: {
            type: 'unsplash',
            frequency: 'tabs',
            smartCropEnabled: false,
            fadein: 0
        }
    });
    setStorageData({ currentBackground: wallpaper('stored') }, 'local');
    vi.spyOn(prewarmPool, 'popPrewarmedBackground').mockResolvedValue(null);
    const fetchNext = vi
        .spyOn(backgroundSystem, 'getProviderBackground')
        .mockResolvedValue(wallpaper('this-tab'));
    await backgroundSystem.init();

    syncSelection(wallpaper('other-tab'));
    await vi.waitFor(() => {
        expect(backgroundSystem._pendingSyncedBackground?.background?.id).toBe('other-tab');
    });
    hidden.mockReturnValue(false);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(backgroundSystem.currentBackground?.id).toBe('other-tab'));
    for (const callback of idle.splice(0)) await callback();
    await vi.waitFor(() => expect(backgroundSystem._loadMutex.isLocked).toBe(false));

    expect(fetchNext).toHaveBeenCalledOnce();
    expect(applied.map(({ background }) => background.id)).toEqual([
        'stored',
        'other-tab',
        'this-tab'
    ]);
});

it('releases both hydrated local blob URLs if changing source invalidates their decode', async () => {
    const full = 'blob:cancelled-sync-full';
    const small = 'blob:cancelled-sync-small';
    const data = { ...wallpaper('local-cancelled'), file: { name: 'local.png' } };
    vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce(full).mockReturnValueOnce(small);
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(localFilesManager, 'getFile').mockImplementationOnce(async (_id, scope) => ({
        ...data,
        urls: {
            full: blobUrlManager.create(new Blob(['full']), scope),
            small: blobUrlManager.create(new Blob(['small']), scope)
        }
    }));
    const loader = stubImageLoads(() => true);
    backgroundSystem.initStorageListener();

    syncSelection(data);
    await vi.waitFor(() => {
        expect(loader.pending.get(full)).toHaveLength(1);
        expect(loader.pending.get(small)).toHaveLength(1);
    });
    triggerStorageChange(
        { backgroundSettings: { newValue: { type: 'bing', frequency: 'day', fadein: 0 } } },
        'sync'
    );
    loader.release(small);
    loader.release(full);
    await vi.waitFor(() => expect(backgroundSystem._loadMutex.isLocked).toBe(false));

    expect(applied).toEqual([]);
    expect(revoke.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([full, small]));
    expect(blobUrlManager.size).toBe(0);
});

it('resamples the mounted layer on resize without replacing it or requeuing its boot snapshot', async () => {
    const bg = {
        ...wallpaper('portrait'),
        position: { size: 'cover', x: '50%', y: '100%' }
    };
    const decoded = stubImageLoads(() => true);
    viewport(800, 400);
    let sourceTop;
    let sourceHeight;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage(_img, _x, y, _w, h) {
            sourceTop = y;
            sourceHeight = h;
        },
        getImageData() {
            const pixels = new Uint8ClampedArray(12 * 12 * 4);
            for (let y = 0; y < 12; y += 1) {
                const up = sourceTop + ((y + 0.5) / 12) * sourceHeight < 400;
                pixels.fill(up ? 255 : 16, y * 48, (y + 1) * 48);
            }
            return { data: pixels };
        }
    });
    setStorageData({
        backgroundSettings: {
            type: 'files',
            frequency: 'never',
            smartCropEnabled: false,
            fadein: 0
        }
    });
    setStorageData({ currentBackground: bg }, 'local');
    const init = backgroundSystem.init();
    await vi.waitFor(() => expect(decoded.pending.get(bg.urls.full)).toHaveLength(1));
    decoded.release(bg.urls.full, { naturalWidth: 400, naturalHeight: 800 });
    await init;
    const mounted = backgroundSystem.mediaContainer.lastElementChild;
    expect(document.documentElement.dataset.topTone).toBe('dark');
    const numberOfIdleCallbacks = idle.length;

    viewport(400, 800);
    window.dispatchEvent(new Event('resize'));
    // Let the resize handlers run through their paint boundary.
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(document.documentElement.dataset.topTone).toBe('light');
    expect(backgroundSystem.mediaContainer.lastElementChild).toBe(mounted);
    expect(idle).toHaveLength(numberOfIdleCallbacks);
});
