import { afterEach, expect, it, vi } from 'vitest';
import { blobUrlManager } from '../scripts/domains/backgrounds/blob-url-manager.js';
import { releasePreloadedUrls } from '../scripts/domains/backgrounds/background-apply.js';

afterEach(() => {
    blobUrlManager.releaseAll();
    vi.restoreAllMocks();
});

it('drops exhausted preload scopes without revoking the next visible wallpaper', () => {
    let nextId = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:wallpaper-${++nextId}`);
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const image = new Blob(['test image']);
    const visible = blobUrlManager.create(image, 'visible');
    for (const id of ['first', 'second', 'third']) {
        const full = blobUrlManager.create(image, id);
        const small = blobUrlManager.create(image, id);
        releasePreloadedUrls({ urls: { full, small } });
    }

    expect(revoke).toHaveBeenCalledTimes(6);
    expect(revoke).not.toHaveBeenCalledWith(visible);
    expect(blobUrlManager.size).toBe(1);
    expect([...blobUrlManager._scopeUrls.keys()]).toEqual(['visible']);
});
