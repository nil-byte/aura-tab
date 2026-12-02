import { isPlainObject } from '../shared/text.js';
import { browserServices } from './browser-services.js';
import { createBackgroundSettingsDefaults } from './settings-contract.js';
import { isManagedSyncKey } from './storage-model.js';
import { IS_SAFARI } from './target.js';

// Chrome historically merged background patches onto whatever was stored ({} when absent).
function backgroundSettingsReadDefault() {
    return IS_SAFARI ? createBackgroundSettingsDefaults() : {};
}

function mergeOneLevel(current, patch, nestedKeys = []) {
    const base = isPlainObject(current) ? current : {};
    const next = isPlainObject(patch) ? { ...base, ...patch } : { ...base };
    for (const key of nestedKeys) {
        next[key] = {
            ...(isPlainObject(base[key]) ? base[key] : {}),
            ...(isPlainObject(patch?.[key]) ? patch[key] : {})
        };
    }
    return next;
}

let settingsWriteQueue = Promise.resolve();

function enqueueSettingsWrite(task) {
    const run = () => {
        const locks = globalThis.navigator?.locks;
        if (locks?.request) {
            return locks.request('aura-tab:settings', { mode: 'exclusive' }, task);
        }
        return task();
    };
    const result = settingsWriteQueue.then(run, run);
    settingsWriteQueue = result.catch(() => {});
    return result;
}

export async function patchBackgroundSettings(patch) {
    if (!isPlainObject(patch)) {
        const { backgroundSettings = {} } = await browserServices.storage.sync.get({
            backgroundSettings: backgroundSettingsReadDefault()
        });
        const current = mergeOneLevel(backgroundSettings, null, ['texture', 'apiKeys']);
        return current;
    }

    return enqueueSettingsWrite(async () => {
        const { backgroundSettings = {} } = await browserServices.storage.sync.get({
            backgroundSettings: backgroundSettingsReadDefault()
        });
        const current = mergeOneLevel(backgroundSettings, null, ['texture', 'apiKeys']);
        const next = mergeOneLevel(current, patch, ['texture', 'apiKeys']);
        await browserServices.storage.sync.set({ backgroundSettings: next });
        return next;
    });
}

export async function patchSyncSettings(patch) {
    if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
        return { ok: true, updates: {} };
    }

    // Safari only persists keys its sharded documents know about; Chrome stores every key as-is.
    const keys = Object.keys(patch).filter((key) => !IS_SAFARI || isManagedSyncKey(key));
    if (keys.length === 0) {
        return { ok: true, updates: {} };
    }

    return enqueueSettingsWrite(async () => {
        const defaults = Object.fromEntries(keys.map((key) => [key, undefined]));
        const current = await browserServices.storage.sync.get(defaults);
        const updates = {};

        for (const key of keys) {
            updates[key] = isPlainObject(patch[key])
                ? mergeOneLevel(
                      current?.[key],
                      patch[key],
                      key === 'backgroundSettings' ? ['texture', 'apiKeys'] : []
                  )
                : patch[key];
        }

        await browserServices.storage.sync.set(updates);
        return { ok: true, updates };
    });
}
