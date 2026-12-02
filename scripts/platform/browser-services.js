import { isPlainObject } from '../shared/text.js';
import {
    APP_SETTINGS_DEFAULTS,
    CLOUD_CONFIG_DEFAULTS,
    LOCAL_DOC_KEYS,
    SYNC_DOC_KEYS,
    applyLegacyLocalPatch,
    applyLegacySyncPatch,
    buildFavoritesRemoteShardDocs,
    buildVirtualLocalSnapshot,
    buildVirtualSyncSnapshot,
    composeBackgroundSettings,
    createBackgroundSettingsDefaults,
    getDefaultLocalDocs,
    getDefaultSyncDocs,
    getFavoritesRemoteShardKey,
    isManagedLocalKey,
    isManagedSyncKey,
    mergeLibraryItems,
    normalizeLocalMediaState,
    normalizeTransientQueues,
    pickRequestedValues,
    readFavoritesRemoteItems,
    splitLibraryItemsByKind,
    SYNC_SHARDS,
    translateLocalDocChange,
    translateSyncDocChange
} from './storage-model.js';
import { assertSyncBudget } from './sync-budget.js';
import { fetchWithTimeout } from '../shared/net.js';
import { IS_SAFARI, PLATFORM } from './target.js';

// Safari stores settings as sharded documents behind a legacy-key facade.
// Chrome keeps its original flat key layout, so its storage areas pass through untouched.
const api = (IS_SAFARI
    ? globalThis.browser || globalThis.chrome
    : globalThis.chrome || globalThis.browser) || null;
if (!api) {
    throw new Error('Aura Tab requires a browser extension runtime');
}
const listenerMap = new WeakMap();
const FAVICON_FETCH_TIMEOUT_MS = 3000;
const FAVICON_MAX_RESOURCE_BYTES = 512 * 1024;
const SYNC_MANAGED_DOC_KEYS = Object.freeze([
    SYNC_DOC_KEYS.appSettings,
    SYNC_DOC_KEYS.cloudConfig,
    SYNC_DOC_KEYS.quicklinksLayout
]);
const LOCAL_MANAGED_DOC_KEYS = Object.freeze(Object.values(LOCAL_DOC_KEYS));

async function fetchFaviconResource(url, { accept, contentTypePattern }) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('favicon_resource_invalid_url');
    }

    const response = await fetchWithTimeout(url, {
        credentials: 'omit',
        headers: { Accept: accept }
    }, FAVICON_FETCH_TIMEOUT_MS);
    if (!response.ok) {
        throw new Error(`favicon_resource_fetch_failed:${response.status}`);
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentTypePattern.test(contentType)) {
        throw new Error('favicon_resource_invalid_content_type');
    }

    const declaredSize = Number(response.headers.get('content-length') || 0);
    if (declaredSize > FAVICON_MAX_RESOURCE_BYTES) {
        throw new Error('favicon_resource_too_large');
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > FAVICON_MAX_RESOURCE_BYTES) {
        throw new Error('favicon_resource_too_large');
    }

    return {
        bytes,
        contentType,
        finalUrl: response.url || url
    };
}

function cloneValue(value) {
    if (Array.isArray(value)) return value.map((item) => cloneValue(item));
    if (isPlainObject(value)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, cloneValue(item)])
        );
    }
    return value;
}

