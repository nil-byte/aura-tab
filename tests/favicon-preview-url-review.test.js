import { afterEach, expect, it, vi } from 'vitest';
import { browserServices } from '../scripts/platform/browser-services.js';
import { initQuickLinks } from '../scripts/domains/quicklinks/index.js';
import { buildIconCacheKey, setImageSrcWithFallback } from '../scripts/shared/favicon.js';

const blob = new Blob(['a cached image from normal use'], { type: 'image/png' });
const mocks = vi.hoisted(() => ({
    get: vi.fn(),
    set: vi.fn(async () => true),
    discover: vi.fn()
}));
vi.mock('../scripts/platform/icon-fetch-bridge.js', () => ({
    discoverIconViaBackground: mocks.discover
}));
vi.mock('../scripts/platform/icon-cache.js', () => ({
    iconCache: {
        init: vi.fn(async () => {}),
        subscribeToStore: vi.fn(),
        isInNegativeCache: () => false,
        get: mocks.get,
        set: mocks.set,
        removeFromNegativeCache: vi.fn(),
        isStale: () => false
    }
}));
vi.mock('../scripts/domains/quicklinks/store.js', () => ({ store: { init: async () => {} } }));
vi.mock('../scripts/domains/quicklinks/dock.js', () => ({ dock: { init: () => {} } }));
vi.mock('../scripts/domains/quicklinks/launchpad.js', () => ({
    launchpad: { init: async () => {} }
}));
vi.mock('../scripts/domains/quicklinks/context-menu.js', () => ({
    contextMenu: { init: () => {} }
}));

afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

it('keeps a shared URL alive when a preview is rebuilt while the dock still uses it', async () => {
    mocks.get.mockResolvedValue({ blob });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shared-icon');
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const pageUrl = 'https://example.test/';
    const dock = document.createElement('img');
    setImageSrcWithFallback(dock, [pageUrl + 'favicon.png'], undefined, {
        cacheKey: buildIconCacheKey(pageUrl)
    });
    await vi.waitFor(() => expect(dock.src).toBe('blob:shared-icon'));

    document.body.innerHTML =
        '<div id="quicklinkDialogOverlay"><input id="quicklinkUrlInput" value="https://example.test/"><input id="quicklinkTagsInput"><div id="quicklinkIconMode"></div><input id="quicklinkIconTextInput"><button id="quicklinkColorWell"></button><input id="quicklinkCustomColorInput"><div id="quicklinkPreviewIcon"></div></div>';
    await initQuickLinks();
    const input = document.getElementById('quicklinkUrlInput');
    const preview = document.getElementById('quicklinkPreviewIcon');
    input.dispatchEvent(new Event('blur'));
    await vi.waitFor(() => expect(preview.firstElementChild.src).toBe(dock.src));
    const previous = preview.firstElementChild;
    input.dispatchEvent(new Event('blur'));
    await vi.waitFor(() => expect(preview.firstElementChild.src).toBe(dock.src));
    expect(preview.firstElementChild).not.toBe(previous);
    expect(create).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();
});

it.skipIf(!browserServices.capabilities.offscreenFavicon)(
    'does not cache a discovered Blob when the actual image element reports an error',
    async () => {
        mocks.get.mockResolvedValue(null);
        mocks.discover.mockResolvedValue({
            blob: blob.slice(),
            meta: { sourceUrl: 'https://example.test/declared.png' }
        });
        const fallback = 'https://example.test/favicon.png';
        const image = document.createElement('img');
        const onResolved = vi.fn();
        setImageSrcWithFallback(image, [fallback], undefined, {
            cacheKey: 'review-discovered-image',
            pageUrl: 'https://example.test/',
            onResolved
        });
        await vi.waitFor(() => expect(image.src).toMatch(/^blob:/));
        expect(mocks.set).not.toHaveBeenCalled();
        expect(onResolved).not.toHaveBeenCalled();
        image.dispatchEvent(new Event('error'));
        expect(image.src).toBe(fallback);
        expect(mocks.set).not.toHaveBeenCalled();
        expect(onResolved).not.toHaveBeenCalled();
    }
);
