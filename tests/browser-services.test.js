import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('browserServices.search.execute', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('opens the configured engine URL in the current tab', async () => {
        const assign = vi.fn();
        delete window.location;
        window.location = { assign };

        const { browserServices } = await import('../scripts/platform/browser-services.js');

        await browserServices.search.execute({
            query: 'safari extension',
            engineKey: 'duckduckgo',
            openInNewTab: false,
            engineMap: {
                google: { searchUrl: 'https://google.com/search?q=' },
                duckduckgo: { searchUrl: 'https://duckduckgo.com/?q=' }
            }
        });

        expect(assign).toHaveBeenCalledWith('https://duckduckgo.com/?q=safari%20extension');
    });

    it('falls back to the default engine when engineKey is default', async () => {
        const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
        const { browserServices } = await import('../scripts/platform/browser-services.js');

        await browserServices.search.execute({
            query: 'aura tab',
            engineKey: 'default',
            openInNewTab: true,
            engineMap: {
                google: { searchUrl: 'https://google.com/search?q=' }
            }
        });

        expect(openSpy).toHaveBeenCalledWith('https://google.com/search?q=aura%20tab', '_blank', 'noopener');
    });
});

