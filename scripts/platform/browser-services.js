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
import { downloadFaviconResource } from '../shared/favicon-resource.js';
import { getOnlineSuggestionQuery, SearchSuggestionError } from './search-suggestions.js';
import { getSearchSuggestionProvider } from './search-settings.js';
import { IS_SAFARI, PLATFORM } from './target.js';

// Safari stores settings as sharded documents behind a legacy-key facade.
// Chrome keeps its original flat key layout, so its storage areas pass through untouched.
const api =
    (IS_SAFARI
        ? globalThis.browser || globalThis.chrome
        : globalThis.chrome || globalThis.browser) || null;
if (!api) {
    throw new Error('Aura Tab requires a browser extension runtime');
}
const listenerMap = new WeakMap();
/** @type {readonly string[]} */
const SYNC_MANAGED_DOC_KEYS = Object.freeze([
    SYNC_DOC_KEYS.appSettings,
    SYNC_DOC_KEYS.cloudConfig,
    SYNC_DOC_KEYS.quicklinksLayout
]);
/** @type {readonly string[]} */
const LOCAL_MANAGED_DOC_KEYS = Object.freeze(Object.values(LOCAL_DOC_KEYS));

function createSafariWriteQueue(lockName) {
    let queue = Promise.resolve();
    return (task) => {
        const run = async () => {
            const locks = globalThis.navigator?.locks;
            if (typeof locks?.request !== 'function') return task();
            let entered = false;
            try {
                return await locks.request(lockName, { mode: 'exclusive' }, () => {
                    entered = true;
                    return task();
                });
            } catch (error) {
                if (entered) throw error;
                return task();
            }
        };
        const result = queue.then(run);
        queue = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    };
}

// Raw writers must share the same lock as the facade's read/modify/write operations.
export const enqueueSafariSyncWrite = createSafariWriteQueue('aura-tab:safari-sync');
export const enqueueSafariLocalWrite = createSafariWriteQueue('aura-tab:safari-local');

async function fetchFaviconResource(url, { accept, contentTypePattern }) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('favicon_resource_invalid_url');
    }

    return downloadFaviconResource(url, { accept, contentTypePattern });
}

function translateIndependentSyncDocChanges(rawChanges) {
    const translated = translateSyncDocChange(rawChanges);
    if (
        !Object.hasOwn(rawChanges, SYNC_DOC_KEYS.appSettings) ||
        !Object.hasOwn(rawChanges, SYNC_DOC_KEYS.cloudConfig)
    ) {
        // Defaults are not an authoritative substitute for the missing half of this setting.
        delete translated.backgroundSettings;
    }
    return translated;
}

