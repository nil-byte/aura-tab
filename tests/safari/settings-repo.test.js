import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStorageData, resetMocks, setStorageData } from '../setup.js';
import { SYNC_DOC_KEYS } from '../../scripts/platform/storage-model.js';

function seedSyncDocs({
    appSettings = {},
    cloudConfig = {},
    quicklinksLayout = {}
} = {}) {
    setStorageData({
        [SYNC_DOC_KEYS.appSettings]: appSettings,
        [SYNC_DOC_KEYS.cloudConfig]: cloudConfig,
        [SYNC_DOC_KEYS.quicklinksLayout]: quicklinksLayout
    }, 'sync');
}

describe('settings-repo', () => {
    beforeEach(() => {
        resetMocks();
    });

    it('patchBackgroundSettings should return normalized nested objects', async () => {
        seedSyncDocs({
            appSettings: {
                backgroundSettings: {
                    type: 'files'
                }
            }
        });

        const { patchBackgroundSettings } = await import('../../scripts/platform/settings-repo.js');
        const settings = await patchBackgroundSettings(null);

        expect(settings.type).toBe('files');
        expect(settings.texture).toEqual({
            type: 'none',
            opacity: 10,
            size: 30,
            color: '#ffffff'
        });
        expect(settings.apiKeys).toEqual({
            unsplash: '',
            pixabay: '',
            pexels: ''
        });
    });

    it('patchBackgroundSettings should deep-merge texture and apiKeys', async () => {
        seedSyncDocs({
            appSettings: {
                backgroundSettings: {
                    type: 'unsplash',
                    frequency: 'hour',
                    texture: { type: 'grid', opacity: 10 }
                }
            },
            cloudConfig: {
                apiKeys: { unsplash: 'u1', pixabay: 'p1' }
            }
        });

        const { patchBackgroundSettings } = await import('../../scripts/platform/settings-repo.js');
        await patchBackgroundSettings({
            frequency: 'day',
            texture: { opacity: 35 },
            apiKeys: { unsplash: 'u2' }
        });

        const next = await patchBackgroundSettings(null);
        expect(next.type).toBe('unsplash');
        expect(next.frequency).toBe('day');
        expect(next.texture).toEqual({
            type: 'grid',
            opacity: 35,
            size: 30,
            color: '#ffffff'
        });
        expect(next.apiKeys).toEqual({ unsplash: 'u2', pixabay: 'p1', pexels: '' });
        expect(chrome.storage.sync.set).toHaveBeenCalledTimes(1);
    });

    it('patchBackgroundSettings should preserve concurrent independent patches', async () => {
        seedSyncDocs({
            appSettings: {
                backgroundSettings: {
                    type: 'files',
                    overlay: 0,
                    blur: 0,
                    texture: { type: 'none' },
                    apiKeys: {}
                }
            }
        });

        const { patchBackgroundSettings } = await import('../../scripts/platform/settings-repo.js');
        await Promise.all([
            patchBackgroundSettings({ overlay: 25 }),
            patchBackgroundSettings({ blur: 8 })
        ]);

        const persisted = getStorageData('sync').backgroundSettings;
        expect(persisted.overlay).toBe(25);
        expect(persisted.blur).toBe(8);
    });

    it('patchBackgroundSettings should ignore non-object patch', async () => {
        seedSyncDocs({
            appSettings: {
                backgroundSettings: { type: 'color', color: '#112233' }
            }
        });

        const { patchBackgroundSettings } = await import('../../scripts/platform/settings-repo.js');
        const result = await patchBackgroundSettings(null);

        expect(result.type).toBe('color');
        expect(chrome.storage.sync.set).toHaveBeenCalledTimes(0);
    });

    it('patchBackgroundSettings should surface storage errors', async () => {
        const err = new Error('quota');
        const originalSet = chrome.storage.sync.set;
        chrome.storage.sync.set = vi.fn(async () => {
            throw err;
        });

        const { patchBackgroundSettings } = await import('../../scripts/platform/settings-repo.js');
        await expect(patchBackgroundSettings({ overlay: 20 })).rejects.toThrow('quota');
        chrome.storage.sync.set = originalSet;
    });

    it('patchSyncSettings should surface storage write errors', async () => {
        const originalSet = chrome.storage.sync.set;
        chrome.storage.sync.set = vi.fn(async () => {
            throw new Error('QUOTA_BYTES exceeded');
        });

        const { patchSyncSettings } = await import('../../scripts/platform/settings-repo.js');
        await expect(patchSyncSettings({ showSeconds: true })).rejects.toThrow('QUOTA_BYTES exceeded');
        chrome.storage.sync.set = originalSet;
    });

    it('patchSyncSettings should update non-background keys', async () => {
        seedSyncDocs({
            appSettings: {
                showSeconds: false,
                uiTheme: 'light'
            }
        });

        const { patchSyncSettings } = await import('../../scripts/platform/settings-repo.js');
        const result = await patchSyncSettings({ showSeconds: true, uiTheme: 'dark' });

        expect(result.ok).toBe(true);
        expect(result.updates).toEqual({
            showSeconds: true,
            uiTheme: 'dark'
        });
        expect(chrome.storage.sync.set).toHaveBeenCalledTimes(1);
        const persisted = chrome.storage.sync._data?.[SYNC_DOC_KEYS.appSettings] || chrome.storage.sync._data?.['sync.appSettings.v1'];
        expect(persisted.showSeconds).toBe(true);
        expect(persisted.uiTheme).toBe('dark');
    });

    it('patchSyncSettings should ignore unmanaged keys', async () => {
        setStorageData({
            unmanagedSettingsDoc: {
                style: 'medium',
                dockCount: 6
            }
        }, 'sync');

        const { patchSyncSettings } = await import('../../scripts/platform/settings-repo.js');
        const result = await patchSyncSettings({
            unmanagedSettingsDoc: {
                dockCount: 8
            }
        });

        expect(result).toEqual({ ok: true, updates: {} });
        expect(chrome.storage.sync._data.unmanagedSettingsDoc).toEqual({
            style: 'medium',
            dockCount: 6
        });
        expect(chrome.storage.sync.set).not.toHaveBeenCalled();
    });

});
