import { afterEach, expect, it, vi } from 'vitest';

const page = 'https://example.test/';
const image = 'https://example.test/logo.png';
const response = (body, type) => new Response(body, { headers: { 'content-type': type } });

async function setup({ contexts = async () => [{}], send, close, create } = {}) {
    vi.resetModules();
    let listener;
    const runtime = {
        id: 'test',
        getURL: (path) => 'chrome-extension://test/' + path.replace(/^\//, ''),
        getContexts: contexts,
        onMessage: { addListener: (fn) => (listener = fn) },
        sendMessage: vi.fn(send || (async () => ({ candidates: [], manifests: [] })))
    };
    const offscreen = {
        createDocument: vi.fn(create || (async () => {})),
        closeDocument: vi.fn(close || (async () => {}))
    };
    vi.stubGlobal('chrome', { ...globalThis.chrome, runtime, offscreen });
    const { registerFaviconWorker } = await import('../scripts/platform/favicon-worker.js');
    registerFaviconWorker();
    return {
        runtime,
        offscreen,
        request: (type, url) => new Promise((resolve) => listener({ type, url }, {}, resolve))
    };
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('does not store a raster whose dimensions are readable but which fails decoding', async () => {
    const png = Uint8Array.from(
        atob(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGxkAAAAASUVORK5CYII='
        ),
        (c) => c.charCodeAt(0)
    );
    const bitmap = vi.fn(async () => {
        throw new Error('Image decode failed');
    });
    vi.stubGlobal('createImageBitmap', bitmap);
    const { request } = await setup({
        send: async ({ type }) =>
            type === 'faviconOffscreenParsePage'
                ? { candidates: [{ url: image, sourceKind: 'html-icon', sizeHint: 128 }] }
                : { valid: false }
    });
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url) => {
            if (url === page) return response('<head></head>', 'text/html');
            if (url === image) return response(png, 'image/png');
            return new Response(null, { status: 404 });
        })
    );
    expect((await request('discoverIcon', page)).success).toBe(false);
    expect(bitmap).toHaveBeenCalled();
});

it('limits manifest requests per page and preserves ordinary fallback', async () => {
    const manifests = Array.from({ length: 7 }, (_, i) => page + i + '.webmanifest');
    const { request } = await setup({ send: async () => ({ candidates: [], manifests }) });
    const fetch = vi.fn(async (url) =>
        url === page
            ? response('<head></head>', 'text/html')
            : manifests.includes(url)
              ? response('{"icons":[]}', 'application/manifest+json')
              : new Response(null, { status: 404 })
    );
    vi.stubGlobal('fetch', fetch);
    expect((await request('discoverIcon', page)).success).toBe(false);
    const requested = fetch.mock.calls.map(([url]) => url).filter((url) => manifests.includes(url));
    expect(requested).toEqual(manifests.slice(0, 3));
});

it('cancels an image download when its streamed body goes over budget', async () => {
    const { request } = await setup();
    const cancel = vi.fn();
    vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
            response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array(300 * 1024));
                        controller.enqueue(new Uint8Array(300 * 1024));
                        controller.enqueue(new Uint8Array(1024));
                        controller.close();
                    },
                    cancel
                }),
                'image/png'
            )
        )
    );
    expect((await request('fetchIcon', image)).success).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
});

it('waits for the idle closing document before sending the next request', async () => {
    vi.useFakeTimers();
    let open = true;
    let finishClose;
    const close = () =>
        new Promise((resolve) => {
            finishClose = () => {
                open = false;
                resolve();
            };
        });
    const { request, runtime, offscreen } = await setup({
        contexts: async () => (open ? [{}] : []),
        close,
        create: async () => {
            open = true;
        }
    });
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url) =>
            url === page || url === page + 'next'
                ? response('<head></head>', 'text/html')
                : new Response(null, { status: 404 })
        )
    );
    await request('discoverIcon', page);
    await vi.advanceTimersByTimeAsync(30000);
    expect(offscreen.closeDocument).toHaveBeenCalledOnce();
    const next = request('discoverIcon', page + 'next');
    await vi.advanceTimersByTimeAsync(0);
    const sentWhileClosing = runtime.sendMessage.mock.calls.length;
    finishClose();
    await next;
    expect(sentWhileClosing).toBe(1);
    expect(offscreen.createDocument).toHaveBeenCalledOnce();
});

it('reuses an existing offscreen document on Chrome versions without getContexts', async () => {
    const { runtime, request, offscreen } = await setup();
    delete runtime.getContexts;
    vi.stubGlobal('clients', {
        matchAll: vi.fn(async () => [{ url: runtime.getURL('favicon-offscreen.html') }])
    });
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url) =>
            url === page
                ? response('<head></head>', 'text/html')
                : new Response(null, { status: 404 })
        )
    );
    await request('discoverIcon', page);
    expect(offscreen.createDocument).not.toHaveBeenCalled();
    expect(runtime.sendMessage).toHaveBeenCalledOnce();
});

it('keeps a good candidate when a sibling cannot reach offscreen after a retry', async () => {
    const svg = page + 'alternate.svg';
    const bitmap = { width: 128, height: 128, close: vi.fn() };
    vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => bitmap)
    );
    const { request, runtime } = await setup({
        send: async ({ type }) => {
            if (type === 'faviconOffscreenInspectImage') throw new Error('Document disconnected');
            return {
                candidates: [
                    { url: svg, sourceKind: 'html-icon', sizeHint: 512 },
                    { url: image, sourceKind: 'html-icon', sizeHint: 128 }
                ]
            };
        }
    });
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url) => {
            if (url === page) return response('<head></head>', 'text/html');
            if (url === svg)
                return response('<svg xmlns="http://www.w3.org/2000/svg"/>', 'image/svg+xml');
            if (url === image) return response('normal mocked image bytes', 'image/png');
            return new Response(null, { status: 404 });
        })
    );
    await expect(request('discoverIcon', page)).resolves.toMatchObject({
        success: true,
        meta: { sourceUrl: image }
    });
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(
        runtime.sendMessage.mock.calls.filter(
            ([message]) => message.type === 'faviconOffscreenInspectImage'
        )
    ).toHaveLength(2);
});