async function translateSyncDocChangeWithCurrentDocs(rawSyncArea, rawChanges) {
    const touched = SYNC_MANAGED_DOC_KEYS.some((key) =>
        Object.hasOwn(rawChanges, key)
    );
    if (!touched) return {};
    if (!rawSyncArea) return translateSyncDocChange(rawChanges);

    const defaults = getDefaultSyncDocs();
    const request = Object.fromEntries(
        SYNC_MANAGED_DOC_KEYS.map((key) => [key, defaults[key]])
    );
    const currentRaw = await rawSyncArea.get(request);
    const currentDocs = Object.fromEntries(
        SYNC_MANAGED_DOC_KEYS.map((key) => [
            key,
            currentRaw?.[key] ?? defaults[key]
        ])
    );
    const completeChanges = Object.fromEntries(
        SYNC_MANAGED_DOC_KEYS.map((key) => {
            const change = rawChanges[key];
            if (!change) {
                return [
                    key,
                    {
                        oldValue: currentDocs[key],
                        newValue: currentDocs[key]
                    }
                ];
            }
            return [
                key,
                {
                    oldValue:
                        typeof change.oldValue === 'undefined'
                            ? defaults[key]
                            : change.oldValue,
                    newValue:
                        typeof change.newValue === 'undefined'
                            ? defaults[key]
                            : change.newValue
                }
            ];
        })
    );

    return translateSyncDocChange(completeChanges);
}

async function loadCurrentRemoteFavorites(rawSyncArea) {
    if (!rawSyncArea) {
        return {};
    }
    const syncDefaults = Object.fromEntries(
        Array.from({ length: SYNC_SHARDS.favoritesRemote }, (_, index) => [
            getFavoritesRemoteShardKey(index),
            {}
        ])
    );
    const syncDocs = await rawSyncArea.get(syncDefaults);
    return readFavoritesRemoteItems(syncDocs);
}

