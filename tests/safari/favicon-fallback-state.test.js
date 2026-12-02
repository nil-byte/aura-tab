import { describe, expect, it, vi } from 'vitest';

const fetchPage = vi.fn(async () => ({
    text: '<link rel="icon" href="/icon.png">',
    finalUrl: 'https://example.com/page'
}));
const fetchManifest = vi.fn(async () => ({
    text: '{"icons":[]}',
    finalUrl: 'https://example.com/site.webmanifest'
}));

vi.mock('../../scripts/platform/icon-cache.js', () => ({
    iconCache: {}
}));

vi.mock('../../scripts/platform/browser-services.js', () => ({
    browserServices: {
        capabilities: { offscreenFavicon: false },
        favicon: { fetchPage, fetchManifest }
    }
}));

describe('favicon fallback state', () => {
    it('shows a fallback while Safari discovery is pending and clears it after resolution', async () => {
        const { setImageSrcWithFallback } = await import('../../scripts/shared/favicon.js');
        const img = document.createElement('img');
        const onPending = vi.fn();
        const onResolved = vi.fn();
        const onExhausted = vi.fn();

        setImageSrcWithFallback(img, [], onExhausted, {
            enableCache: false,
            pageUrl: 'https://example.com/page',
            onPending,
            onResolved
        });

        await vi.waitFor(() => {
            expect(img.src).toBe('https://example.com/icon.png');
        });
        expect(onPending).toHaveBeenCalledTimes(1);

        img.onload();

        expect(onResolved).toHaveBeenCalledTimes(1);
        expect(onExhausted).not.toHaveBeenCalled();
    });

    it('discovers the largest non-monochrome icon from a web app manifest', async () => {
        fetchPage.mockResolvedValueOnce({
            text: '<link rel="manifest" href="site.webmanifest">',
            finalUrl: 'https://example.com/redirected/page'
        });
        fetchManifest.mockResolvedValueOnce({
            text: JSON.stringify({
                icons: [
                    { src: 'small.png', sizes: '32x32' },
                    { src: 'large.png', sizes: '192x192', purpose: 'any' },
                    { src: 'mask.svg', sizes: 'any', purpose: 'monochrome' }
                ]
            }),
            finalUrl: 'https://cdn.example.com/app/site.webmanifest'
        });
        const { discoverFaviconUrlCandidates } = await import('../../scripts/shared/favicon.js');

        await expect(discoverFaviconUrlCandidates('https://example.com/page')).resolves.toEqual([
            'https://cdn.example.com/app/large.png',
            'https://cdn.example.com/app/small.png'
        ]);
        expect(fetchManifest).toHaveBeenCalledWith('https://example.com/redirected/site.webmanifest');
    });
});
