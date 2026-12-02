import { afterEach, beforeEach, vi } from 'vitest';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { isPlainObject } from '../scripts/shared/text.js';
import {
    LOCAL_DOC_KEYS,
    SYNC_SHARDS,
    applyLegacyLocalPatch,
    applyLegacySyncPatch,
    buildVirtualLocalSnapshot,
    buildVirtualSyncSnapshot,
    getDefaultLocalDocs,
    getDefaultSyncDocs,
    getQuicklinksEntityShardKey,
    isManagedSyncKey,
    stableShardIndex
} from '../scripts/platform/storage-model.js';

function extractLegacyQuicklinksItems(data = {}) {
    const itemsById = new Map();
    const collectFromContainer = (container) => {
        if (!isPlainObject(container)) return;
        for (const [id, item] of Object.entries(container)) {
            if ((id.startsWith('qlink_') || id.startsWith('qfolder_')) && isPlainObject(item)) {
                itemsById.set(id, item);
            }
        }
    };

    for (const [key, value] of Object.entries(data)) {
        if ((key.startsWith('qlink_') || key.startsWith('qfolder_')) && isPlainObject(value)) {
            itemsById.set(key, value);
        } else if (
            (key.startsWith('quicklinksChunkSet_') && !key.endsWith('_index')) ||
            key.startsWith('sync.quicklinks.entities.v1.')
        ) {
            collectFromContainer(value);
        }
    }
    return itemsById;
}

function convertLegacySyncData(data = {}) {
    const next = { ...data };
    const defaults = getDefaultSyncDocs();
    const hasManagedKeys = Object.keys(data).some((key) => isManagedSyncKey(key));

    if (hasManagedKeys) {
        Object.assign(next, applyLegacySyncPatch(defaults, data));
    }

    const itemsById = extractLegacyQuicklinksItems(data);
    if (itemsById.size > 0) {
        for (let index = 0; index < SYNC_SHARDS.quicklinksEntities; index++) {
            const shard = {};
            for (const [id, item] of itemsById.entries()) {
                if (stableShardIndex(id, SYNC_SHARDS.quicklinksEntities) === index) {
                    shard[id] = item;
                }
            }
            next[getQuicklinksEntityShardKey(index)] = shard;
        }
    }

    return next;
}

function toVirtualSyncData(data = {}) {
    const docKeys = Object.keys(getDefaultSyncDocs());
    const hasDocKeys = docKeys.some((key) => Object.hasOwn(data, key));
    if (!hasDocKeys) {
        return { ...data };
    }
    const rawDocs = Object.fromEntries(
        docKeys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]])
    );
    const passthrough = Object.fromEntries(
        Object.entries(data).filter(([key]) => !docKeys.includes(key))
    );
    return {
        ...passthrough,
        ...buildVirtualSyncSnapshot(rawDocs)
    };
}

function convertLegacyLocalData(data = {}) {
    const defaults = getDefaultLocalDocs();
    const { docs, passthrough } = applyLegacyLocalPatch(defaults, data);
    return {
        ...passthrough,
        ...docs
    };
}

function toVirtualLocalData(data = {}) {
    const docKeys = Object.values(LOCAL_DOC_KEYS);
    const hasDocKeys = docKeys.some((key) => Object.hasOwn(data, key));
    if (!hasDocKeys) {
        return { ...data };
    }
    const rawDocs = Object.fromEntries(
        docKeys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]])
    );
    const passthrough = Object.fromEntries(
        Object.entries(data).filter(([key]) => !docKeys.includes(key))
    );
    return {
        ...passthrough,
        ...buildVirtualLocalSnapshot(rawDocs)
    };
}

function createStorageAreaMock({ withBytesInUse = false } = {}) {
    const area = {
        _data: {},
        get: vi.fn(async (keys) => {
            if (keys === null) return { ...area._data };
            if (typeof keys === 'string') {
                return { [keys]: area._data[keys] };
            }
            if (Array.isArray(keys)) {
                const result = {};
                for (const key of keys) {
                    result[key] = area._data[key];
                }
                return result;
            }
            const result = {};
            for (const [key, defaultValue] of Object.entries(keys || {})) {
                result[key] = area._data[key] ?? defaultValue;
            }
            return result;
        }),
        set: vi.fn(async (items) => {
            Object.assign(area._data, items);
        }),
        remove: vi.fn(async (keys) => {
            const keyArray = Array.isArray(keys) ? keys : [keys];
            for (const key of keyArray) {
                delete area._data[key];
            }
        }),
        clear: vi.fn(async () => {
            area._data = {};
        })
    };

    if (withBytesInUse) {
        area.getBytesInUse = vi.fn(async (keys) => {
            const all = keys === null || typeof keys === 'undefined'
                ? area._data
                : Array.isArray(keys)
                    ? Object.fromEntries(keys.map((key) => [key, area._data[key]]))
                    : typeof keys === 'string'
                        ? { [keys]: area._data[keys] }
                        : Object.fromEntries(Object.keys(keys || {}).map((key) => [key, area._data[key]]));
            const json = JSON.stringify(all);
            return typeof Blob !== 'undefined' ? new Blob([json]).size : json.length * 2;
        });
    }

    return area;
}