function createManagedSyncArea(rawArea) {
    if (!rawArea) return null;

    async function loadManagedDocs() {
        const defaults = getDefaultSyncDocs();
        const rawDocs = await rawArea.get({
            [SYNC_DOC_KEYS.appSettings]: defaults[SYNC_DOC_KEYS.appSettings],
            [SYNC_DOC_KEYS.cloudConfig]: defaults[SYNC_DOC_KEYS.cloudConfig],
            [SYNC_DOC_KEYS.quicklinksLayout]:
                defaults[SYNC_DOC_KEYS.quicklinksLayout]
        });
        return {
            [SYNC_DOC_KEYS.appSettings]:
                rawDocs[SYNC_DOC_KEYS.appSettings] ??
                defaults[SYNC_DOC_KEYS.appSettings],
            [SYNC_DOC_KEYS.cloudConfig]:
                rawDocs[SYNC_DOC_KEYS.cloudConfig] ??
                defaults[SYNC_DOC_KEYS.cloudConfig],
            [SYNC_DOC_KEYS.quicklinksLayout]:
                rawDocs[SYNC_DOC_KEYS.quicklinksLayout] ??
                defaults[SYNC_DOC_KEYS.quicklinksLayout]
        };
    }

    async function get(request) {
        if (request === null) {
            const [rawAll, managedDocs] = await Promise.all([
                rawArea.get(null),
                loadManagedDocs()
            ]);
            const out = { ...rawAll };
            for (const key of SYNC_MANAGED_DOC_KEYS) {
                delete out[key];
            }
            return {
                ...out,
                ...buildVirtualSyncSnapshot(managedDocs)
            };
        }

        const wantedKeys =
            typeof request === 'string'
                ? [request]
                : Array.isArray(request)
                    ? request
                    : Object.keys(request || {});
        const managedKeys = wantedKeys.filter((key) => isManagedSyncKey(key));
        const passthroughKeys = wantedKeys.filter((key) => !isManagedSyncKey(key));

        const tasks = [];
        if (managedKeys.length > 0) {
            tasks.push(
                loadManagedDocs().then((docs) =>
                    pickRequestedValues(
                        buildVirtualSyncSnapshot(docs),
                        typeof request === 'object' && !Array.isArray(request)
                            ? Object.fromEntries(
                                managedKeys.map((key) => [key, request[key]])
                            )
                            : managedKeys.length === 1 &&
                                typeof request === 'string'
                                ? managedKeys[0]
                                : managedKeys
                    )
                )
            );
        }
        if (passthroughKeys.length > 0) {
            const passthroughRequest =
                typeof request === 'string'
                    ? request
                    : Array.isArray(request)
                        ? passthroughKeys
                        : Object.fromEntries(
                            passthroughKeys.map((key) => [key, request[key]])
                        );
            tasks.push(rawArea.get(passthroughRequest));
        }

        const parts = await Promise.all(tasks);
        return Object.assign({}, ...parts);
    }

    async function set(items) {
        const patch = isPlainObject(items) ? items : {};
        const managedPatch = Object.fromEntries(
            Object.entries(patch).filter(([key]) => isManagedSyncKey(key))
        );
        const passthroughPatch = Object.fromEntries(
            Object.entries(patch).filter(([key]) => !isManagedSyncKey(key))
        );

        const updates = { ...passthroughPatch };
        if (Object.keys(managedPatch).length > 0) {
            const currentDocs = await loadManagedDocs();
            const nextDocs = applyLegacySyncPatch(currentDocs, managedPatch);
            updates[SYNC_DOC_KEYS.appSettings] =
                nextDocs[SYNC_DOC_KEYS.appSettings];
            updates[SYNC_DOC_KEYS.cloudConfig] =
                nextDocs[SYNC_DOC_KEYS.cloudConfig];
            updates[SYNC_DOC_KEYS.quicklinksLayout] =
                nextDocs[SYNC_DOC_KEYS.quicklinksLayout];
        }

        if (Object.keys(updates).length === 0) return;
        await assertSyncBudget(rawArea, updates);
        await rawArea.set(updates);
    }

    async function remove(keys) {
        const keyArray = Array.isArray(keys) ? keys : [keys];
        const managedKeys = keyArray.filter((key) => isManagedSyncKey(key));
        const passthroughKeys = keyArray.filter((key) => !isManagedSyncKey(key));

        if (managedKeys.length > 0) {
            const resets = {};
            for (const key of managedKeys) {
                if (key === 'backgroundSettings') {
                    resets[key] = createBackgroundSettingsDefaults();
                    continue;
                }
                if (key === 'webdavConfig') {
                    resets[key] = cloneValue(CLOUD_CONFIG_DEFAULTS.webdav);
                    continue;
                }
                if (Object.hasOwn(APP_SETTINGS_DEFAULTS, key)) {
                    resets[key] = cloneValue(APP_SETTINGS_DEFAULTS[key]);
                    continue;
                }
                resets[key] = buildVirtualSyncSnapshot(
                    getDefaultSyncDocs()
                )[key];
            }
            await set(resets);
        }

        if (passthroughKeys.length > 0) {
            await rawArea.remove(passthroughKeys);
        }
    }

    async function getBytesInUse(keys = null) {
        if (typeof rawArea.getBytesInUse === 'function') {
            return rawArea.getBytesInUse(keys);
        }
        const data = await get(keys);
        const json = JSON.stringify(data);
        return typeof Blob !== 'undefined'
            ? new Blob([json]).size
            : json.length * 2;
    }

    return Object.freeze({
        QUOTA_BYTES: rawArea.QUOTA_BYTES,
        get,
        set,
        remove,
        getBytesInUse,
        clear: rawArea.clear?.bind(rawArea)
    });
}

