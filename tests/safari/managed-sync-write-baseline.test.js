import { describe, expect, it } from 'vitest';
import { browserServices } from '../../scripts/platform/browser-services.js';
import {
    SYNC_DOC_KEYS,
    createBackgroundSettingsDefaults,
    getDefaultSyncDocs
} from '../../scripts/platform/storage-model.js';

const { appSettings, cloudConfig, quicklinksLayout } = SYNC_DOC_KEYS;
const defaults = getDefaultSyncDocs();
const raw = chrome.storage.sync;
const sync = browserServices.storage.sync;

describe('Safari managed sync write baseline', () => {
    it('materializes an explicitly patched default app setting without writing peer docs', async () => {
        raw._data[quicklinksLayout] = { dockCount: 5 };
        await sync.set({ showSeconds: defaults[appSettings].showSeconds });
        expect(raw.set).toHaveBeenCalledTimes(1);
        const [updates] = raw.set.mock.calls[0];
        expect(Object.keys(updates)).toEqual([appSettings]);
        expect(updates[appSettings].showSeconds).toBe(defaults[appSettings].showSeconds);
        expect(raw._data[quicklinksLayout]).toEqual({ dockCount: 5 });
        expect(Object.hasOwn(raw._data, cloudConfig)).toBe(false);
    });

    it('materializes both missing background documents but stops writing once they match', async () => {
        const patch = { backgroundSettings: createBackgroundSettingsDefaults() };
        await sync.set(patch);
        expect(raw.set).toHaveBeenCalledTimes(1);
        const [updates] = raw.set.mock.calls[0];
        expect(Object.keys(updates).sort()).toEqual([appSettings, cloudConfig].sort());
        expect(updates[cloudConfig]).toEqual(defaults[cloudConfig]);
        raw.set.mockClear();
        await sync.set(patch);
        expect(raw.set).not.toHaveBeenCalled();
    });

    it('does not normalize or write an existing app doc when its requested value is already equal', async () => {
        raw._data[appSettings] = { showSeconds: true };
        raw._data[quicklinksLayout] = { dockCount: 5 };
        await sync.set({ showSeconds: true });
        expect(raw.set).not.toHaveBeenCalled();
        expect(raw._data[appSettings]).toEqual({ showSeconds: true });
    });
});
