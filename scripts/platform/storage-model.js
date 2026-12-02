import { isPlainObject } from '../shared/text.js';
import { DEFAULT_SETTINGS as BACKGROUND_DEFAULT_SETTINGS } from '../domains/backgrounds/defaults.js';
import { IS_SAFARI } from './target.js';
import { SHORTCUT_DEFAULTS, SHORTCUT_SETTING_KEYS } from './shortcut-manager.js';

export const SYNC_DOC_KEYS = Object.freeze({
    appSettings: 'sync.appSettings.v1',
    cloudConfig: 'sync.cloudConfig.v1',
    quicklinksLayout: 'sync.quicklinks.layout.v1',
    quicklinksEntitiesPrefix: 'sync.quicklinks.entities.v1.',
    favoritesRemotePrefix: 'sync.favorites.remote.v1.'
});

export const LOCAL_DOC_KEYS = Object.freeze({
    deviceState: 'local.deviceState.v1',
    localMediaState: 'local.localMediaState.v1',
    transientQueues: 'local.transientQueues.v1'
});

export const SYNC_SHARDS = Object.freeze({
    quicklinksEntities: 8,
    favoritesRemote: 4
});

export const SYNC_BUDGET = Object.freeze({
    warningBytesPerKey: 6 * 1024,
    maxBytesPerKey: 7680,
    warningBytesTotal: 64 * 1024,
    maxBytesTotal: 80 * 1024
});

function cloneJsonish(value) {
    if (Array.isArray(value)) {
        return value.map((item) => cloneJsonish(item));
    }
    if (isPlainObject(value)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, cloneJsonish(item)])
        );
    }
    return value;
}

function createBackgroundSettingsWithoutApiKeys(overrides = {}) {
    const next = isPlainObject(overrides) ? overrides : {};
    const texture = isPlainObject(next.texture) ? next.texture : {};
    return {
        ...cloneJsonish(BACKGROUND_DEFAULT_SETTINGS),
        ...next,
        texture: {
            ...(BACKGROUND_DEFAULT_SETTINGS.texture || {}),
            ...texture
        }
    };
}

export function createBackgroundSettingsDefaults(overrides = {}) {
    const next = createBackgroundSettingsWithoutApiKeys(overrides);
    const apiKeys = isPlainObject(overrides.apiKeys) ? overrides.apiKeys : {};
    next.apiKeys = {
        ...(BACKGROUND_DEFAULT_SETTINGS.apiKeys || {}),
        ...apiKeys
    };
    return next;
}

// Untouched settings fall back to these defaults, so they must stay what each platform shipped with:
// the Safari build launched with a dark, seconds-on, new-tab-search setup; Chrome kept the original defaults.
export const APP_SETTINGS_DEFAULTS = Object.freeze({
    clockFormat: '24',
    dateFormat: 'en',
    showSeconds: IS_SAFARI,
    preferredSearchEngine: 'default',
    searchOpenInNewTab: IS_SAFARI,
    searchActive: false,
    showSettingsBtn: true,
    showSearchBtn: true,
    launchpadShowNames: true,
    [SHORTCUT_SETTING_KEYS.focusSearch]: SHORTCUT_DEFAULTS[SHORTCUT_SETTING_KEYS.focusSearch],
    [SHORTCUT_SETTING_KEYS.openLaunchpad]: SHORTCUT_DEFAULTS[SHORTCUT_SETTING_KEYS.openLaunchpad],
    macSettingsDismissOnOutsideClick: IS_SAFARI,
    uiTheme: IS_SAFARI ? 'dark' : 'light',
    interfaceLanguage: 'auto',
    backgroundSettings: Object.freeze(createBackgroundSettingsWithoutApiKeys())
});

export const CLOUD_CONFIG_DEFAULTS = Object.freeze({
    apiKeys: Object.freeze({
        ...(BACKGROUND_DEFAULT_SETTINGS.apiKeys || {})
    }),
    webdav: Object.freeze({
        baseUrl: '',
        remoteDir: 'AuraTabBackups',
        username: '',
        password: ''
    })
});

const QUICKLINKS_LAYOUT_DEFAULTS = Object.freeze({
    enabled: true,
    style: 'medium',
    newTab: true,
    dockCount: 15,
    magnifyScale: 50,
    showBackdrop: false,
    launchpadGridColumns: 6,
    launchpadGridRows: 4,
    items: ['__SYSTEM_PHOTOS__', '__SYSTEM_SETTINGS__'],
    dockPins: [],
    tags: []
});

