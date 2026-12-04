import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { registerHistorySearchWorker } from '../scripts/platform/browser-services.js';
import { IS_SAFARI } from '../scripts/platform/target.js';

const historyMessage = { type: 'aura:history:search', text: 'guide' };

describe.runIf(!IS_SAFARI)('history search worker', () => {
    async function withWorker(check) {
        const history = chrome.history;
        const permissions = chrome.permissions;
        const search = vi.fn(async () =>
            Array.from({ length: 8 }, (_, index) => ({
                url: `https://example.test/guide/${index}`,
                title: 'Guide',
                visitCount: 3
            }))
        );
        chrome.history = { search };
        chrome.permissions = { contains: vi.fn(async () => true) };
        try {
            registerHistorySearchWorker();
            const listener = chrome.runtime.onMessage.addListener.mock.lastCall[0];
            const sender = {
                id: chrome.runtime.id,
                url: chrome.runtime.getURL('newtab.html'),
                frameId: 0
            };
            const request = (overrides) =>
                new Promise((resolve) => {
                    listener(historyMessage, { ...sender, ...overrides }, resolve);
                });
            await check(request, search);
        } finally {
            chrome.permissions = permissions;
            chrome.history = history;
        }
    }

    it.each([
        { id: undefined },
        { url: undefined },
        { url: 'https://example.test/' },
        { frameId: 1 },
        { tab: { incognito: true } }
    ])('rejects an ineligible sender before reading history (%j)', async (overrides) => {
        await withWorker(async (request, search) => {
            expect(await request(overrides)).toMatchObject({ ok: false });
            expect(search).not.toHaveBeenCalled();
        });
    });

    it('withholds a pending result if history access is withdrawn', async () => {
        await withWorker(async (request, search) => {
            search.mockImplementationOnce(async () => {
                chrome.permissions.contains.mockResolvedValue(false);
                return [{ title: 'Guide', url: 'https://example.test/guide' }];
            });
            expect(await request({})).toMatchObject({ ok: false });
            expect(search).toHaveBeenCalledOnce();
        });
    });

    it('returns only the six display rows to the new tab', async () => {
        await withWorker(async (request, search) => {
            const response = await request({});
            expect(search).toHaveBeenCalledOnce();
            expect(response.ok).toBe(true);
            expect(response.items).toEqual(
                Array.from({ length: 6 }, (_, i) => ({
                    url: `https://example.test/guide/${i}`,
                    title: 'Guide'
                }))
            );
        });
    });
});

describe('search permission declarations', () => {
    it('declares history only as a Chrome optional permission', () => {
        const manifest = JSON.parse(
            readFileSync(IS_SAFARI ? 'manifest.safari.json' : 'manifest.json')
        );
        expect(manifest.permissions).not.toContain('history');
        expect((manifest.optional_permissions || []).includes('history')).toBe(!IS_SAFARI);
    });

    it('keeps playground mock permissions scoped and signals local consent removal', async () => {
        const context = {
            URL,
            queueMicrotask,
            location: { href: 'https://example.test/' },
            sessionStorage
        };
        runInNewContext(readFileSync('tools/playground/extension-shim.js', 'utf8'), context);
        const { permissions, storage } = context.chrome;
        const mixed = { permissions: ['history', 'tabs'] };
        expect(await permissions.request(mixed)).toBe(false);
        expect(await permissions.contains({ permissions: ['history'] })).toBe(false);
        expect(await permissions.request({ permissions: ['history'] })).toBe(true);
        expect(await permissions.contains(mixed)).toBe(false);
        await storage.local.set({ searchOnlineSuggestionsEnabled: true });
        const changed = vi.fn();
        storage.onChanged.addListener(changed);
        await storage.local.clear();
        expect(changed).toHaveBeenCalledWith(
            {
                searchOnlineSuggestionsEnabled: { oldValue: true }
            },
            'local'
        );
    });
});