function createManagedLocalArea(rawArea, rawSyncArea) {
    if (!rawArea) return null;

    async function loadManagedDocs() {
        const defaults = getDefaultLocalDocs();
        const rawDocs = await rawArea.get({
            [LOCAL_DOC_KEYS.deviceState]: defaults[LOCAL_DOC_KEYS.deviceState],
            [LOCAL_DOC_KEYS.localMediaState]:
                defaults[LOCAL_DOC_KEYS.localMediaState],
            [LOCAL_DOC_KEYS.transientQueues]:
                defaults[LOCAL_DOC_KEYS.transientQueues]
        });
        return {
            [LOCAL_DOC_KEYS.deviceState]:
                rawDocs[LOCAL_DOC_KEYS.deviceState] ??
                defaults[LOCAL_DOC_KEYS.deviceState],
            [LOCAL_DOC_KEYS.localMediaState]:
                rawDocs[LOCAL_DOC_KEYS.localMediaState] ??
                defaults[LOCAL_DOC_KEYS.localMediaState],
            [LOCAL_DOC_KEYS.transientQueues]:
                rawDocs[LOCAL_DOC_KEYS.transientQueues] ??
                defaults[LOCAL_DOC_KEYS.transientQueues]
        };
    }

    async function loadMergedLibraryItems(localDocs = null) {
        const docs = localDocs || (await loadManagedDocs());
        const localItems =
            normalizeLocalMediaState(docs[LOCAL_DOC_KEYS.localMediaState])
                .libraryItems || {};
        if (!rawSyncArea) {
            return cloneValue(localItems);
        }
        const syncDefaults = Object.fromEntries(
            Array.from({ length: SYNC_SHARDS.favoritesRemote }, (_, index) => [
                getFavoritesRemoteShardKey(index),
                {}
            ])
        );
        const syncDocs = await rawSyncArea.get(syncDefaults);
        const remoteItems = readFavoritesRemoteItems(syncDocs);
        return mergeLibraryItems(localItems, remoteItems);
    }

    async function get(request) {
        if (request === null) {
            const [rawAll, managedDocs] = await Promise.all([
                rawArea.get(null),
                loadManagedDocs()
            ]);
            const out = { ...rawAll };
            for (const key of LOCAL_MANAGED_DOC_KEYS) {
                delete out[key];
            }
            const virtualSnapshot = buildVirtualLocalSnapshot(managedDocs);
            virtualSnapshot.libraryItems = await loadMergedLibraryItems(
                managedDocs
            );
            return {
                ...out,
                ...virtualSnapshot
            };
        }

        const wantedKeys =
            typeof request === 'string'
                ? [request]
                : Array.isArray(request)
                    ? request
                    : Object.keys(request || {});
        const managedKeys = wantedKeys.filter((key) => isManagedLocalKey(key));
        const passthroughKeys = wantedKeys.filter((key) => !isManagedLocalKey(key));

        const tasks = [];
        if (managedKeys.length > 0) {
            tasks.push(
                (async () => {
                    const docs = await loadManagedDocs();
                    const virtualSnapshot = buildVirtualLocalSnapshot(docs);
                    if (managedKeys.includes('libraryItems')) {
                        virtualSnapshot.libraryItems =
                            await loadMergedLibraryItems(docs);
                    }
                    return pickRequestedValues(
                        virtualSnapshot,
                        typeof request === 'object' && !Array.isArray(request)
                            ? Object.fromEntries(
                                managedKeys.map((key) => [key, request[key]])
                            )
                            : managedKeys.length === 1 &&
                                typeof request === 'string'
                                ? managedKeys[0]
                                : managedKeys
                    );
                })()
            );
        }
        if (passthroughKeys.length > 0) {
            const passthroughRequest =
                typeof request === 'string'
                    ? request
                    : Array.isArray(request)
                        ? passthroughKeys
                        : Object.fromEntries(
                            passthroughKeys.map((key) => [key, request[key]])
                        );
            tasks.push(rawArea.get(passthroughRequest));
        }
        const parts = await Promise.all(tasks);
        return Object.assign({}, ...parts);
    }

    async function set(items) {
        const patch = isPlainObject(items) ? items : {};
        const managedPatch = Object.fromEntries(
            Object.entries(patch).filter(([key]) => isManagedLocalKey(key))
        );
        const passthroughPatch = Object.fromEntries(
            Object.entries(patch).filter(([key]) => !isManagedLocalKey(key))
        );

        const updates = { ...passthroughPatch };
        if (Object.keys(managedPatch).length > 0) {
            const currentDocs = await loadManagedDocs();
            const next = applyLegacyLocalPatch(currentDocs, managedPatch);
            updates[LOCAL_DOC_KEYS.deviceState] = next.docs[LOCAL_DOC_KEYS.deviceState];
            updates[LOCAL_DOC_KEYS.localMediaState] =
                normalizeLocalMediaState(next.docs[LOCAL_DOC_KEYS.localMediaState]);
            updates[LOCAL_DOC_KEYS.transientQueues] =
                normalizeTransientQueues(next.docs[LOCAL_DOC_KEYS.transientQueues]);
            Object.assign(updates, next.passthrough);
        }

        if (Object.keys(updates).length === 0) return;
        await rawArea.set(updates);
    }

    async function remove(keys) {
        const keyArray = Array.isArray(keys) ? keys : [keys];
        const managedKeys = keyArray.filter((key) => isManagedLocalKey(key));
        const passthroughKeys = keyArray.filter((key) => !isManagedLocalKey(key));

        if (managedKeys.length > 0) {
            const defaults = buildVirtualLocalSnapshot(getDefaultLocalDocs());
            const patch = Object.fromEntries(
                managedKeys.map((key) => [key, cloneValue(defaults[key])])
            );
            await set(patch);
        }

        if (passthroughKeys.length > 0) {
            await rawArea.remove(passthroughKeys);
        }
    }

    return Object.freeze({
        get,
        set,
        remove,
        getBytesInUse: rawArea.getBytesInUse?.bind(rawArea),
        clear: rawArea.clear?.bind(rawArea)
    });
}

