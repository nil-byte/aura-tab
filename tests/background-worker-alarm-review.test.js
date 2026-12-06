import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    get: vi.fn(),
    last: vi.fn(),
    create: vi.fn(),
    clear: vi.fn(),
    listen: vi.fn(),
    message: vi.fn()
}));
vi.mock('../scripts/platform/browser-services.js', () => ({
    browserServices: {
        runtime: {
            addInstalledListener: vi.fn(),
            addStartupListener: vi.fn(),
            sendMessage: mocks.message
        },
        alarms: { addListener: mocks.listen, clear: mocks.clear, create: mocks.create },
        storage: { addChangeListener: vi.fn(), local: { get: mocks.last } },
        capabilities: { offscreenFavicon: false },
        action: { addClickListener: vi.fn() }
    },
    registerHistorySearchWorker: vi.fn()
}));
vi.mock('../scripts/platform/settings-contract.js', () => ({
    getSyncSettings: mocks.get,
    createBackgroundSettingsDefaults: vi.fn()
}));
vi.mock('../scripts/domains/backgrounds/prewarm-pool.js', () => ({
    REFILL_PREWARM_POOL_MESSAGE: 'refillPrewarmPool',
    refillPrewarmPool: vi.fn(),
    getStoredDisplayTargetWidth: vi.fn()
}));

afterEach(() => vi.useRealTimers());

it('rearms for the remaining minutes after a successful manual wallpaper change', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T11:00:00Z'));
    mocks.get.mockResolvedValue({ backgroundSettings: { type: 'unsplash', frequency: 'hour' } });
    mocks.last.mockResolvedValue({ lastBackgroundChange: '2026-12-06T10:05:00Z' });
    await import('../background-worker.js');
    await mocks.listen.mock.calls[0][0]({ name: 'refreshBackground' });
    expect(mocks.create).toHaveBeenCalledWith('refreshBackground', {
        delayInMinutes: 5,
        periodInMinutes: 60
    });
    expect(mocks.message).not.toHaveBeenCalled();
});
