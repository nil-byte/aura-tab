/**
 * Store magnify scale (Dock) settings tests
 *
 * Root-cause coverage:
 * - storage onChanged must propagate quicklinksMagnifyScale into store.settings.magnifyScale
 * - must emit settingsChanged so Dock can re-apply runtime behavior (e.g. magnify-off)
 */

import { describe, it, expect, vi } from 'vitest';
import { setStorageData, triggerStorageChange } from './setup.js';

async function freshStore() {
    vi.resetModules();
    const mod = await import('../../scripts/domains/quicklinks/store.js');
    return mod.store;
}

function seedMinimalQuicklinks() {
    setStorageData({
        quicklinksDockPins: [],
        quicklinksItems: []
    }, 'sync');
}

describe('Store magnify scale settings', () => {
    it.each([
        {
            storageKey: 'quicklinksMagnifyScale',
            settingKey: 'magnifyScale',
            oldValue: 50,
            newValue: 0,
            mutationValue: 99
        },
        {
            storageKey: 'quicklinksShowBackdrop',
            settingKey: 'showBackdrop',
            oldValue: true,
            newValue: false,
            mutationValue: true
        }
    ])(
        'storage onChanged should update $settingKey and emit settingsChanged',
        async ({ storageKey, settingKey, oldValue, newValue, mutationValue }) => {
            seedMinimalQuicklinks();
            const store = await freshStore();
            await store.init();

            const events = [];
            store.subscribe((event, data) => {
                events.push({ event, data });
            });

            triggerStorageChange({
                [storageKey]: { oldValue, newValue }
            }, 'sync');

            const last = events.filter(e => e.event === 'settingsChanged').at(-1);
            expect(last).toBeTruthy();
            expect(last.data[settingKey]).toBe(newValue);
            expect(store.settings[settingKey]).toBe(newValue);

            last.data[settingKey] = mutationValue;
            expect(store.settings[settingKey]).toBe(newValue);

            store.destroy?.();
        }
    );
});