const DEVICE_STATE_DEFAULTS = Object.freeze({
    lastBackgroundColor: null,
    currentBackground: null,
    lastBackgroundChange: null,
    assetsHealthCheckLastRun: null
});

const LOCAL_MEDIA_STATE_DEFAULTS = Object.freeze({
    backgroundFiles: {},
    libraryItems: {},
    libraryItemsWriteId: null
});

const TRANSIENT_QUEUES_DEFAULTS = Object.freeze({
    libraryDownloadQueueV1: {}
});

export function getQuicklinksEntityShardKey(index) {
    return `${SYNC_DOC_KEYS.quicklinksEntitiesPrefix}${index}`;
}

export function getFavoritesRemoteShardKey(index) {
    return `${SYNC_DOC_KEYS.favoritesRemotePrefix}${index}`;
}

export function buildFavoritesRemoteShardDocs(items = {}) {
    const docs = Object.fromEntries(
        Array.from({ length: SYNC_SHARDS.favoritesRemote }, (_, index) => [
            getFavoritesRemoteShardKey(index),
            {}
        ])
    );
    for (const [id, item] of Object.entries(items || {})) {
        if (typeof id !== 'string' || !id) continue;
        const shardIndex = stableShardIndex(id, SYNC_SHARDS.favoritesRemote);
        docs[getFavoritesRemoteShardKey(shardIndex)][id] = cloneJsonish(item);
    }
    return docs;
}

export function readFavoritesRemoteItems(rawDocs = {}) {
    const items = {};
    for (let index = 0; index < SYNC_SHARDS.favoritesRemote; index++) {
        const shard = rawDocs[getFavoritesRemoteShardKey(index)];
        if (!isPlainObject(shard)) continue;
        for (const [id, item] of Object.entries(shard)) {
            if (typeof id === 'string' && id) {
                items[id] = cloneJsonish(item);
            }
        }
    }
    return items;
}

export function splitLibraryItemsByKind(items = {}) {
    const remoteItems = {};
    const localItems = {};
    for (const [id, item] of Object.entries(items || {})) {
        if (!isPlainObject(item) || typeof id !== 'string' || !id) continue;
        if (item.kind === 'remote') {
            remoteItems[id] = cloneJsonish(item);
            continue;
        }
        if (item.kind === 'local') {
            localItems[id] = cloneJsonish(item);
        }
    }
    return { remoteItems, localItems };
}

export function mergeLibraryItems(localItems = {}, remoteItems = {}) {
    return {
        ...cloneJsonish(remoteItems),
        ...cloneJsonish(localItems)
    };
}

