import { afterEach, expect, it, vi } from 'vitest';
import { BACKGROUND_SYNC_METHODS as sync } from '../scripts/domains/backgrounds/controller-sync.js';

afterEach(() => vi.restoreAllMocks());

it('does not paint an older hidden-tab update while a newer local wallpaper is hydrating', async () => {
    let hidden = true;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
        hidden ? 'hidden' : 'visible'
    );
    const older = { id: 'older' };
    const newer = { id: 'newer', file: {} };
    let finishHydrate;
    const system = {
        ...sync,
        initialized: true,
        settings: { type: 'files', frequency: 'never' },
        _instanceId: 'this-tab',
        _storageApplyGeneration: 0,
        _getEffectiveFrequency: () => 'never',
        _getApplyOptions: () => ({}),
        _loadMutex: { acquire: async () => {}, release: () => {} },
        _applyBackgroundInternal: vi.fn(),
        _hydrateStoredBackground: vi.fn((stored) =>
            stored === newer
                ? new Promise((resolve) => {
                      finishHydrate = resolve;
                  })
                : Promise.resolve(stored)
        )
    };
    system.initVisibilityListener();
    try {
        await system._handleLocalStorageChange({ currentBackground: { newValue: older } });
        const update = system._handleLocalStorageChange({ currentBackground: { newValue: newer } });
        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        expect(system._applyBackgroundInternal).not.toHaveBeenCalled();
        finishHydrate(newer);
        await update;
        expect(system._applyBackgroundInternal).toHaveBeenCalledExactlyOnceWith(newer, {});
    } finally {
        document.removeEventListener('visibilitychange', system._visibilityHandler);
    }
});
