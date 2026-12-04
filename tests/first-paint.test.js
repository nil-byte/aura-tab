import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { backgroundApplyMethods } from '../scripts/domains/backgrounds/image-pipeline.js';
import { BACKGROUND_SYNC_METHODS } from '../scripts/domains/backgrounds/controller-sync.js';
import { setStorageData } from './setup.js';

async function loadFirstPaintScript() {
    vi.resetModules();
    delete globalThis.__AURA_FIRST_PAINT__;
    await import('../scripts/boot/first-paint.js');
    return globalThis.__AURA_FIRST_PAINT__;
}

function removeOverlay() {
    document.getElementById('first-paint-overlay')?.remove();
}

describe('first paint boot script', () => {
    beforeEach(() => {
        localStorage.clear();
        delete globalThis.__AURA_FIRST_PAINT__;
        document.documentElement.style.removeProperty('--solid-background');
        document.documentElement.style.removeProperty('--bg-blur');
        document.documentElement.style.removeProperty('--bg-brightness');
        document.documentElement.style.removeProperty('--bg-overlay');
        document.documentElement.style.backgroundColor = '';
        document.documentElement.style.backgroundImage = '';
        document.documentElement.removeAttribute('data-first-paint');
        removeOverlay();
        if (document.body) {
            document.body.style.backgroundColor = '';
            document.body.style.backgroundImage = '';
        }
    });

    afterEach(() => {
        removeOverlay();
    });

    it('arms first paint with stored color', async () => {
        localStorage.setItem('aura:firstPaintColor', '#123456');

        const api = await loadFirstPaintScript();

        expect(api).toBeTruthy();
        expect(document.documentElement.dataset.firstPaint).toBe('armed');
        expect(document.documentElement.style.getPropertyValue('--solid-background')).toBe('#123456');
    });

    it('falls back to default color when stored color is invalid', async () => {
        localStorage.setItem('aura:firstPaintColor', 'not-a-color');

        const api = await loadFirstPaintScript();

        expect(api).toBeTruthy();
        expect(document.documentElement.style.getPropertyValue('--solid-background')).toBe('#1a1a2e');
    });

    it('disarmFirstPaint completes immediately for pure-color mode (no overlay)', async () => {
        // No snapshot stored → no overlay created → disarm should be instant
        localStorage.setItem('aura:firstPaintColor', '#aabbcc');
        const api = await loadFirstPaintScript();

        api.disarmFirstPaint();

        expect(document.documentElement.dataset.firstPaint).toBe('done');
        expect(document.documentElement.style.backgroundColor).toBe('');
    });

    it('disarmFirstPaint is idempotent', async () => {
        localStorage.setItem('aura:firstPaintColor', '#112233');
        const api = await loadFirstPaintScript();

        api.disarmFirstPaint();
        api.disarmFirstPaint();

        expect(document.documentElement.dataset.firstPaint).toBe('done');
        expect(document.documentElement.style.backgroundColor).toBe('');
    });

    it('persistFirstPaintColor persists valid colors only', async () => {
        const api = await loadFirstPaintScript();

        expect(api.persistFirstPaintColor('#abcdef')).toBe(true);
        expect(localStorage.getItem('aura:firstPaintColor')).toBe('#abcdef');

        expect(api.persistFirstPaintColor('bad-color')).toBe(false);
        expect(localStorage.getItem('aura:firstPaintColor')).toBe('#abcdef');
    });

    it('prefers stored snapshot: creates overlay and applies color', async () => {
        const snapshot = {
            v: 1,
            color: '#224466',
            previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
            size: 'cover',
            position: '50% 50%',
            repeat: 'no-repeat',
            ts: Date.now()
        };
        localStorage.setItem('aura:firstPaintSnapshot', JSON.stringify(snapshot));
        localStorage.setItem('aura:firstPaintColor', '#ffffff');

        await loadFirstPaintScript();

        // Color should be applied from snapshot (not from stored color)
        expect(document.documentElement.style.getPropertyValue('--solid-background')).toBe('#224466');

        // Image should be on the overlay, NOT on html element
        const overlay = document.getElementById('first-paint-overlay');
        expect(overlay).toBeTruthy();
        expect(overlay.querySelector('.first-paint-image').style.backgroundImage).toContain('data:image/jpeg;base64,ZmFrZQ==');

        // html element should NOT have background-image (only color)
        expect(document.documentElement.style.backgroundImage).toBe('');
    });

    it('does not create overlay when snapshot has no preview image', async () => {
        const snapshot = {
            v: 1,
            color: '#334455',
            previewDataUrl: null,
            size: 'cover',
            position: '50% 50%',
            repeat: 'no-repeat',
            ts: Date.now()
        };
        localStorage.setItem('aura:firstPaintSnapshot', JSON.stringify(snapshot));

        await loadFirstPaintScript();

        expect(document.documentElement.style.getPropertyValue('--solid-background')).toBe('#334455');
        expect(document.getElementById('first-paint-overlay')).toBeNull();
    });

    it('uses the last known wallpaper color when the snapshot is expired', async () => {
        localStorage.setItem('aura:firstPaintSnapshot', JSON.stringify({
            color: '#102039',
            ts: Date.now() - 31 * 24 * 60 * 60 * 1000
        }));
        setStorageData({ backgroundSettings: { type: 'files' } }, 'sync');
        setStorageData({ lastBackgroundColor: '#abcdef' }, 'local');
        const api = await loadFirstPaintScript();
        expect(api.readStoredSnapshot()).toBeNull();
        await BACKGROUND_SYNC_METHODS.loadSettings.call({});
        expect(document.documentElement.style.getPropertyValue('--solid-background')).toBe('#abcdef');
    });

    it('disarmFirstPaint with overlay enters disarming state and schedules cleanup', async () => {
        const snapshot = {
            v: 1,
            color: '#224466',
            previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
            size: 'cover',
            position: '50% 50%',
            repeat: 'no-repeat',
            ts: Date.now()
        };
        localStorage.setItem('aura:firstPaintSnapshot', JSON.stringify(snapshot));

        const api = await loadFirstPaintScript();

        expect(document.getElementById('first-paint-overlay')).toBeTruthy();
        expect(document.documentElement.dataset.firstPaint).toBe('armed');

        api.disarmFirstPaint();

        // Should enter disarming state (not done yet, waiting for fade-out)
        expect(document.documentElement.dataset.firstPaint).toBe('disarming');

        // Overlay should still exist (fade-out hasn't completed)
        expect(document.getElementById('first-paint-overlay')).toBeTruthy();
    });

    it('overlay is removed after safety timeout when transitionend does not fire', async () => {
        vi.useFakeTimers();
        // jsdom's rAF is not controlled by fake timers — replace with a
        // synchronous shim so the inner callback executes immediately.
        const origRAF = globalThis.requestAnimationFrame;
        globalThis.requestAnimationFrame = (cb) => { cb(performance.now()); return 0; };

        const snapshot = {
            v: 1,
            color: '#224466',
            previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
            size: 'cover',
            position: '50% 50%',
            repeat: 'no-repeat',
            ts: Date.now()
        };
        localStorage.setItem('aura:firstPaintSnapshot', JSON.stringify(snapshot));

        const api = await loadFirstPaintScript();
        api.disarmFirstPaint();

        // rAF fires synchronously → overlay should have opacity set
        const overlay = document.getElementById('first-paint-overlay');
        expect(overlay).toBeTruthy();
        expect(overlay.style.opacity).toBe('0');

        // Advance past the 300ms safety timeout
        await vi.advanceTimersByTimeAsync(350);

        expect(document.getElementById('first-paint-overlay')).toBeNull();
        expect(document.documentElement.dataset.firstPaint).toBe('done');

        globalThis.requestAnimationFrame = origRAF;
        vi.useRealTimers();
    });

    it('persistFirstPaintSnapshot persists snapshot and syncs first-paint color', async () => {
        const api = await loadFirstPaintScript();
        const ok = api.persistFirstPaintSnapshot({
            color: '#556677',
            previewDataUrl: 'data:image/jpeg;base64,AAAA',
            size: 'cover',
            position: '40% 60%',
            repeat: 'no-repeat',
            ts: Date.now()
        });

        expect(ok).toBe(true);
        expect(localStorage.getItem('aura:firstPaintColor')).toBe('#556677');

        const rawSnapshot = localStorage.getItem('aura:firstPaintSnapshot');
        expect(rawSnapshot).toBeTruthy();
        const parsed = JSON.parse(rawSnapshot);
        expect(parsed.color).toBe('#556677');
        expect(parsed.previewDataUrl).toBe('data:image/jpeg;base64,AAAA');
    });

    it('restores blur, brightness, overlay variables and matched scrim on first-paint overlay', async () => {
        const snapshot = {
            v: 1,
            color: '#224466',
            previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
            size: 'cover',
            position: '50% 50%',
            repeat: 'no-repeat',
            blur: 8,
            brightness: 0.85,
            overlay: 0.35,
            ts: Date.now()
        };
        localStorage.setItem('aura:firstPaintSnapshot', JSON.stringify(snapshot));

        await loadFirstPaintScript();

        expect(document.documentElement.style.getPropertyValue('--bg-blur')).toBe('8px');
        expect(document.documentElement.style.getPropertyValue('--bg-brightness')).toBe('0.85');
        expect(document.documentElement.style.getPropertyValue('--bg-overlay')).toBe('0.35');

        const overlay = document.getElementById('first-paint-overlay');
        expect(overlay).toBeTruthy();
        const image = overlay.querySelector('.first-paint-image');
        expect(image.style.transform).toContain('scale(1.06)');
        expect(image.style.filter).toContain('blur(8px)');
        expect(image.style.filter).toContain('brightness(0.85)');

        const scrim = overlay.querySelector('.first-paint-scrim');
        expect(scrim).toBeTruthy();
        expect(scrim.style.background).toContain('rgba(0, 0, 0, 0.35)');
    });

    it('keeps the viewport scrim outside the scaled, filtered preview layer', async () => {
        localStorage.setItem('aura:firstPaintSnapshot', JSON.stringify({
            color: '#224466', previewDataUrl: 'data:image/jpeg;base64,ZmFrZQ==',
            blur: 9, brightness: 0.8, overlay: 0.3, ts: Date.now()
        }));
        await loadFirstPaintScript();
        const scrim = document.querySelector('.first-paint-scrim');
        expect(scrim).not.toBeNull();
        expect(scrim.parentElement.style.filter).toBe('');
        expect(scrim.parentElement.style.transform).toBe('');
        expect(scrim.previousElementSibling.style.filter).toBe('blur(9px) brightness(0.8)');
    });

    it('updateFirstPaintFilters updates filter fields without wiping preview image', async () => {
        const api = await loadFirstPaintScript();
        api.persistFirstPaintSnapshot({
            color: '#556677',
            previewDataUrl: 'data:image/webp;base64,AAAA',
            size: 'cover',
            position: '50% 50%',
            repeat: 'no-repeat',
            blur: 0,
            brightness: 1,
            overlay: 0,
            ts: Date.now()
        });

        const updated = api.updateFirstPaintFilters({
            blur: 12,
            brightness: 0.9,
            overlay: 0.25
        });

        expect(updated).toBe(true);
        const stored = api.readStoredSnapshot();
        expect(stored.previewDataUrl).toBe('data:image/webp;base64,AAAA');
        expect(stored.blur).toBe(12);
        expect(stored.brightness).toBe(0.9);
        expect(stored.overlay).toBe(0.25);
    });
});

