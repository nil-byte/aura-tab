import { afterEach, expect, it, vi } from 'vitest';
import '../scripts/boot/first-paint.js';
import { queueFirstPaintSnapshot } from '../scripts/domains/backgrounds/first-paint-snapshot.js';

afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('keeps the cached preview when switching back before another preview can commit', async () => {
    const idleTasks = [];
    vi.stubGlobal('requestIdleCallback', (callback) => idleTasks.push(callback));
    let color;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage: (img) => {
            color = img.color;
        }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(
        () => `data:image/webp;base64,${color}`
    );
    const wallpaper = (id, color) => ({
        background: { id },
        image: `url(https://example.com/${id}.jpg)`,
        color,
        sourceImg: { complete: true, naturalWidth: 10, naturalHeight: 10, color }
    });
    const a = wallpaper('a', '#ffffff');
    const b = wallpaper('b', '#000000');
    queueFirstPaintSnapshot(a);
    await idleTasks.shift()();
    const readSnapshot = () => JSON.parse(localStorage.getItem('aura:firstPaintSnapshot'));
    expect(readSnapshot().color).toBe(a.color);

    queueFirstPaintSnapshot(b);
    queueFirstPaintSnapshot(a);
    expect(idleTasks).toHaveLength(1);
    await idleTasks.shift()();
    expect(readSnapshot().color).toBe(a.color);
});

it('rebuilds a matching preview that the boot reader considers expired', async () => {
    const idleTasks = [];
    vi.stubGlobal('requestIdleCallback', (callback) => idleTasks.push(callback));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/webp;base64,AA');
    const wallpaper = {
        background: { id: 'fixed' },
        image: 'url(https://example.com/fixed.jpg)',
        color: '#ffffff',
        sourceImg: { complete: true, naturalWidth: 10, naturalHeight: 10 }
    };
    queueFirstPaintSnapshot(wallpaper);
    await idleTasks.shift()();
    const api = globalThis.__AURA_FIRST_PAINT__;
    const snapshot = api.readStoredSnapshot();
    expect(snapshot.previewDataUrl).toBeTruthy();
    vi.spyOn(Date, 'now').mockReturnValue(snapshot.ts + 31 * 24 * 60 * 60 * 1000);
    expect(api.readStoredSnapshot()).toBeNull();

    queueFirstPaintSnapshot(wallpaper);
    expect(idleTasks).toHaveLength(1);
    await idleTasks.shift()();
    expect(api.readStoredSnapshot().previewDataUrl).toBeTruthy();
});