const storageAreas = Object.freeze(IS_SAFARI
    ? {
        sync: createManagedSyncArea(api.storage?.sync),
        local: createManagedLocalArea(api.storage?.local, api.storage?.sync),
        session: api.storage?.session || null
    }
    : {
        sync: api.storage?.sync || null,
        local: api.storage?.local || null,
        session: api.storage?.session || null
    });

// Features that exist only in the Chrome build. They follow the build target rather than API
// detection so the UI does not shift if an API is temporarily missing.
const capabilities = Object.freeze({
    bookmarks: !IS_SAFARI,
    offscreenFavicon: !IS_SAFARI,
    nativeSearch: !IS_SAFARI && typeof api.search?.query === 'function',
    managedStorage: IS_SAFARI
});

function requireStorageArea(areaName) {
    const area = storageAreas[areaName];
    if (!area) {
        throw new Error(`Aura Tab storage area is unavailable: ${areaName}`);
    }
    return area;
}

function addExtensionListener(event, listener) {
    event?.addListener?.(listener);
    return () => {
        event?.removeListener?.(listener);
    };
}

function openUrl(url, { newTab = false } = {}) {
    if (!url) return;

    if (newTab) {
        window.open(url, '_blank', 'noopener');
        return;
    }

    window.location.assign(url);
}

const DEFAULT_SEARCH_ENGINE_KEY = 'google';