describe('background first-paint color persistence', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        localStorage.clear();
        delete globalThis.__AURA_FIRST_PAINT__;
        document.documentElement.style.removeProperty('--solid-background');
        document.documentElement.style.removeProperty('--ct-wallpaper-color');
    });

    afterEach(() => {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
        delete globalThis.__AURA_FIRST_PAINT__;
        vi.clearAllMocks();
    });

    it('does not persist fallback solid color when payload color is missing', () => {
        document.documentElement.style.setProperty('--solid-background', '#101820');

        const persistSpy = vi.fn();
        globalThis.__AURA_FIRST_PAINT__ = { persistFirstPaintColor: persistSpy };

        const ctx = { wrapper: { dataset: { type: 'files' } } };
        backgroundApplyMethods._emitBackgroundApplied.call(ctx, {
            type: 'files',
            element: null,
            color: null
        });

        expect(persistSpy).not.toHaveBeenCalled();
        expect(document.documentElement.style.getPropertyValue('--ct-wallpaper-color').trim()).toBe('#101820');
    });

    it('persists explicit color when payload color is available', () => {
        const persistSpy = vi.fn();
        globalThis.__AURA_FIRST_PAINT__ = { persistFirstPaintColor: persistSpy };

        const ctx = { wrapper: { dataset: { type: 'files' } } };
        backgroundApplyMethods._emitBackgroundApplied.call(ctx, {
            type: 'files',
            element: null,
            color: '  #aabbcc  '
        });

        expect(persistSpy).toHaveBeenCalledWith('#aabbcc');
        expect(document.documentElement.style.getPropertyValue('--ct-wallpaper-color').trim()).toBe('#aabbcc');
    });

    it('persists first-paint snapshot when explicit color is available', async () => {
        const persistColorSpy = vi.fn();
        const persistSnapshotSpy = vi.fn();
        globalThis.__AURA_FIRST_PAINT__ = {
            persistFirstPaintColor: persistColorSpy,
            persistFirstPaintSnapshot: persistSnapshotSpy
        };

        const ctx = { wrapper: { dataset: { type: 'files' } } };
        backgroundApplyMethods._emitBackgroundApplied.call(ctx, {
            type: 'files',
            element: null,
            color: '#ccddee'
        });

        await vi.runAllTimersAsync();

        expect(persistColorSpy).toHaveBeenCalledWith('#ccddee');
        expect(persistSnapshotSpy).toHaveBeenCalledTimes(1);
        const persistedSnapshot = persistSnapshotSpy.mock.calls[0][0];
        expect(persistedSnapshot.color).toBe('#ccddee');
        expect(persistedSnapshot.previewDataUrl).toBeNull();
    });

    it('boots into a newly selected solid color before idle snapshot work runs', async () => {
        const api = await loadFirstPaintScript();
        api.persistFirstPaintSnapshot({
            color: '#123456', previewDataUrl: 'data:image/jpeg;base64,AAAA'
        });
        backgroundApplyMethods._emitBackgroundApplied.call({}, { type: 'color', color: '#abcdef' });
        const nextTab = await loadFirstPaintScript();
        expect(nextTab.readStoredSnapshot()).toMatchObject({ color: '#abcdef', previewDataUrl: null });
    });

    it('ignores an older tab’s idle preview after another tab commits a solid color', async () => {
        const olderTab = await import('../scripts/domains/backgrounds/first-paint-snapshot.js');
        const idleTasks = [];
        vi.stubGlobal('requestIdleCallback', cb => idleTasks.push(cb));
        try {
            olderTab.queueFirstPaintSnapshot({ color: '#112233', image: 'url(blob:old)' });
            vi.resetModules();
            const newerTab = await import('../scripts/domains/backgrounds/first-paint-snapshot.js');
            newerTab.queueFirstPaintSnapshot({ type: 'color', color: '#abcdef' });
            for (const task of idleTasks.reverse()) task();
            await vi.runAllTimersAsync();
            expect(JSON.parse(localStorage.getItem('aura:firstPaintSnapshot')).color).toBe('#abcdef');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('persists the live filters when they change before a queued snapshot is written', async () => {
        const rootStyle = document.documentElement.style;
        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        try {
            backgroundApplyMethods._emitBackgroundApplied.call(
                { settings: { blur: 0, brightness: 100, overlay: 0 } },
                { type: 'color', color: '#aabbcc' }
            );
            backgroundSystem.applyRuntimeValues({ blur: 12, brightness: 83, overlay: 36 });
            await vi.runAllTimersAsync();

            expect(JSON.parse(localStorage.getItem('aura:firstPaintSnapshot'))).toMatchObject({
                color: '#aabbcc',
                blur: 12,
                brightness: 0.83,
                overlay: 0.36
            });
        } finally {
            rootStyle.removeProperty('--bg-blur');
            rootStyle.removeProperty('--bg-brightness');
            rootStyle.removeProperty('--bg-overlay');
        }
    });
});

describe('newtab first paint markup', () => {
    it('body does not use inline background styles overriding persisted first-paint color', async () => {
        const filePath = path.join(process.cwd(), 'newtab.html');
        const html = await fs.readFile(filePath, 'utf8');
        const bodyTag = html.match(/<body\b[^>]*>/i)?.[0] ?? '';

        expect(bodyTag).not.toMatch(/\bstyle\s*=\s*["'][^"']*\bbackground(?:-color)?\s*:/i);
    });

    it('declares packaged favicon links for Safari tab sidebar rendering', async () => {
        const filePath = path.join(process.cwd(), 'newtab.html');
        const html = await fs.readFile(filePath, 'utf8');

        expect(html).toMatch(/<link[^>]+rel=["']icon["'][^>]+href=["']assets\/icons\/icon16\.png["']/i);
        expect(html).toMatch(/<link[^>]+rel=["']icon["'][^>]+href=["']assets\/icons\/icon48\.png["']/i);
        expect(html).toMatch(/<link[^>]+rel=["']apple-touch-icon["'][^>]+href=["']assets\/icons\/icon128\.png["']/i);
    });

    it('references icon assets that exist in the packaged extension bundle', async () => {
        const filePath = path.join(process.cwd(), 'newtab.html');
        const html = await fs.readFile(filePath, 'utf8');
        const hrefs = Array.from(
            html.matchAll(/<link[^>]+href=["']([^"']+)["'][^>]*>/gi),
            (match) => match[1]
        ).filter((href) => href.startsWith('assets/icons/'));

        expect(hrefs).toEqual(expect.arrayContaining([
            'assets/icons/icon16.png',
            'assets/icons/icon48.png',
            'assets/icons/icon128.png'
        ]));

        await Promise.all(
            hrefs.map(async (href) => {
                await expect(fs.access(path.join(process.cwd(), href))).resolves.toBeUndefined();
            })
        );
    });
});
