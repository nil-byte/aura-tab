import { expect, it, vi } from 'vitest';
import { getStorageData, setStorageData } from './setup.js';

function gate() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function stubRendering(system) {
    vi.spyOn(system, '_ensurePlaceholderBackground').mockImplementation(() => {});
    vi.spyOn(system, '_prepareBackgroundForDisplay').mockImplementation(async (bg) => bg);
    vi.spyOn(system, '_applyBackgroundInternal').mockResolvedValue(true);
    vi.spyOn(system, 'preloadNextBackground').mockResolvedValue(undefined);
}

it('a failed live daily provider does not postpone its next retry by persisting fallback as a successful online refresh', async () => {
    try {
        vi.resetModules();
        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        const { unsplashProvider } =
            await import('../scripts/domains/backgrounds/source-remote.js');
        const system = new backgroundSystem.constructor();
        system.settings = {
            ...system.settings,
            type: 'unsplash',
            frequency: 'day',
            apiKeys: { unsplash: 'test-provider-key' }
        };
        const fetch = vi
            .spyOn(unsplashProvider, 'fetchRandom')
            .mockRejectedValue(new TypeError('Failed to fetch'));
        stubRendering(system);
        await system.loadBackground({ phase: 'startup', suppressRecoverableErrors: true });
        expect(fetch).toHaveBeenCalledOnce();
        expect(system.currentBackground?.id).toBe('default');
        expect(getStorageData('local').lastBackgroundChange).toBeUndefined();
    } finally {
        vi.restoreAllMocks();
    }
});

it('revokes a local selection superseded while its production IndexedDB read is still pending', async () => {
    const blocked = gate();
    const fullBlob = new Blob(['full']);
    const smallBlob = new Blob(['small']);
    const read = vi.fn();
    vi.resetModules();
    vi.doMock('../scripts/shared/storage.js', async (original) => ({
        ...(await original()),
        openIdb: async () => ({}),
        idbRequest: async (_db, _store, _mode, work) =>
            work({
                get: async () => {
                    read();
                    if (read.mock.calls.length === 1) await blocked.promise;
                    return { fullBlob, smallBlob };
                }
            })
    }));
    let next = 0;
    const revoked = vi.fn();
    vi.stubGlobal(
        'URL',
        class extends URL {
            static createObjectURL() {
                return 'blob:local-file-' + ++next;
            }
            static revokeObjectURL(value) {
                revoked(value);
            }
        }
    );
    setStorageData(
        { backgroundFiles: { selected: { id: 'selected', selected: true, size: 9 } } },
        'local'
    );
    try {
        const { backgroundSystem } = await import('../scripts/domains/backgrounds/controller.js');
        const system = new backgroundSystem.constructor();
        stubRendering(system);
        const older = system.loadBackground(true);
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        const newer = system.loadBackground(true);
        blocked.resolve();
        await Promise.all([older, newer]);
        expect(read).toHaveBeenCalledTimes(2);
        expect(system.currentBackground?.urls?.full).toBe('blob:local-file-3');
        expect(revoked.mock.calls).toEqual(
            expect.arrayContaining([['blob:local-file-1'], ['blob:local-file-2']])
        );
    } finally {
        blocked.resolve();
        vi.doUnmock('../scripts/shared/storage.js');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});
