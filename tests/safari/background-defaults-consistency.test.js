import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../scripts/domains/backgrounds/defaults.js';
import { SYNC_DOC_KEYS } from '../../scripts/platform/storage-model.js';

const mocks = vi.hoisted(() => ({
    syncGet: vi.fn(),
    syncSet: vi.fn(async () => {})
}));

function expectedInstallDefaults() {
    return {
        ...DEFAULT_SETTINGS,
        texture: { ...(DEFAULT_SETTINGS.texture || {}) },
        apiKeys: { ...(DEFAULT_SETTINGS.apiKeys || {}) }
    };
}

async function loadWorker() {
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
            onStartup: {
                addListener: vi.fn((fn) => {
                    listeners.onStartup = fn;
                })
            },
            onMessage: {
                addListener: vi.fn()
            },
            getManifest: vi.fn(() => ({ version: '3.0.0' })),
            sendMessage: vi.fn(async () => {})
        },
        alarms: {
            clear: vi.fn(async () => true),
            create: vi.fn(),
            onAlarm: {
                addListener: vi.fn((fn) => {
                    listeners.onAlarm = fn;
                })
            }
        }
    };
    global.browser = global.chrome;

    await import('../../background-worker.js');
    return listeners;
}

describe('background-defaults-consistency', () => {
    beforeEach(() => {
        mocks.syncGet.mockReset();
        mocks.syncSet.mockReset();
        mocks.syncSet.mockResolvedValue(undefined);
    });

    it('install seed should use canonical background defaults when sync value is missing', async () => {
        mocks.syncGet.mockResolvedValue({ [SYNC_DOC_KEYS.appSettings]: undefined });

        const listeners = await loadWorker();
        expect(typeof listeners.onInstalled).toBe('function');

        await listeners.onInstalled({ reason: 'install' });

        expect(mocks.syncSet).toHaveBeenCalledTimes(1);
        const call = mocks.syncSet.mock.calls[0][0];
        expect(call[SYNC_DOC_KEYS.appSettings].backgroundSettings).toEqual({
            ...expectedInstallDefaults(),
            apiKeys: undefined
        });
        expect(call[SYNC_DOC_KEYS.cloudConfig].apiKeys).toEqual(
            DEFAULT_SETTINGS.apiKeys
        );
    });

    it('install should not overwrite existing background settings', async () => {
        const existing = {
            type: 'unsplash',
            frequency: 'day',
            texture: { type: 'grid' },
            apiKeys: { unsplash: 'key' }
        };
        mocks.syncGet.mockResolvedValue({
            [SYNC_DOC_KEYS.appSettings]: {
                backgroundSettings: {
                    ...existing,
                    apiKeys: undefined
                }
            }
        });

        const listeners = await loadWorker();
        await listeners.onInstalled({ reason: 'install' });

        expect(mocks.syncSet).not.toHaveBeenCalled();
    });
});
