import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('fetchIconPayloadViaBackground', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    it('uses direct fetch before runtime messaging', async () => {
        const pngBytes = Uint8Array.from([137, 80, 78, 71]);
        global.fetch = vi.fn(async () => new Response(pngBytes, {
            status: 200,
            headers: { 'content-type': 'image/png' }
        }));

        const { fetchIconPayloadViaBackground } = await import('../scripts/platform/icon-fetch-bridge.js');
        const payload = await fetchIconPayloadViaBackground('https://example.com/favicon.png');

        expect(global.fetch).toHaveBeenCalled();
        expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
        expect(payload.contentType).toBe('image/png');
        expect(Array.from(payload.bytes)).toEqual(Array.from(pngBytes));
    });
});
