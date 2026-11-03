/**
 * Test Environment Setup
 * 
 * Mock Chrome Extension API and other global dependencies
 */

import { vi } from 'vitest';
import {
    LOCAL_DOC_KEYS,
    applyLegacyLocalPatch,
    SYNC_SHARDS,
    applyLegacySyncPatch,
    buildVirtualLocalSnapshot,
    buildVirtualSyncSnapshot,
    getDefaultLocalDocs,
    getDefaultSyncDocs,
    getQuicklinksEntityShardKey,
    stableShardIndex
} from '../../scripts/platform/storage-model.js';

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractLegacyQuicklinksItems(data = {}) {
    const itemsById = new Map();
    for (const [key, value] of Object.entries(data)) {
        if (key.startsWith('qlink_') || key.startsWith('qfolder_')) {
            if (isPlainObject(value)) {
                itemsById.set(key, value);
            }
        }
    }
    return itemsById;
}

function convertLegacySyncData(data = {}) {
    const next = { ...data };
    const defaults = getDefaultSyncDocs();
    const hasManagedKeys = Object.keys(data).some((key) => (
        key === 'backgroundSettings' ||
        key === 'webdavConfig' ||
        key === 'quicklinksItems' ||
        key === 'quicklinksDockPins' ||
        key === 'quicklinksTags' ||
        key === 'quicklinksEnabled' ||
        key === 'quicklinksStyle' ||
        key === 'quicklinksNewTab' ||
        key === 'quicklinksDockCount' ||
        key === 'quicklinksMagnifyScale' ||
        key === 'quicklinksShowBackdrop' ||
        key === 'launchpadGridColumns' ||
        key === 'launchpadGridRows' ||
        key === 'showSeconds' ||
        key === 'uiTheme' ||
        key === 'preferredSearchEngine' ||
        key === 'interfaceLanguage'
    ));

    if (hasManagedKeys) {
        const docs = applyLegacySyncPatch(defaults, data);
        Object.assign(next, docs);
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

// ========== Chrome API Mock ==========

const mockStorage = {
    sync: {
        _data: {},
        get: vi.fn(async (keys) => {
            if (keys === null) return { ...mockStorage.sync._data };

            if (typeof keys === 'string') {
                return { [keys]: mockStorage.sync._data[keys] };
            }

            if (Array.isArray(keys)) {
                const result = {};
                for (const key of keys) {
                    result[key] = mockStorage.sync._data[key];
                }
                return result;
            }

            // Object with defaults
            const result = {};
            for (const [key, defaultValue] of Object.entries(keys)) {
                result[key] = mockStorage.sync._data[key] ?? defaultValue;
            }
            return result;
        }),
        set: vi.fn(async (items) => {
            Object.assign(mockStorage.sync._data, items);
        }),
        getBytesInUse: vi.fn(async (keys) => {
            const all = keys === null || typeof keys === 'undefined'
                ? mockStorage.sync._data
                : Array.isArray(keys)
                    ? Object.fromEntries(keys.map((key) => [key, mockStorage.sync._data[key]]))
                    : typeof keys === 'string'
                        ? { [keys]: mockStorage.sync._data[keys] }
                        : Object.fromEntries(Object.keys(keys || {}).map((key) => [key, mockStorage.sync._data[key]]));
            const json = JSON.stringify(all);
            return typeof Blob !== 'undefined' ? new Blob([json]).size : json.length * 2;
        }),
        remove: vi.fn(async (keys) => {
            const keyArray = Array.isArray(keys) ? keys : [keys];
            for (const key of keyArray) {
                delete mockStorage.sync._data[key];
            }
        }),
        clear: vi.fn(async () => {
            mockStorage.sync._data = {};
        })
    },
    local: {
        _data: {},
        get: vi.fn(async (keys) => {
            if (keys === null) return { ...mockStorage.local._data };
            if (typeof keys === 'string') {
                return { [keys]: mockStorage.local._data[keys] };
            }
            if (Array.isArray(keys)) {
                const result = {};
                for (const key of keys) {
                    result[key] = mockStorage.local._data[key];
                }
                return result;
            }
            const result = {};
            for (const [key, defaultValue] of Object.entries(keys || {})) {
                result[key] = mockStorage.local._data[key] ?? defaultValue;
            }
            return result;
        }),
        set: vi.fn(async (items) => {
            Object.assign(mockStorage.local._data, items);
        }),
        getBytesInUse: vi.fn(async (keys) => {
            const all = keys === null || typeof keys === 'undefined'
                ? mockStorage.local._data
                : Array.isArray(keys)
                    ? Object.fromEntries(keys.map((key) => [key, mockStorage.local._data[key]]))
                    : typeof keys === 'string'
                        ? { [keys]: mockStorage.local._data[keys] }
                        : Object.fromEntries(Object.keys(keys || {}).map((key) => [key, mockStorage.local._data[key]]));
            const json = JSON.stringify(all);
            return typeof Blob !== 'undefined' ? new Blob([json]).size : json.length * 2;
        }),
        remove: vi.fn(async (keys) => {
            const keyArray = Array.isArray(keys) ? keys : [keys];
            for (const key of keyArray) {
                delete mockStorage.local._data[key];
            }
        }),
        clear: vi.fn(async () => {
            mockStorage.local._data = {};
        })
    },
    session: {
        _data: {},
        get: vi.fn(async (keys) => {
            if (keys === null) return { ...mockStorage.session._data };
            if (typeof keys === 'string') {
                return { [keys]: mockStorage.session._data[keys] };
            }
            if (Array.isArray(keys)) {
                const result = {};
                for (const key of keys) {
                    result[key] = mockStorage.session._data[key];
                }
                return result;
            }
            const result = {};
            for (const [key, defaultValue] of Object.entries(keys || {})) {
                result[key] = mockStorage.session._data[key] ?? defaultValue;
            }
            return result;
        }),
        set: vi.fn(async (items) => {
            Object.assign(mockStorage.session._data, items);
        }),
        remove: vi.fn(async (keys) => {
            const keyArray = Array.isArray(keys) ? keys : [keys];
            for (const key of keyArray) {
                delete mockStorage.session._data[key];
            }
        }),
        clear: vi.fn(async () => {
            mockStorage.session._data = {};
        })
    },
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
        // Helper function: trigger change event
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

global.browser = global.chrome;

// ========== Navigator Mock ==========

global.navigator = {
    ...global.navigator,
    locks: {
        request: vi.fn(async (name, options, callback) => {
            return callback();
        })
    }
};

// ========== Crypto Mock ==========

if (!global.crypto) {
    global.crypto = {};
}

global.crypto.randomUUID = vi.fn(() => {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
});

global.crypto.getRandomValues = vi.fn((array) => {
    for (let i = 0; i < array.length; i++) {
        array[i] = Math.floor(Math.random() * 256);
    }
    return array;
});

// ========== queueMicrotask Mock ==========

if (typeof queueMicrotask === 'undefined') {
    global.queueMicrotask = (callback) => {
        Promise.resolve().then(callback);
    };
}

// ========== Helper Functions ==========

/**
 * Reset all mocks
 */
export function resetMocks() {
    mockStorage.sync._data = {};
    mockStorage.local._data = {};
    mockStorage.session._data = {};
    mockStorage.onChanged._listeners = [];
    vi.clearAllMocks();
}

/**
 * Set storage data
 */
export function setStorageData(data, area = 'sync') {
    if (area === 'sync') {
        mockStorage.sync._data = convertLegacySyncData(data);
    } else if (area === 'session') {
        mockStorage.session._data = { ...data };
    } else {
        mockStorage.local._data = convertLegacyLocalData(data);
    }
}

/**
 * Get storage data
 */
export function getStorageData(area = 'sync') {
    if (area === 'sync') return toVirtualSyncData(mockStorage.sync._data);
    if (area === 'session') return { ...mockStorage.session._data };
    return toVirtualLocalData(mockStorage.local._data);
}

/**
 * Trigger storage change event
 */
export function triggerStorageChange(changes, area = 'sync') {
    mockStorage.onChanged._trigger(changes, area);
}

// Auto reset after each test
import { afterEach, beforeEach } from 'vitest';

beforeEach(() => {
    resetMocks();
});

afterEach(() => {
    vi.clearAllTimers();
});