async function translateSyncDocChangeWithCurrentDocs(rawSyncArea, rawChanges) {
    const touched = SYNC_MANAGED_DOC_KEYS.some((key) => Object.hasOwn(rawChanges, key));
    if (!touched) return {};
    if (!rawSyncArea) return translateIndependentSyncDocChanges(rawChanges);

    const defaults = getDefaultSyncDocs();
    const request = Object.fromEntries(SYNC_MANAGED_DOC_KEYS.map((key) => [key, defaults[key]]));
    const readCurrent = () => rawSyncArea.get(request);
    const currentRaw = await readCurrent().catch(readCurrent);
    const currentDocs = Object.fromEntries(
        SYNC_MANAGED_DOC_KEYS.map((key) => [key, currentRaw?.[key] ?? defaults[key]])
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
                        typeof change.oldValue === 'undefined' ? defaults[key] : change.oldValue,
                    newValue:
                        typeof change.newValue === 'undefined' ? defaults[key] : change.newValue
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
    let inFlightManagedDocs = null;

    function mutate(task) {
        return enqueueSafariSyncWrite(async () => {
            inFlightManagedDocs = null;
            try {
                return await task();
            } finally {
                inFlightManagedDocs = null;
            }
        });
    }

    async function readManagedDocs() {
        const defaults = getDefaultSyncDocs();
        const requested = Object.fromEntries(
            SYNC_MANAGED_DOC_KEYS.map((key) => [key, defaults[key]])
        );
        const rawDocs = await rawArea.get(requested);
        return Object.fromEntries(
            SYNC_MANAGED_DOC_KEYS.map((key) => [key, rawDocs[key] ?? requested[key]])
        );
    }

    function loadManagedDocs() {
        if (!inFlightManagedDocs) {
            const pending = readManagedDocs().finally(() => {
                if (inFlightManagedDocs === pending) inFlightManagedDocs = null;
            });
            inFlightManagedDocs = pending;
        }
        return inFlightManagedDocs;
    }

    async function get(request) {
        if (request === null) {
            // Keep layout and entity shards in the same raw snapshot.
            const rawAll = await rawArea.get(null);
            const out = { ...rawAll };
            for (const key of SYNC_MANAGED_DOC_KEYS) {
                delete out[key];
            }
            return {
                ...out,
                ...buildVirtualSyncSnapshot(rawAll)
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
                            ? Object.fromEntries(managedKeys.map((key) => [key, request[key]]))
                            : managedKeys.length === 1 && typeof request === 'string'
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
                      : Object.fromEntries(passthroughKeys.map((key) => [key, request[key]]));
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
            const affectedDocs = new Set();
            for (const key of Object.keys(managedPatch)) {
                if (key === 'backgroundSettings') {
                    affectedDocs.add(SYNC_DOC_KEYS.appSettings);
                    affectedDocs.add(SYNC_DOC_KEYS.cloudConfig);
                } else if (key === 'webdavConfig') {
                    affectedDocs.add(SYNC_DOC_KEYS.cloudConfig);
                } else if (Object.hasOwn(APP_SETTINGS_DEFAULTS, key)) {
                    affectedDocs.add(SYNC_DOC_KEYS.appSettings);
                } else {
                    affectedDocs.add(SYNC_DOC_KEYS.quicklinksLayout);
                }
            }
            // A fresh raw read without defaults distinguishes missing documents from
            // existing documents whose normalized content already matches the patch.
            const currentDocs = await rawArea.get([...affectedDocs]);
            const baseline = applyLegacySyncPatch(currentDocs, {});
            const nextDocs = applyLegacySyncPatch(currentDocs, managedPatch);
            for (const key of affectedDocs) {
                if (
                    currentDocs[key] == null ||
                    JSON.stringify(nextDocs[key]) !== JSON.stringify(baseline[key])
                ) {
                    updates[key] = nextDocs[key];
                }
            }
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
                    resets[key] = structuredClone(CLOUD_CONFIG_DEFAULTS.webdav);
                    continue;
                }
                if (Object.hasOwn(APP_SETTINGS_DEFAULTS, key)) {
                    resets[key] = structuredClone(APP_SETTINGS_DEFAULTS[key]);
                    continue;
                }
                resets[key] = buildVirtualSyncSnapshot(getDefaultSyncDocs())[key];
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
        return typeof Blob !== 'undefined' ? new Blob([json]).size : json.length * 2;
    }

    return Object.freeze({
        QUOTA_BYTES: rawArea.QUOTA_BYTES,
        get,
        set: (items) => mutate(() => set(items)),
        remove: (keys) => mutate(() => remove(keys)),
        getBytesInUse,
        clear: typeof rawArea.clear === 'function' ? () => mutate(() => rawArea.clear()) : undefined
    });
}

function createManagedLocalArea(rawArea, rawSyncArea) {
    if (!rawArea) return null;

    async function loadManagedDocs() {
        const defaults = getDefaultLocalDocs();
        const rawDocs = await rawArea.get({
            [LOCAL_DOC_KEYS.deviceState]: defaults[LOCAL_DOC_KEYS.deviceState],
            [LOCAL_DOC_KEYS.localMediaState]: defaults[LOCAL_DOC_KEYS.localMediaState],
            [LOCAL_DOC_KEYS.transientQueues]: defaults[LOCAL_DOC_KEYS.transientQueues]
        });
        return {
            [LOCAL_DOC_KEYS.deviceState]:
                rawDocs[LOCAL_DOC_KEYS.deviceState] ?? defaults[LOCAL_DOC_KEYS.deviceState],
            [LOCAL_DOC_KEYS.localMediaState]:
                rawDocs[LOCAL_DOC_KEYS.localMediaState] ?? defaults[LOCAL_DOC_KEYS.localMediaState],
            [LOCAL_DOC_KEYS.transientQueues]:
                rawDocs[LOCAL_DOC_KEYS.transientQueues] ?? defaults[LOCAL_DOC_KEYS.transientQueues]
        };
    }

    async function loadMergedLibraryItems(localDocs = null) {
        const docs = localDocs || (await loadManagedDocs());
        const localItems =
            normalizeLocalMediaState(docs[LOCAL_DOC_KEYS.localMediaState]).libraryItems || {};
        if (!rawSyncArea) {
            return structuredClone(localItems);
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
            const [rawAll, managedDocs] = await Promise.all([rawArea.get(null), loadManagedDocs()]);
            const out = { ...rawAll };
            for (const key of LOCAL_MANAGED_DOC_KEYS) {
                delete out[key];
            }
            const virtualSnapshot = buildVirtualLocalSnapshot(managedDocs);
            virtualSnapshot.libraryItems = await loadMergedLibraryItems(managedDocs);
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
                        virtualSnapshot.libraryItems = await loadMergedLibraryItems(docs);
                    }
                    return pickRequestedValues(
                        virtualSnapshot,
                        typeof request === 'object' && !Array.isArray(request)
                            ? Object.fromEntries(managedKeys.map((key) => [key, request[key]]))
                            : managedKeys.length === 1 && typeof request === 'string'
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
                      : Object.fromEntries(passthroughKeys.map((key) => [key, request[key]]));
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
            updates[LOCAL_DOC_KEYS.localMediaState] = normalizeLocalMediaState(
                next.docs[LOCAL_DOC_KEYS.localMediaState]
            );
            updates[LOCAL_DOC_KEYS.transientQueues] = normalizeTransientQueues(
                next.docs[LOCAL_DOC_KEYS.transientQueues]
            );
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
                managedKeys.map((key) => [key, structuredClone(defaults[key])])
            );
            await set(patch);
        }

        if (passthroughKeys.length > 0) {
            await rawArea.remove(passthroughKeys);
        }
    }

    return Object.freeze({
        get,
        // Passthrough keys have their own invariants (for example wallpaper
        // request markers and prewarm metadata) and do not read/modify a document.
        set: (items) =>
            Object.keys(isPlainObject(items) ? items : {}).some(isManagedLocalKey)
                ? enqueueSafariLocalWrite(() => set(items))
                : set(items),
        remove: (keys) =>
            (Array.isArray(keys) ? keys : [keys]).some(isManagedLocalKey)
                ? enqueueSafariLocalWrite(() => remove(keys))
                : remove(keys),
        getBytesInUse: rawArea.getBytesInUse?.bind(rawArea),
        clear:
            typeof rawArea.clear === 'function'
                ? () => enqueueSafariLocalWrite(() => rawArea.clear())
                : undefined
    });
}

const storageAreas = Object.freeze(
    IS_SAFARI
        ? {
              sync: createManagedSyncArea(api.storage?.sync),
              local: createManagedLocalArea(api.storage?.local, api.storage?.sync),
              session: api.storage?.session || null
          }
        : {
              sync: api.storage?.sync || null,
              local: api.storage?.local || null,
              session: api.storage?.session || null
          }
);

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

const HISTORY_SEARCH_MESSAGE = 'aura:history:search';
const HISTORY_REMOVED_MESSAGE = 'aura:history:visits-removed';
const DEFAULT_SEARCH_ENGINE_KEY = 'google';
const historyPermission = { permissions: ['history'] };
const getHistoryApi = () =>
    globalThis.chrome?.history || globalThis.browser?.history || api.history || null;
const supportsHistorySearch = () =>
    !IS_SAFARI &&
    !api.extension?.inIncognitoContext &&
    typeof api.permissions?.contains === 'function' &&
    typeof api.permissions?.request === 'function';
const supportsOnlineSuggestions = () => !api.extension?.inIncognitoContext;

function callExtensionAsync(target, methodName, ...args) {
    const fn = target?.[methodName];
    if (typeof fn !== 'function') {
        return Promise.reject(new Error(`Extension API unavailable: ${methodName}`));
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const resolveOnce = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const rejectOnce = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        const done = (value) => {
            const lastError = api.runtime?.lastError;
            if (lastError) {
                rejectOnce(new Error(lastError.message || String(lastError)));
                return;
            }
            resolveOnce(value);
        };
        try {
            const result = fn.call(target, ...args, done);
            if (result && typeof result.then === 'function') {
                result.then(resolveOnce, rejectOnce);
            }
        } catch (error) {
            rejectOnce(error);
        }
    });
}

