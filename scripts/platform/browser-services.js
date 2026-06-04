import { capabilityFlags } from './capability-flags.js';
import { requireExtensionApi } from './browser-api.js';

const api = requireExtensionApi();
const storageAreas = Object.freeze({
    sync: api.storage?.sync,
    local: api.storage?.local,
    session: api.storage?.session || api.storage?.local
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

function createFilePicker({ accept = '.html,.htm', multiple = false } = {}) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = accept;
        input.multiple = multiple;
        input.style.position = 'fixed';
        input.style.left = '-9999px';

        const cleanup = () => {
            input.remove();
        };

        input.addEventListener('change', () => {
            const files = Array.from(input.files || []);
            cleanup();
            resolve(multiple ? files : (files[0] || null));
        }, { once: true });

        document.body.appendChild(input);
        input.click();
    });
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
    capabilities: capabilityFlags,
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
        addChangeListener(listener) {
            return addExtensionListener(api.storage?.onChanged, listener);
        },
        removeChangeListener(listener) {
            api.storage?.onChanged?.removeListener(listener);
        }
    }),
    search: Object.freeze({
        defaultEngineKey: DEFAULT_SEARCH_ENGINE_KEY,
        async execute({ query, engineKey, engineMap, openInNewTab }) {
            const safeQuery = String(query || '').trim();
            if (!safeQuery) return;

            const requestedKey = engineKey === 'default' ? DEFAULT_SEARCH_ENGINE_KEY : engineKey;
            const engine = engineMap?.[requestedKey] || engineMap?.[DEFAULT_SEARCH_ENGINE_KEY];
            const searchUrl = engine?.searchUrl
                ? `${engine.searchUrl}${encodeURIComponent(safeQuery)}`
                : `https://www.google.com/search?q=${encodeURIComponent(safeQuery)}`;

            openUrl(searchUrl, { newTab: Boolean(openInNewTab) });
        }
    }),
    bookmarkImportSource: Object.freeze({
        async pickFile() {
            return createFilePicker({ accept: '.html,.htm,text/html' });
        },
        async readText(file) {
            if (!file) return '';
            return file.text();
        }
    }),
    bookmarks: Object.freeze({
        async getTree() {
            return api.bookmarks.getTree();
        }
    }),
    favicon: Object.freeze({
        async fetchPage(url, init = {}) {
            const response = await fetch(url, {
                credentials: 'omit',
                ...init
            });
            if (!response.ok) {
                throw new Error(`favicon_page_fetch_failed:${response.status}`);
            }
            return response.text();
        }
    }),
    runtime: Object.freeze({
        api: api.runtime,
        onInstalled: api.runtime?.onInstalled,
        onStartup: api.runtime?.onStartup,
        onMessage: api.runtime?.onMessage,
        addInstalledListener(listener) {
            return addExtensionListener(api.runtime?.onInstalled, listener);
        },
        addStartupListener(listener) {
            return addExtensionListener(api.runtime?.onStartup, listener);
        },
        addMessageListener(listener) {
            return addExtensionListener(api.runtime?.onMessage, listener);
        },
        removeMessageListener(listener) {
            api.runtime?.onMessage?.removeListener?.(listener);
        },
        getUrl(path = '') {
            return api.runtime.getURL(path);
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
    alarms: Object.freeze({
        api: api.alarms,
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
        },
        setIcon(details) {
            return api.action.setIcon(details);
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