export const browserServices = Object.freeze({
    api,
    platform: PLATFORM,
    capabilities,
    storage: Object.freeze({
        sync: storageAreas.sync,
        local: storageAreas.local,
        session: storageAreas.session,
        get(areaName, defaults) {
            return requireStorageArea(areaName).get(defaults);
        },
        set(areaName, values) {
            return requireStorageArea(areaName).set(values);
        },
        remove(areaName, keys) {
            return requireStorageArea(areaName).remove(keys);
        },
        async readRawBackgroundSettings() {
            if (!IS_SAFARI) {
                const syncData = await requireStorageArea('sync').get('backgroundSettings');
                const value = syncData?.backgroundSettings;
                return { exists: value !== undefined, value };
            }

            const rawSync = api.storage?.sync;
            if (!rawSync) {
                return { exists: false, value: undefined };
            }

            const defaults = getDefaultSyncDocs();
            const syncData = await rawSync.get({
                [SYNC_DOC_KEYS.appSettings]: undefined,
                [SYNC_DOC_KEYS.cloudConfig]: defaults[SYNC_DOC_KEYS.cloudConfig]
            });
            const appSettings = syncData?.[SYNC_DOC_KEYS.appSettings];
            const cloudConfig =
                syncData?.[SYNC_DOC_KEYS.cloudConfig] ??
                defaults[SYNC_DOC_KEYS.cloudConfig];
            const exists = Boolean(
                appSettings &&
                typeof appSettings === 'object' &&
                appSettings.backgroundSettings &&
                typeof appSettings.backgroundSettings === 'object' &&
                !Array.isArray(appSettings.backgroundSettings)
            );
            return {
                exists,
                value: exists ? composeBackgroundSettings(appSettings, cloudConfig) : undefined
            };
        },
        async writeLibraryItems(data, writeId) {
            if (!IS_SAFARI) {
                await requireStorageArea('local').set({
                    libraryItems: data,
                    libraryItemsWriteId: writeId
                });
                return;
            }

            const { remoteItems, localItems } = splitLibraryItemsByKind(data);
            const rawSync = api.storage?.sync;
            if (rawSync) {
                const remoteDocs = buildFavoritesRemoteShardDocs(remoteItems);
                await assertSyncBudget(rawSync, remoteDocs);
                await rawSync.set(remoteDocs);
            }
            await requireStorageArea('local').set({
                libraryItems: localItems,
                libraryItemsWriteId: writeId
            });
        },
        addChangeListener(listener) {
            if (typeof listener !== 'function') {
                return () => {};
            }
            let managedSyncChangeSequence = 0;
            let remoteFavoritesChangeSequence = 0;
            let localLibraryItemsChangeSequence = 0;
            const wrapped = (changes, areaName) => {
                if (!IS_SAFARI) {
                    listener(changes, areaName);
                    return;
                }
                if (areaName === 'sync') {
                    const passthroughChanges = Object.fromEntries(
                        Object.entries(changes).filter(
                            ([key]) =>
                                !SYNC_MANAGED_DOC_KEYS.includes(key) &&
                                !key.startsWith(SYNC_DOC_KEYS.favoritesRemotePrefix)
                        )
                    );
                    const managedTouched = SYNC_MANAGED_DOC_KEYS.some((key) =>
                        Object.hasOwn(changes, key)
                    );

                    if (managedTouched) {
                        const sequence = ++managedSyncChangeSequence;
                        (async () => {
                            const translated = {
                                ...passthroughChanges,
                                ...(await translateSyncDocChangeWithCurrentDocs(
                                    api.storage?.sync,
                                    changes
                                ))
                            };
                            if (sequence !== managedSyncChangeSequence) return;
                            if (Object.keys(translated).length > 0) {
                                listener(translated, areaName);
                            }
                        })().catch((error) => {
                            if (sequence !== managedSyncChangeSequence) return;
                            console.warn(
                                '[browserServices] Failed to translate managed sync change:',
                                error
                            );
                            const translated = {
                                ...passthroughChanges,
                                ...translateSyncDocChange(changes)
                            };
                            if (Object.keys(translated).length > 0) {
                                listener(translated, areaName);
                            }
                        });
                    } else if (Object.keys(passthroughChanges).length > 0) {
                        listener(passthroughChanges, areaName);
                    }
                    const favoritesTouched = Object.keys(changes).some((key) =>
                        key.startsWith(SYNC_DOC_KEYS.favoritesRemotePrefix)
                    );
                    if (favoritesTouched && api.storage?.sync && api.storage?.local) {
                        const sequence = ++remoteFavoritesChangeSequence;
                        (async () => {
                            const syncDefaults = Object.fromEntries(
                                Array.from(
                                    { length: SYNC_SHARDS.favoritesRemote },
                                    (_, index) => [getFavoritesRemoteShardKey(index), {}]
                                )
                            );
                            const localDefaults = getDefaultLocalDocs();
                            const [currentSync, localDocs] = await Promise.all([
                                api.storage.sync.get(syncDefaults),
                                api.storage.local.get({
                                    [LOCAL_DOC_KEYS.localMediaState]:
                                        localDefaults[LOCAL_DOC_KEYS.localMediaState]
                                })
                            ]);
                            const currentLocalItems =
                                normalizeLocalMediaState(
                                    localDocs[LOCAL_DOC_KEYS.localMediaState]
                                ).libraryItems || {};
                            const oldSync = { ...currentSync };
                            for (const [key, change] of Object.entries(changes)) {
                                if (!key.startsWith(SYNC_DOC_KEYS.favoritesRemotePrefix)) continue;
                                oldSync[key] =
                                    typeof change.oldValue === 'undefined'
                                        ? {}
                                        : change.oldValue;
                            }
                            if (sequence !== remoteFavoritesChangeSequence) return;
                            listener(
                                {
                                    libraryItems: {
                                        oldValue: mergeLibraryItems(
                                            currentLocalItems,
                                            readFavoritesRemoteItems(oldSync)
                                        ),
                                        newValue: mergeLibraryItems(
                                            currentLocalItems,
                                            readFavoritesRemoteItems(currentSync)
                                        )
                                    }
                                },
                                'local'
                            );
                        })().catch((error) => {
                            if (sequence !== remoteFavoritesChangeSequence) return;
                            console.warn(
                                '[browserServices] Failed to synthesize libraryItems sync change:',
                                error
                            );
                        });
                    }
                    return;
                }
                if (areaName === 'local') {
                    const translated = {
                        ...Object.fromEntries(
                            Object.entries(changes).filter(
                                ([key]) =>
                                    !LOCAL_MANAGED_DOC_KEYS.includes(key)
                            )
                        ),
                        ...translateLocalDocChange(changes)
                    };
                    if (Object.keys(translated).length > 0) {
                        const libraryItemsChange = translated.libraryItems;
                        if (libraryItemsChange && api.storage?.sync) {
                            const sequence = ++localLibraryItemsChangeSequence;
                            (async () => {
                                const remoteItems = await loadCurrentRemoteFavorites(
                                    api.storage.sync
                                );
                                if (sequence !== localLibraryItemsChangeSequence) return;
                                listener(
                                    {
                                        ...translated,
                                        libraryItems: {
                                            oldValue: mergeLibraryItems(
                                                libraryItemsChange.oldValue,
                                                remoteItems
                                            ),
                                            newValue: mergeLibraryItems(
                                                libraryItemsChange.newValue,
                                                remoteItems
                                            )
                                        }
                                    },
                                    areaName
                                );
                            })().catch((error) => {
                                if (sequence !== localLibraryItemsChangeSequence) return;
                                console.warn(
                                    '[browserServices] Failed to merge remote favorites into local libraryItems change:',
                                    error
                                );
                                listener(translated, areaName);
                            });
                            return;
                        }
                        listener(translated, areaName);
                    }
                    return;
                }
                listener(changes, areaName);
            };
            let wrappers = listenerMap.get(listener);
            if (!wrappers) {
                wrappers = new Set();
                listenerMap.set(listener, wrappers);
            }
            wrappers.add(wrapped);
            const unregister = addExtensionListener(api.storage?.onChanged, wrapped);
            return () => {
                unregister();
                const currentWrappers = listenerMap.get(listener);
                if (!currentWrappers) return;
                currentWrappers.delete(wrapped);
                if (currentWrappers.size === 0) {
                    listenerMap.delete(listener);
                }
            };
        },
        removeChangeListener(listener) {
            const wrappers = listenerMap.get(listener);
            if (wrappers) {
                for (const wrapped of wrappers) {
                    api.storage?.onChanged?.removeListener(wrapped);
                }
                listenerMap.delete(listener);
                return;
            }
            api.storage?.onChanged?.removeListener(listener);
            listenerMap.delete(listener);
        }
    }),
    search: Object.freeze({
        defaultEngineKey: DEFAULT_SEARCH_ENGINE_KEY,
        async execute({ query, engineKey, engineMap, openInNewTab }) {
            const safeQuery = String(query || '').trim();
            if (!safeQuery) return;

            if (engineKey === 'default' && capabilities.nativeSearch) {
                try {
                    await api.search.query({
                        text: safeQuery,
                        disposition: openInNewTab ? 'NEW_TAB' : 'CURRENT_TAB'
                    });
                    return;
                } catch {
                    // Fall through to the Google URL below.
                }
            }

            const requestedKey = engineKey === 'default' ? DEFAULT_SEARCH_ENGINE_KEY : engineKey;
            const engine = engineMap?.[requestedKey] || engineMap?.[DEFAULT_SEARCH_ENGINE_KEY];
            const searchUrl = engine?.searchUrl
                ? `${engine.searchUrl}${encodeURIComponent(safeQuery)}`
                : `https://www.google.com/search?q=${encodeURIComponent(safeQuery)}`;

            openUrl(searchUrl, { newTab: Boolean(openInNewTab) });
        }
    }),
    favicon: Object.freeze({
        async fetchPage(url) {
            const resource = await fetchFaviconResource(url, {
                accept: 'text/html,application/xhtml+xml',
                contentTypePattern: /(?:text\/html|application\/xhtml\+xml)/i
            });
            return {
                text: new TextDecoder().decode(resource.bytes),
                finalUrl: resource.finalUrl
            };
        },
        async fetchManifest(url) {
            const resource = await fetchFaviconResource(url, {
                accept: 'application/manifest+json,application/json',
                contentTypePattern: /(?:application\/manifest\+json|application\/json)/i
            });
            return {
                text: new TextDecoder().decode(resource.bytes),
                finalUrl: resource.finalUrl
            };
        },
        async fetchImage(url) {
            if (capabilities.offscreenFavicon) {
                // Chrome routes image fetches through the service worker proxy (allows chrome://favicon URLs).
                const { fetchIconBlobViaBackground } = await import('./icon-fetch-bridge.js');
                return fetchIconBlobViaBackground(url);
            }
            const resource = await fetchFaviconResource(url, {
                accept: 'image/*',
                contentTypePattern: /^image\//i
            });
            return new Blob([resource.bytes], { type: resource.contentType });
        }
    }),
    runtime: Object.freeze({
        onInstalled: api.runtime?.onInstalled,
        onStartup: api.runtime?.onStartup,
        onMessage: api.runtime?.onMessage,
        addInstalledListener(listener) {
            return addExtensionListener(api.runtime?.onInstalled, listener);
        },
        addStartupListener(listener) {
            return addExtensionListener(api.runtime?.onStartup, listener);
        },
        getUrl(path = '') {
            return api.runtime?.getURL?.(path) || '';
        },
        getManifest() {
            return api.runtime.getManifest?.() || {};
        },
        sendMessage(message) {
            return api.runtime.sendMessage(message);
        },
        reload() {
            return api.runtime.reload();
        }
    }),
    tabs: Object.freeze({
        async create(details) {
            return api.tabs.create(details);
        }
    }),
    bookmarks: Object.freeze({
        async getTree() {
            if (typeof api.bookmarks?.getTree !== 'function') {
                throw new Error('Bookmarks API unavailable');
            }
            return api.bookmarks.getTree();
        }
    }),
    alarms: Object.freeze({
        addListener(listener) {
            return addExtensionListener(api.alarms?.onAlarm, listener);
        },
        removeListener(listener) {
            api.alarms?.onAlarm?.removeListener?.(listener);
        },
        async clear(name) {
            if (typeof api.alarms?.clear !== 'function') return false;
            return api.alarms.clear(name);
        },
        async create(name, info) {
            if (typeof api.alarms?.create !== 'function') return false;
            return api.alarms.create(name, info);
        }
    }),
    action: Object.freeze({
        addClickListener(listener) {
            return addExtensionListener(api.action?.onClicked, listener);
        }
    }),
    i18n: Object.freeze({
        getUILanguage() {
            return api.i18n?.getUILanguage?.();
        },
        getMessage(key, substitutions) {
            return api.i18n?.getMessage?.(key, substitutions);
        }
    }),
    openUrl
});