async function hasHistoryPermission() {
    return (
        typeof api.permissions?.contains === 'function' &&
        (await callExtensionAsync(api.permissions, 'contains', historyPermission)) === true
    );
}

async function hasHistoryAccess() {
    if (!supportsHistorySearch() || !(await hasHistoryPermission())) return false;
    return (
        typeof getHistoryApi()?.search === 'function' ||
        typeof api.runtime?.sendMessage === 'function'
    );
}

async function queryHistoryViaBackground(text) {
    if (typeof api.runtime?.sendMessage !== 'function') {
        throw new Error('History runtime bridge unavailable');
    }
    const response = await api.runtime.sendMessage({
        type: HISTORY_SEARCH_MESSAGE,
        text
    });
    if (!response?.ok || !Array.isArray(response.items)) {
        throw new Error(response?.error || 'History query unavailable');
    }
    return response.items;
}

export function registerHistorySearchWorker() {
    let removalEvent;
    const broadcastRemoval = () => {
        // The page only needs to invalidate displayed results, never the deleted URLs.
        void Promise.resolve()
            .then(() => api.runtime?.sendMessage?.({ type: HISTORY_REMOVED_MESSAGE }))
            .catch(() => {});
    };
    const bindRemovalEvent = () => {
        const event = getHistoryApi()?.onVisitRemoved;
        if (!event || removalEvent === event) return;
        event.addListener(broadcastRemoval);
        removalEvent = event;
    };
    bindRemovalEvent();
    api.permissions?.onAdded?.addListener?.((added) => {
        if (added?.permissions?.includes('history')) bindRemovalEvent();
    });
    api.permissions?.onRemoved?.addListener?.((removed) => {
        if (!removed?.permissions?.includes('history')) return;
        try {
            removalEvent?.removeListener(broadcastRemoval);
        } catch {
            // The namespace can be unavailable after revocation.
        }
        removalEvent = null;
    });

    api.runtime?.onMessage?.addListener?.((message, sender, sendResponse) => {
        if (message?.type !== HISTORY_SEARCH_MESSAGE) return false;
        const runtimeId = api.runtime?.id;
        const page = api.runtime?.getURL?.('newtab.html');
        if (
            !runtimeId ||
            sender?.id !== runtimeId ||
            sender.frameId !== 0 ||
            !page ||
            sender.url?.split(/[?#]/, 1)[0] !== page ||
            sender.tab?.incognito ||
            api.extension?.inIncognitoContext
        ) {
            sendResponse({ ok: false, error: 'Unauthorized sender' });
            return false;
        }
        (async () => {
            if (typeof message.text !== 'string') {
                sendResponse({ ok: false, error: 'Invalid history query' });
                return;
            }
            const hasPermission = await hasHistoryPermission();
            const historyApi = getHistoryApi();
            if (!hasPermission || typeof historyApi?.search !== 'function') {
                sendResponse({ ok: false, error: 'History permission not granted' });
                return;
            }
            const items = await callExtensionAsync(historyApi, 'search', {
                text: message.text.trim(),
                startTime: 0,
                maxResults: 60
            });
            if (!(await hasHistoryPermission())) {
                sendResponse({ ok: false, error: 'History permission not granted' });
                return;
            }
            sendResponse({ ok: true, items: selectHistoryRows(items) });
        })().catch((error) => {
            sendResponse({ ok: false, error: error?.message || String(error) });
        });
        return true;
    });
}

async function findBrowserHistory(query) {
    const text = String(query || '').trim();
    if (!(await hasHistoryAccess())) return [];
    const historyApi = getHistoryApi();
    let items;
    if (typeof historyApi?.search === 'function') {
        try {
            items = await callExtensionAsync(historyApi, 'search', {
                text,
                startTime: 0,
                maxResults: 60
            });
        } catch (error) {
            if (typeof api.runtime?.sendMessage !== 'function') {
                throw error;
            }
            items = await queryHistoryViaBackground(text).catch(() => {
                throw error;
            });
        }
    } else {
        items = await queryHistoryViaBackground(text);
    }
    return (await hasHistoryPermission()) ? selectHistoryRows(items) : [];
}

function selectHistoryRows(items) {
    if (!Array.isArray(items)) return [];
    const seen = new Set();
    return items
        .flatMap((item) => {
            if (typeof item?.url !== 'string') return [];
            let normalizedUrl;
            try {
                const url = new URL(item.url);
                if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
                    return [];
                // Keep hash routes as separate destinations, but still merge document anchors.
                const route = /^#(?:\/|!)/.test(url.hash) ? url.hash : '';
                normalizedUrl = `${url.origin}${url.pathname}${url.search}${route}`;
            } catch {
                return [];
            }
            if (seen.has(normalizedUrl)) return [];
            seen.add(normalizedUrl);
            return [{ title: typeof item.title === 'string' ? item.title : '', url: item.url }];
        })
        .slice(0, 6);
}

const DUCKDUCKGO_SUGGESTION_URLS = ['https://duckduckgo.com/ac/', 'https://ac.duckduckgo.com/ac/'];
const SUGGESTION_TIMEOUT_MS = 2500;
const DUCKDUCKGO_PRIMARY_PROBE_MS = 1750;
const DUCKDUCKGO_ROUTE_RECOVERY_MS = 60_000;
let preferDuckDuckGoAlternateUntil = 0;

async function fetchSearchSuggestions(query, signal, configuredProvider = 'duckduckgo') {
    if (signal?.aborted) throw new SearchSuggestionError('aborted');
    if (!supportsOnlineSuggestions()) return [];
    const text = getOnlineSuggestionQuery(query);
    const provider = getSearchSuggestionProvider(configuredProvider);
    if (!text || !provider) return [];
    if (provider === 'google') {
        return requestSearchSuggestions(
            'https://suggestqueries.google.com/complete/search',
            text,
            provider,
            signal,
            SUGGESTION_TIMEOUT_MS
        );
    }

    // Recover a failing connection without sending the query to a different provider.
    const preferred = Date.now() < preferDuckDuckGoAlternateUntil ? 1 : 0;
    try {
        return await requestSearchSuggestions(
            DUCKDUCKGO_SUGGESTION_URLS[preferred],
            text,
            provider,
            signal,
            preferred ? SUGGESTION_TIMEOUT_MS : DUCKDUCKGO_PRIMARY_PROBE_MS
        );
    } catch (error) {
        if (signal?.aborted) throw new SearchSuggestionError('aborted');
        if (!(error instanceof SearchSuggestionError) || !error.retryable) throw error;
    }
    const alternate = 1 - preferred;
    const suggestions = await requestSearchSuggestions(
        DUCKDUCKGO_SUGGESTION_URLS[alternate],
        text,
        provider,
        signal,
        alternate ? SUGGESTION_TIMEOUT_MS : DUCKDUCKGO_PRIMARY_PROBE_MS
    );
    preferDuckDuckGoAlternateUntil = alternate ? Date.now() + DUCKDUCKGO_ROUTE_RECOVERY_MS : 0;
    return suggestions;
}

async function requestSearchSuggestions(endpoint, text, provider, signal, timeout) {
    if (signal?.aborted) throw new SearchSuggestionError('aborted');
    const url = new URL(endpoint);
    url.searchParams.set('q', text);
    if (provider === 'google') {
        url.searchParams.set('client', 'firefox');
        url.searchParams.set('ie', 'UTF-8');
    } else {
        url.searchParams.set('type', 'list');
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, timeout);
    try {
        const response = await fetch(url, {
            signal: controller.signal,
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            cache: 'no-store'
        });
        if (controller.signal.aborted) throw controller.signal.reason;
        if (!response.ok) {
            throw new SearchSuggestionError(
                'http-error',
                [500, 502, 503, 504].includes(response.status)
            );
        }
        if (response.status === 204) return [];
        let data;
        try {
            data = await response.json();
        } catch {
            throw new SearchSuggestionError('invalid-response');
        }
        if (controller.signal.aborted) throw controller.signal.reason;
        if (!Array.isArray(data)) throw new SearchSuggestionError('invalid-response');
        let candidates;
        if (provider === 'google' || typeof data[0] === 'string' || Array.isArray(data[1])) {
            if (
                typeof data[0] !== 'string' ||
                data[0].normalize('NFC') !== text.normalize('NFC') ||
                !Array.isArray(data[1])
            ) {
                throw new SearchSuggestionError('invalid-response');
            }
            candidates = data[1];
        } else {
            // The legacy object format has no query echo to compare.
            candidates = data.map((item) => item?.phrase);
            if (data.length && !candidates.some((item) => typeof item === 'string')) {
                throw new SearchSuggestionError('invalid-response');
            }
        }
        const keyFor = (item) => item.normalize('NFC').toLowerCase();
        const seen = new Set([keyFor(text.trimEnd())]);
        const suggestions = [];
        for (const candidate of candidates) {
            if (typeof candidate !== 'string') continue;
            const item = candidate.trim();
            // In Unicode mode this range matches only unpaired surrogates.
            if (!item || item.length > 200 || /[\uD800-\uDFFF]/u.test(item)) continue;
            const key = keyFor(item);
            if (seen.has(key)) continue;
            seen.add(key);
            suggestions.push(item);
            if (suggestions.length === 5) break;
        }
        return suggestions;
    } catch (error) {
        if (controller.signal.aborted) {
            throw signal?.aborted
                ? new SearchSuggestionError('aborted')
                : new SearchSuggestionError('timeout', true);
        }
        if (error instanceof SearchSuggestionError) throw error;
        throw new SearchSuggestionError('network-error', true);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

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
                syncData?.[SYNC_DOC_KEYS.cloudConfig] ?? defaults[SYNC_DOC_KEYS.cloudConfig];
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
            let active = true;
            let syncChangeSequence = 0;
            let libraryItemsChangeSequence = 0;
            const deliveredSyncSequence = new Map();
            const emit = (changes, areaName) => {
                if (active && Object.keys(changes).length > 0) listener(changes, areaName);
            };
            const emitSync = (changes, sequence) => {
                if (!active) return;
                const current = Object.fromEntries(
                    Object.entries(changes).filter(([key]) => {
                        if ((deliveredSyncSequence.get(key) || 0) > sequence) return false;
                        deliveredSyncSequence.set(key, sequence);
                        return true;
                    })
                );
                emit(current, 'sync');
            };
            const wrapped = (changes, areaName) => {
                if (!active) return;
                if (!IS_SAFARI) {
                    listener(changes, areaName);
                    return;
                }
                if (areaName === 'sync') {
                    const sequence = ++syncChangeSequence;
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
                        void translateSyncDocChangeWithCurrentDocs(api.storage?.sync, changes)
                            .catch((error) => {
                                if (!active) return {};
                                console.warn(
                                    '[browserServices] Failed to translate managed sync change:',
                                    error
                                );
                                return translateIndependentSyncDocChanges(changes);
                            })
                            .then((translated) => {
                                // A later update to another field must not swallow this event.
                                emitSync({ ...passthroughChanges, ...translated }, sequence);
                            });
                    } else {
                        emitSync(passthroughChanges, sequence);
                    }
                    const favoritesTouched = Object.keys(changes).some((key) =>
                        key.startsWith(SYNC_DOC_KEYS.favoritesRemotePrefix)
                    );
                    if (favoritesTouched && api.storage?.sync && api.storage?.local) {
                        const librarySequence = ++libraryItemsChangeSequence;
                        (async () => {
                            const syncDefaults = Object.fromEntries(
                                Array.from({ length: SYNC_SHARDS.favoritesRemote }, (_, index) => [
                                    getFavoritesRemoteShardKey(index),
                                    {}
                                ])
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
                                normalizeLocalMediaState(localDocs[LOCAL_DOC_KEYS.localMediaState])
                                    .libraryItems || {};
                            const oldSync = { ...currentSync };
                            for (const [key, change] of Object.entries(changes)) {
                                if (!key.startsWith(SYNC_DOC_KEYS.favoritesRemotePrefix)) continue;
                                oldSync[key] =
                                    typeof change.oldValue === 'undefined' ? {} : change.oldValue;
                            }
                            if (!active || librarySequence !== libraryItemsChangeSequence) return;
                            emit(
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
                            if (!active || librarySequence !== libraryItemsChangeSequence) return;
                            console.warn(
                                '[browserServices] Failed to synthesize libraryItems sync change:',
                                error
                            );
                        });
                    }
                    return;
                }
                if (areaName === 'local') {
                    const passthroughChanges = Object.fromEntries(
                        Object.entries(changes).filter(
                            ([key]) => !LOCAL_MANAGED_DOC_KEYS.includes(key)
                        )
                    );
                    /** @type {Record<string, any>} */
                    const managedChanges = translateLocalDocChange(changes);
                    const {
                        libraryItems: libraryItemsChange,
                        libraryItemsWriteId,
                        ...otherManagedChanges
                    } = managedChanges;
                    if (libraryItemsChange && api.storage?.sync) {
                        // Keep the library write ID paired with the merged items. Unrelated
                        // local settings must be delivered immediately and in order.
                        const librarySequence = ++libraryItemsChangeSequence;
                        emit({ ...passthroughChanges, ...otherManagedChanges }, areaName);
                        const writeIdChange = libraryItemsWriteId ? { libraryItemsWriteId } : {};
                        (async () => {
                            const remoteItems = await loadCurrentRemoteFavorites(api.storage.sync);
                            if (!active || librarySequence !== libraryItemsChangeSequence) return;
                            emit(
                                {
                                    ...writeIdChange,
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
                            if (!active || librarySequence !== libraryItemsChangeSequence) return;
                            console.warn(
                                '[browserServices] Failed to merge remote favorites into local libraryItems change:',
                                error
                            );
                            emit({ ...writeIdChange, libraryItems: libraryItemsChange }, areaName);
                        });
                        return;
                    }
                    emit({ ...passthroughChanges, ...managedChanges }, areaName);
                    return;
                }
                listener(changes, areaName);
            };
            let wrappers = listenerMap.get(listener);
            if (!wrappers) {
                wrappers = new Set();
                listenerMap.set(listener, wrappers);
            }
            const unregister = addExtensionListener(api.storage?.onChanged, wrapped);
            const dispose = () => {
                if (!active) return;
                active = false;
                unregister();
                const currentWrappers = listenerMap.get(listener);
                if (!currentWrappers) return;
                currentWrappers.delete(dispose);
                if (currentWrappers.size === 0) {
                    listenerMap.delete(listener);
                }
            };
            wrappers.add(dispose);
            return dispose;
        },
        removeChangeListener(listener) {
            const wrappers = listenerMap.get(listener);
            if (wrappers) {
                for (const dispose of wrappers) dispose();
                return;
            }
            api.storage?.onChanged?.removeListener(listener);
            listenerMap.delete(listener);
        }
    }),
    search: Object.freeze({
        defaultEngineKey: DEFAULT_SEARCH_ENGINE_KEY,
        get historyAvailable() {
            return supportsHistorySearch();
        },
        get suggestionsAvailable() {
            return supportsOnlineSuggestions();
        },
        hasHistoryAccess,
        requestHistoryAccess() {
            return supportsHistorySearch()
                ? callExtensionAsync(api.permissions, 'request', historyPermission).then((value) =>
                      Boolean(value)
                  )
                : Promise.resolve(false);
        },
        onHistoryAccessAdded(listener) {
            return addExtensionListener(api.permissions?.onAdded, (added) => {
                if (added?.permissions?.includes('history')) listener();
            });
        },
        onHistoryAccessRemoved(listener) {
            return addExtensionListener(api.permissions?.onRemoved, (removed) => {
                if (removed?.permissions?.includes('history')) listener();
            });
        },
        onHistoryVisitsRemoved(listener) {
            const event = getHistoryApi()?.onVisitRemoved;
            if (event) return addExtensionListener(event, listener);
            return addExtensionListener(api.runtime?.onMessage, (message, sender) => {
                if (message?.type === HISTORY_REMOVED_MESSAGE && sender?.id === api.runtime?.id) {
                    listener();
                }
            });
        },
        findHistory: findBrowserHistory,
        suggest: fetchSearchSuggestions,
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
