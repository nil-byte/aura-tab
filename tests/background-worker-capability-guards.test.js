import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    syncGet: vi.fn(),
    syncSet: vi.fn(async () => {}),
    restoreToolbarIcon: vi.fn(async () => {})
}));

vi.mock('../scripts/platform/toolbar-icon-service.js', () => ({
    restoreToolbarIcon: mocks.restoreToolbarIcon
}));

async function loadWorker({ withStartup = false, withAlarms = false } = {}) {
    vi.resetModules();

    const listeners = {
        onInstalled: null,
        onStartup: null,
        onAlarm: null
    };

    global.chrome = {
        storage: {
            sync: {
                get: mocks.syncGet,
                set: mocks.syncSet
            },
            onChanged: {
                addListener: vi.fn()
            }
        },
        runtime: {
            onInstalled: {
                addListener: vi.fn((fn) => {
                    listeners.onInstalled = fn;
                })
            },
            ...(withStartup ? {
                onStartup: {
                    addListener: vi.fn((fn) => {
                        listeners.onStartup = fn;
                    })
                }
            } : {}),
            onMessage: {
                addListener: vi.fn(),
                removeListener: vi.fn()
            },
            getManifest: vi.fn(() => ({ version: '3.0.0' })),
            sendMessage: vi.fn(async () => {})
        },
        ...(withAlarms ? {
            alarms: {
                clear: vi.fn(async () => true),
                create: vi.fn(),
                onAlarm: {
                    addListener: vi.fn((fn) => {
                        listeners.onAlarm = fn;
                    })
                }
            }
        } : {})
    };
    global.browser = global.chrome;

    await expect(import('../background-worker.js')).resolves.toBeDefined();
    return listeners;
}

describe('background worker capability guards', () => {
    beforeEach(() => {
        mocks.syncGet.mockReset();
        mocks.syncSet.mockReset();
        mocks.syncSet.mockResolvedValue(undefined);
        mocks.restoreToolbarIcon.mockReset();
        mocks.restoreToolbarIcon.mockResolvedValue(undefined);
    });

    it('bootstraps without optional startup and alarms APIs', async () => {
        mocks.syncGet.mockResolvedValue({ backgroundSettings: undefined });

        const listeners = await loadWorker({
            withStartup: false,
            withAlarms: false
        });

        expect(typeof listeners.onInstalled).toBe('function');
        expect(listeners.onStartup).toBeNull();
        expect(listeners.onAlarm).toBeNull();

        await expect(listeners.onInstalled({ reason: 'install' })).resolves.toBeUndefined();
    });
});
