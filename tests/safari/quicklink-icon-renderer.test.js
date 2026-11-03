import { beforeEach, describe, expect, it, vi } from 'vitest';

const setImageSrcWithFallbackMock = vi.fn();

vi.mock('../../scripts/shared/favicon.js', () => ({
    buildIconCacheKey: (url, customIconUrl = '') => `${url}|${customIconUrl}`,
    getFaviconUrlCandidates: (url) => [`${new URL(url).origin}/favicon.ico`],
    setImageSrcWithFallback: setImageSrcWithFallbackMock
}));

describe('quicklink icon renderer', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        setImageSrcWithFallbackMock.mockClear();
    });

    it('starts one favicon load when creating an image icon', async () => {
        const { createIconElement } = await import('../../scripts/domains/quicklinks/icon-renderer.js');
        const icon = createIconElement({ title: 'Example', url: 'https://example.com/page' }, 'quicklink');

        expect(setImageSrcWithFallbackMock).toHaveBeenCalledTimes(1);
        expect(icon.querySelectorAll('img')).toHaveLength(1);
    });

    it('starts one favicon load when updating an image icon', async () => {
        const { updateItemIcon } = await import('../../scripts/domains/quicklinks/icon-renderer.js');
        const itemElement = document.createElement('div');
        itemElement.innerHTML = '<div class="quicklink-icon"></div>';

        updateItemIcon(itemElement, { title: 'Example', url: 'https://example.com/page' }, 'quicklink');

        expect(setImageSrcWithFallbackMock).toHaveBeenCalledTimes(1);
        expect(itemElement.querySelectorAll('.quicklink-icon img')).toHaveLength(1);
    });
});
