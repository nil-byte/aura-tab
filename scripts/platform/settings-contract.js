import { browserServices } from './browser-services.js';
import {
    APP_SETTINGS_DEFAULTS,
    composeBackgroundSettings,
    createBackgroundSettingsDefaults as createBackgroundDefaultsFromModel,
    normalizeAppSettings,
    normalizeCloudConfig
} from './storage-model.js';
import { IS_SAFARI } from './target.js';

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneShallow(value) {
    if (Array.isArray(value)) return value.slice();
    if (isPlainObject(value)) return { ...value };
    return value;
}

export function createBackgroundSettingsDefaults(overrides = {}) {
    return createBackgroundDefaultsFromModel(overrides);
}

export const SYNC_SETTINGS_DEFAULTS = Object.freeze({
    ...APP_SETTINGS_DEFAULTS,
    backgroundSettings: Object.freeze(createBackgroundSettingsDefaults())
});

function cloneDefaultByKey(key) {
    if (key === 'backgroundSettings') {
        return createBackgroundSettingsDefaults();
    }
    return cloneShallow(SYNC_SETTINGS_DEFAULTS[key]);
}

export function resolveSyncSettingsDefaults(requestedDefaults = {}) {
    if (
        !isPlainObject(requestedDefaults) ||
        Object.keys(requestedDefaults).length === 0
    ) {
        return Object.fromEntries(
            Object.keys(SYNC_SETTINGS_DEFAULTS).map((key) => [
                key,
                cloneDefaultByKey(key)
            ])
        );
    }

    const resolved = {};
    for (const [key, fallback] of Object.entries(requestedDefaults)) {
        if (key === 'backgroundSettings') {
            if (isPlainObject(fallback)) {
                resolved[key] = createBackgroundSettingsDefaults(fallback);
                continue;
            }
            resolved[key] =
                typeof fallback === 'undefined'
                    ? createBackgroundSettingsDefaults()
                    : fallback;
            continue;
        }

        if (typeof fallback !== 'undefined') {
            resolved[key] = cloneShallow(fallback);
            continue;
        }

        if (Object.hasOwn(SYNC_SETTINGS_DEFAULTS, key)) {
            resolved[key] = cloneDefaultByKey(key);
            continue;
        }

        resolved[key] = undefined;
    }
    return resolved;
}

function normalizeResolvedSettings(raw = {}) {
    const appSettings = normalizeAppSettings(raw);
    const cloudConfig = normalizeCloudConfig({ apiKeys: raw?.backgroundSettings?.apiKeys });
    return {
        ...appSettings,
        backgroundSettings: composeBackgroundSettings(appSettings, cloudConfig)
    };
}

export async function getSyncSettings(requestedDefaults = {}) {
    const resolvedDefaults = resolveSyncSettingsDefaults(requestedDefaults);
    const data = await browserServices.storage.sync.get(resolvedDefaults);
    // Safari composes settings from sharded documents; Chrome returns stored keys as-is.
    return IS_SAFARI ? normalizeResolvedSettings(data) : data;
}