export function stableShardIndex(id, shardCount) {
    const safe = String(id || '');
    let hash = 2166136261;
    for (let i = 0; i < safe.length; i++) {
        hash ^= safe.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return Math.abs(hash >>> 0) % shardCount;
}

export function getDefaultSyncDocs() {
    return {
        [SYNC_DOC_KEYS.appSettings]: cloneJsonish(APP_SETTINGS_DEFAULTS),
        [SYNC_DOC_KEYS.cloudConfig]: cloneJsonish(CLOUD_CONFIG_DEFAULTS),
        [SYNC_DOC_KEYS.quicklinksLayout]: cloneJsonish(QUICKLINKS_LAYOUT_DEFAULTS),
        ...Object.fromEntries(
            Array.from({ length: SYNC_SHARDS.quicklinksEntities }, (_, index) => [
                getQuicklinksEntityShardKey(index),
                {}
            ])
        ),
        ...Object.fromEntries(
            Array.from({ length: SYNC_SHARDS.favoritesRemote }, (_, index) => [
                getFavoritesRemoteShardKey(index),
                {}
            ])
        )
    };
}

export function getDefaultLocalDocs() {
    return {
        [LOCAL_DOC_KEYS.deviceState]: cloneJsonish(DEVICE_STATE_DEFAULTS),
        [LOCAL_DOC_KEYS.localMediaState]: cloneJsonish(LOCAL_MEDIA_STATE_DEFAULTS),
        [LOCAL_DOC_KEYS.transientQueues]: cloneJsonish(TRANSIENT_QUEUES_DEFAULTS)
    };
}

export function normalizeAppSettings(value) {
    const next = isPlainObject(value) ? value : {};
    const backgroundSettings = createBackgroundSettingsWithoutApiKeys(next.backgroundSettings);
    return {
        ...cloneJsonish(APP_SETTINGS_DEFAULTS),
        ...next,
        backgroundSettings
    };
}

export function normalizeCloudConfig(value) {
    const next = isPlainObject(value) ? value : {};
    const apiKeys = isPlainObject(next.apiKeys) ? next.apiKeys : {};
    const webdav = isPlainObject(next.webdav) ? next.webdav : {};
    return {
        ...cloneJsonish(CLOUD_CONFIG_DEFAULTS),
        ...next,
        apiKeys: {
            ...(CLOUD_CONFIG_DEFAULTS.apiKeys || {}),
            ...apiKeys
        },
        webdav: {
            ...(CLOUD_CONFIG_DEFAULTS.webdav || {}),
            ...webdav
        }
    };
}

function normalizeQuicklinksLayout(value) {
    const next = isPlainObject(value) ? value : {};
    return {
        ...cloneJsonish(QUICKLINKS_LAYOUT_DEFAULTS),
        ...next,
        items: Array.isArray(next.items)
            ? next.items.filter((item) => typeof item === 'string' && item)
            : cloneJsonish(QUICKLINKS_LAYOUT_DEFAULTS.items),
        dockPins: Array.isArray(next.dockPins)
            ? next.dockPins.filter((item) => typeof item === 'string' && item)
            : [],
        tags: Array.isArray(next.tags)
            ? next.tags.filter((item) => typeof item === 'string' && item)
            : []
    };
}

function normalizeDeviceState(value) {
    const next = isPlainObject(value) ? value : {};
    const normalized = cloneJsonish(DEVICE_STATE_DEFAULTS);
    for (const key of Object.keys(DEVICE_STATE_DEFAULTS)) {
        if (Object.hasOwn(next, key)) {
            normalized[key] = cloneJsonish(next[key]);
        }
    }
    return normalized;
}

export function normalizeLocalMediaState(value) {
    const next = isPlainObject(value) ? value : {};
    return {
        backgroundFiles: isPlainObject(next.backgroundFiles) ? next.backgroundFiles : {},
        libraryItems: isPlainObject(next.libraryItems) ? next.libraryItems : {},
        libraryItemsWriteId: Object.hasOwn(next, 'libraryItemsWriteId')
            ? cloneJsonish(next.libraryItemsWriteId)
            : LOCAL_MEDIA_STATE_DEFAULTS.libraryItemsWriteId
    };
}

export function normalizeTransientQueues(value) {
    const next = isPlainObject(value) ? value : {};
    return {
        libraryDownloadQueueV1: isPlainObject(next.libraryDownloadQueueV1)
            ? next.libraryDownloadQueueV1
            : {}
    };
}

export function composeBackgroundSettings(appSettings, cloudConfig) {
    return {
        ...createBackgroundSettingsWithoutApiKeys(appSettings?.backgroundSettings),
        apiKeys: {
            ...(BACKGROUND_DEFAULT_SETTINGS.apiKeys || {}),
            ...(cloudConfig?.apiKeys || {})
        }
    };
}

export function buildVirtualSyncSnapshot(rawDocs = {}) {
    const appSettings = normalizeAppSettings(rawDocs[SYNC_DOC_KEYS.appSettings]);
    const cloudConfig = normalizeCloudConfig(rawDocs[SYNC_DOC_KEYS.cloudConfig]);
    const quicklinksLayout = normalizeQuicklinksLayout(rawDocs[SYNC_DOC_KEYS.quicklinksLayout]);

    return {
        ...cloneJsonish(appSettings),
        backgroundSettings: composeBackgroundSettings(appSettings, cloudConfig),
        quicklinksEnabled: quicklinksLayout.enabled,
        quicklinksStyle: quicklinksLayout.style,
        quicklinksNewTab: quicklinksLayout.newTab,
        quicklinksDockCount: quicklinksLayout.dockCount,
        quicklinksMagnifyScale: quicklinksLayout.magnifyScale,
        quicklinksShowBackdrop: quicklinksLayout.showBackdrop,
        launchpadGridColumns: quicklinksLayout.launchpadGridColumns,
        launchpadGridRows: quicklinksLayout.launchpadGridRows,
        quicklinksItems: cloneJsonish(quicklinksLayout.items),
        quicklinksDockPins: cloneJsonish(quicklinksLayout.dockPins),
        quicklinksTags: cloneJsonish(quicklinksLayout.tags),
        webdavConfig: cloneJsonish(cloudConfig.webdav)
    };
}

export function buildVirtualLocalSnapshot(rawDocs = {}) {
    const deviceState = normalizeDeviceState(rawDocs[LOCAL_DOC_KEYS.deviceState]);
    const localMediaState = normalizeLocalMediaState(rawDocs[LOCAL_DOC_KEYS.localMediaState]);
    const transientQueues = normalizeTransientQueues(rawDocs[LOCAL_DOC_KEYS.transientQueues]);

    return {
        currentBackground: cloneJsonish(deviceState.currentBackground),
        lastBackgroundChange: deviceState.lastBackgroundChange,
        lastBackgroundColor: deviceState.lastBackgroundColor,
        backgroundFiles: cloneJsonish(localMediaState.backgroundFiles),
        libraryItems: cloneJsonish(localMediaState.libraryItems),
        libraryItemsWriteId: localMediaState.libraryItemsWriteId,
        libraryDownloadQueueV1: cloneJsonish(transientQueues.libraryDownloadQueueV1),
        assetsHealthCheckLastRun: deviceState.assetsHealthCheckLastRun
    };
}

export function isManagedSyncKey(key) {
    return [
        ...Object.keys(APP_SETTINGS_DEFAULTS),
        'backgroundSettings',
        'webdavConfig',
        'quicklinksEnabled',
        'quicklinksStyle',
        'quicklinksNewTab',
        'quicklinksDockCount',
        'quicklinksMagnifyScale',
        'quicklinksShowBackdrop',
        'launchpadGridColumns',
        'launchpadGridRows',
        'quicklinksItems',
        'quicklinksDockPins',
        'quicklinksTags'
    ].includes(key);
}

export function isManagedLocalKey(key) {
    return [
        'currentBackground',
        'lastBackgroundChange',
        'lastBackgroundColor',
        'backgroundFiles',
        'libraryItems',
        'libraryItemsWriteId',
        'libraryDownloadQueueV1',
        'assetsHealthCheckLastRun'
    ].includes(key);
}

export function applyLegacySyncPatch(rawDocs, patch) {
    const nextDocs = {
        ...getDefaultSyncDocs(),
        ...cloneJsonish(rawDocs)
    };
    let appSettings = normalizeAppSettings(nextDocs[SYNC_DOC_KEYS.appSettings]);
    let cloudConfig = normalizeCloudConfig(nextDocs[SYNC_DOC_KEYS.cloudConfig]);
    const quicklinksLayout = normalizeQuicklinksLayout(nextDocs[SYNC_DOC_KEYS.quicklinksLayout]);

    for (const [key, value] of Object.entries(patch || {})) {
        if (key === 'backgroundSettings') {
            const backgroundSettings = createBackgroundSettingsDefaults(value);
            appSettings = normalizeAppSettings({
                ...appSettings,
                backgroundSettings: {
                    ...backgroundSettings,
                    apiKeys: undefined
                }
            });
            cloudConfig = normalizeCloudConfig({
                ...cloudConfig,
                apiKeys: backgroundSettings.apiKeys || {}
            });
            continue;
        }

        if (key === 'webdavConfig') {
            cloudConfig = normalizeCloudConfig({
                ...cloudConfig,
                webdav: value
            });
            continue;
        }

        if (Object.hasOwn(APP_SETTINGS_DEFAULTS, key)) {
            appSettings[key] = cloneJsonish(value);
            continue;
        }

        switch (key) {
            case 'quicklinksEnabled':
                quicklinksLayout.enabled = Boolean(value);
                break;
            case 'quicklinksStyle':
                quicklinksLayout.style = value;
                break;
            case 'quicklinksNewTab':
                quicklinksLayout.newTab = Boolean(value);
                break;
            case 'quicklinksDockCount':
                quicklinksLayout.dockCount = value;
                break;
            case 'quicklinksMagnifyScale':
                quicklinksLayout.magnifyScale = value;
                break;
            case 'quicklinksShowBackdrop':
                quicklinksLayout.showBackdrop = Boolean(value);
                break;
            case 'launchpadGridColumns':
                quicklinksLayout.launchpadGridColumns = value;
                break;
            case 'launchpadGridRows':
                quicklinksLayout.launchpadGridRows = value;
                break;
            case 'quicklinksItems':
                quicklinksLayout.items = Array.isArray(value) ? value : [];
                break;
            case 'quicklinksDockPins':
                quicklinksLayout.dockPins = Array.isArray(value) ? value : [];
                break;
            case 'quicklinksTags':
                quicklinksLayout.tags = Array.isArray(value) ? value : [];
                break;
            default:
                break;
        }
    }

    nextDocs[SYNC_DOC_KEYS.appSettings] = normalizeAppSettings(appSettings);
    nextDocs[SYNC_DOC_KEYS.cloudConfig] = normalizeCloudConfig(cloudConfig);
    nextDocs[SYNC_DOC_KEYS.quicklinksLayout] = normalizeQuicklinksLayout(quicklinksLayout);
    return nextDocs;
}

export function applyLegacyLocalPatch(rawDocs, patch) {
    const nextDocs = {
        ...getDefaultLocalDocs(),
        ...cloneJsonish(rawDocs)
    };
    const deviceState = normalizeDeviceState(nextDocs[LOCAL_DOC_KEYS.deviceState]);
    const localMediaState = normalizeLocalMediaState(nextDocs[LOCAL_DOC_KEYS.localMediaState]);
    const transientQueues = normalizeTransientQueues(nextDocs[LOCAL_DOC_KEYS.transientQueues]);
    const passthrough = {};

    for (const [key, value] of Object.entries(patch || {})) {
        switch (key) {
            case 'currentBackground':
            case 'lastBackgroundChange':
            case 'lastBackgroundColor':
            case 'assetsHealthCheckLastRun':
                deviceState[key] = cloneJsonish(value);
                break;
            case 'backgroundFiles':
            case 'libraryItems':
            case 'libraryItemsWriteId':
                localMediaState[key] = cloneJsonish(value);
                break;
            case 'libraryDownloadQueueV1':
                transientQueues.libraryDownloadQueueV1 = cloneJsonish(value);
                break;
            default:
                passthrough[key] = cloneJsonish(value);
                break;
        }
    }

    nextDocs[LOCAL_DOC_KEYS.deviceState] = normalizeDeviceState(deviceState);
    nextDocs[LOCAL_DOC_KEYS.localMediaState] = normalizeLocalMediaState(localMediaState);
    nextDocs[LOCAL_DOC_KEYS.transientQueues] = normalizeTransientQueues(transientQueues);
    return { docs: nextDocs, passthrough };
}

export function translateSyncDocChange(rawChanges) {
    const relevantKeys = [
        SYNC_DOC_KEYS.appSettings,
        SYNC_DOC_KEYS.cloudConfig,
        SYNC_DOC_KEYS.quicklinksLayout
    ];
    const touched = relevantKeys.some((key) => Object.hasOwn(rawChanges, key));
    if (!touched) return {};

    const oldDocs = {};
    const newDocs = {};
    for (const key of relevantKeys) {
        if (rawChanges[key]) {
            oldDocs[key] = rawChanges[key].oldValue;
            newDocs[key] = rawChanges[key].newValue;
        }
    }
    const oldVirtual = buildVirtualSyncSnapshot(oldDocs);
    const newVirtual = buildVirtualSyncSnapshot(newDocs);
    const out = {};
    const allKeys = new Set([...Object.keys(oldVirtual), ...Object.keys(newVirtual)]);
    for (const key of allKeys) {
        const oldValue = oldVirtual[key];
        const newValue = newVirtual[key];
        if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
        out[key] = { oldValue, newValue };
    }
    return out;
}

export function translateLocalDocChange(rawChanges) {
    const relevantKeys = Object.values(LOCAL_DOC_KEYS);
    const touched = relevantKeys.some((key) => Object.hasOwn(rawChanges, key));
    if (!touched) return {};

    const oldDocs = {};
    const newDocs = {};
    for (const key of relevantKeys) {
        if (rawChanges[key]) {
            oldDocs[key] = rawChanges[key].oldValue;
            newDocs[key] = rawChanges[key].newValue;
        }
    }
    const oldVirtual = buildVirtualLocalSnapshot(oldDocs);
    const newVirtual = buildVirtualLocalSnapshot(newDocs);
    const out = {};
    const allKeys = new Set([...Object.keys(oldVirtual), ...Object.keys(newVirtual)]);
    for (const key of allKeys) {
        const oldValue = oldVirtual[key];
        const newValue = newVirtual[key];
        if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
        out[key] = { oldValue, newValue };
    }
    return out;
}

export function pickRequestedValues(source, request) {
    if (request === null) {
        return cloneJsonish(source);
    }
    if (typeof request === 'string') {
        return { [request]: cloneJsonish(source[request]) };
    }
    if (Array.isArray(request)) {
        return Object.fromEntries(request.map((key) => [key, cloneJsonish(source[key])]));
    }
    const out = {};
    for (const [key, fallback] of Object.entries(request || {})) {
        out[key] =
            typeof source[key] === 'undefined' ? cloneJsonish(fallback) : cloneJsonish(source[key]);
    }
    return out;
}
