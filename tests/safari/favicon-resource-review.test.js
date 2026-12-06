import { afterEach, expect, it, vi } from 'vitest';
import { browserServices } from '../../scripts/platform/browser-services.js';
import { discoverFaviconUrlCandidates } from '../../scripts/shared/favicon.js';

const page = 'https://example.test/';
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('applies the download deadline after response headers arrive', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }), {
        headers: { 'content-type': 'text/html' }
    })));
    let error;
    const result = browserServices.favicon.fetchPage(page).catch((reason) => { error = reason; });
    await vi.advanceTimersByTimeAsync(3000);
    expect(error?.name).toBe('AbortError');
    expect(cancel).toHaveBeenCalledOnce();
    await result;
});

it('only requests the first three unique manifests and keeps declared HTML icons', async () => {
    const manifests = Array.from({ length: 6 }, (_, i) => i + '.webmanifest');
    const html = '<link rel="icon" href="/logo.png">' +
        [manifests[0], ...manifests].map((url) => '<link rel="manifest" href="' + url + '">').join('');
    const fetch = vi.fn(async (url) => url === page
        ? new Response(html, { headers: { 'content-type': 'text/html' } })
        : new Response('{"icons":[]}', { headers: { 'content-type': 'application/manifest+json' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(discoverFaviconUrlCandidates(page)).resolves.toEqual([page + 'logo.png']);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([page, ...manifests.slice(0, 3).map((url) => page + url)]);
});

it('joins normal streamed HTML chunks and enforces the same byte budget across chunks', async () => {
    const encode = (text) => new TextEncoder().encode(text);
    const html = (body) => new Response(body, { headers: { 'content-type': 'text/html' } });
    const fetch = vi.fn()
        .mockResolvedValueOnce(html(new ReadableStream({
            start(controller) {
                controller.enqueue(encode('<head>'));
                controller.enqueue(encode('</head>'));
                controller.close();
            }
        })))
        .mockResolvedValueOnce(html(new ReadableStream({
            start(controller) {
                for (let i = 0; i < 3; i++) controller.enqueue(encode(' '.repeat(200 * 1024)));
                controller.close();
            }
        })));
    vi.stubGlobal('fetch', fetch);
    await expect(browserServices.favicon.fetchPage(page)).resolves.toEqual({ text: '<head></head>', finalUrl: page });
    await expect(browserServices.favicon.fetchPage(page)).rejects.toThrow('favicon_resource_too_large');
});