const mockStorage = {
    sync: createStorageAreaMock({ withBytesInUse: true }),
    local: createStorageAreaMock({ withBytesInUse: true }),
    session: createStorageAreaMock(),
    onChanged: {
        _listeners: [],
        addListener: vi.fn((callback) => {
            mockStorage.onChanged._listeners.push(callback);
        }),
        removeListener: vi.fn((callback) => {
            const index = mockStorage.onChanged._listeners.indexOf(callback);
            if (index > -1) {
                mockStorage.onChanged._listeners.splice(index, 1);
            }
        }),
        _trigger: (changes, areaName) => {
            for (const listener of mockStorage.onChanged._listeners) {
                listener(changes, areaName);
            }
        }
    }
};

global.chrome = {
    storage: mockStorage,
    runtime: {
        getURL: vi.fn((path) => `chrome-extension://mock-extension-id/${path}`),
        sendMessage: vi.fn(),
        id: 'mock-extension-id',
        onMessage: {
            addListener: vi.fn(),
            removeListener: vi.fn()
        },
        lastError: null
    },
    alarms: {
        create: vi.fn(),
        clear: vi.fn(),
        onAlarm: {
            addListener: vi.fn(),
            removeListener: vi.fn()
        }
    },
    tabs: {
        create: vi.fn(async (details) => details)
    },
    action: {
        setIcon: vi.fn(),
        onClicked: {
            addListener: vi.fn(),
            removeListener: vi.fn()
        }
    },
    i18n: {
        getMessage: vi.fn((key) => key),
        getUILanguage: vi.fn(() => 'en')
    }
};

if (IS_SAFARI) {
    global.browser = global.chrome;
}

Object.defineProperty(globalThis, 'navigator', {
    value: {
        ...globalThis.navigator,
        locks: {
            request: vi.fn(async (name, options, callback) => callback())
        }
    },
    configurable: true,
    writable: true
});

if (!global.crypto) {
    global.crypto = {};
}

global.crypto.randomUUID = vi.fn(() => (
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === 'x' ? r : (r & 0x3) | 0x8;
        return v.toString(16);
    })
));

global.crypto.getRandomValues = vi.fn((array) => {
    for (let i = 0; i < array.length; i++) {
        array[i] = Math.floor(Math.random() * 256);
    }
    return array;
});

if (typeof queueMicrotask === 'undefined') {
    global.queueMicrotask = (callback) => {
        Promise.resolve().then(callback);
    };
}

export function resetMocks() {
    mockStorage.sync._data = {};
    mockStorage.local._data = {};
    mockStorage.session._data = {};
    mockStorage.onChanged._listeners = [];
    vi.clearAllMocks();
}

export function setStorageData(data, area = 'sync') {
    if (area === 'sync') {
        mockStorage.sync._data = IS_SAFARI ? convertLegacySyncData(data) : { ...data };
    } else if (area === 'session') {
        mockStorage.session._data = { ...data };
    } else {
        mockStorage.local._data = IS_SAFARI ? convertLegacyLocalData(data) : { ...data };
    }
}

export function getStorageData(area = 'sync') {
    if (area === 'sync') {
        return IS_SAFARI ? toVirtualSyncData(mockStorage.sync._data) : { ...mockStorage.sync._data };
    }
    if (area === 'session') {
        return { ...mockStorage.session._data };
    }
    return IS_SAFARI ? toVirtualLocalData(mockStorage.local._data) : { ...mockStorage.local._data };
}

export function triggerStorageChange(changes, area = 'sync') {
    mockStorage.onChanged._trigger(changes, area);
}

beforeEach(() => {
    resetMocks();
});

afterEach(() => {
    vi.clearAllTimers();
});
