// Minimal in-memory stand-in for the extension APIs, so newtab.html can run in a normal browser tab
// for visual and performance checks (`npm run playground`). Not shipped in any build.
(() => {
    const listeners = new Set();
    const PERSIST_KEY = 'aura-playground-storage';

    function load() {
        try {
            return (
                JSON.parse(sessionStorage.getItem(PERSIST_KEY)) || {
                    sync: {},
                    local: {},
                    session: {}
                }
            );
        } catch {
            return { sync: {}, local: {}, session: {} };
        }
    }
    const data = load();
    const persist = () => {
        try {
            sessionStorage.setItem(PERSIST_KEY, JSON.stringify(data));
        } catch {
            // Large blobs may not fit; the playground only needs settings to survive reloads.
        }
    };
    const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

    function createArea(name) {
        const store = data[name];
        return {
            QUOTA_BYTES: name === 'sync' ? 102400 : 10485760,
            async get(request) {
                if (request === null || request === undefined) return clone(store);
                if (typeof request === 'string') request = [request];
                if (Array.isArray(request)) {
                    return Object.fromEntries(
                        request.filter((k) => k in store).map((k) => [k, clone(store[k])])
                    );
                }
                return Object.fromEntries(
                    Object.entries(request).map(([k, fallback]) => [
                        k,
                        k in store ? clone(store[k]) : fallback
                    ])
                );
            },
            async set(items) {
                const changes = {};
                for (const [k, v] of Object.entries(items || {})) {
                    changes[k] = { oldValue: clone(store[k]), newValue: clone(v) };
                    store[k] = clone(v);
                }
                persist();
                queueMicrotask(() => listeners.forEach((fn) => fn(changes, name)));
            },
            async remove(keys) {
                const changes = {};
                for (const k of [].concat(keys)) {
                    if (k in store) changes[k] = { oldValue: clone(store[k]) };
                    delete store[k];
                }
                persist();
                queueMicrotask(() => listeners.forEach((fn) => fn(changes, name)));
            },
            async clear() {
                await this.remove(Object.keys(store));
            },
            async getBytesInUse() {
                return JSON.stringify(store).length;
            }
        };
    }

    const event = () => {
        const set = new Set();
        return {
            addListener: (fn) => set.add(fn),
            removeListener: (fn) => set.delete(fn),
            hasListener: (fn) => set.has(fn),
            emit: (...args) => set.forEach((fn) => fn(...args))
        };
    };

    const isHistoryPermission = ({ permissions = [], origins = [] } = {}) =>
        permissions.length === 1 && permissions[0] === 'history' && origins.length === 0;
    let historyGranted = false;
    const permissionAddedEvent = event();
    const permissionRemovedEvent = event();
    const visitRemovedEvent = event();
    const sampleHistory = [
        {
            id: 'h1',
            url: 'https://developer.chrome.com/docs/extensions/reference/api/history',
            title: 'chrome.history API — Chrome for Developers Documentation',
            lastVisitTime: Date.now() - 1000 * 60 * 5
        },
        {
            id: 'h2',
            url: 'https://github.com/nil-byte/aura-tab/pulls',
            title: 'Pull requests · nil-byte/aura-tab',
            lastVisitTime: Date.now() - 1000 * 60 * 18
        },
        {
            id: 'h3',
            url: 'https://developer.apple.com/design/human-interface-guidelines/materials',
            title: 'Materials — Human Interface Guidelines — Apple Developer',
            lastVisitTime: Date.now() - 1000 * 60 * 42
        },
        {
            id: 'h4',
            url: 'https://zh.javascript.info/async-await',
            title: '现代 JavaScript 教程：async / await 异步编程深度指南与实践示例',
            lastVisitTime: Date.now() - 1000 * 60 * 90
        },
        {
            id: 'h5',
            url: 'https://vitest.dev/guide/browser/',
            title: 'Browser Mode | Guide | Vitest',
            lastVisitTime: Date.now() - 1000 * 60 * 180
        },
        {
            id: 'h6',
            url: 'https://duckduckgo.com/?q=apple+macos+tahoe+design',
            title: 'DuckDuckGo — apple macos tahoe design',
            lastVisitTime: Date.now() - 1000 * 60 * 240
        }
    ];

    const base = new URL('./', location.href);
    globalThis.chrome = {
        storage: {
            sync: createArea('sync'),
            local: createArea('local'),
            session: createArea('session'),
            onChanged: {
                addListener: (fn) => listeners.add(fn),
                removeListener: (fn) => listeners.delete(fn),
                hasListener: (fn) => listeners.has(fn)
            }
        },
        permissions: {
            async contains(request) {
                return isHistoryPermission(request) && historyGranted;
            },
            async request(request) {
                if (isHistoryPermission(request)) {
                    const newlyAdded = !historyGranted;
                    historyGranted = true;
                    if (newlyAdded) {
                        queueMicrotask(() =>
                            permissionAddedEvent.emit({ permissions: ['history'] })
                        );
                    }
                    return true;
                }
                return false;
            },
            onAdded: permissionAddedEvent,
            onRemoved: permissionRemovedEvent
        },
        history: {
            async search({ text = '', maxResults = 60 } = {}) {
                if (!historyGranted) return [];
                const needle = String(text || '')
                    .trim()
                    .toLowerCase();
                const matched = needle
                    ? sampleHistory.filter(
                          (item) =>
                              item.title.toLowerCase().includes(needle) ||
                              item.url.toLowerCase().includes(needle)
                      )
                    : sampleHistory;
                return matched.slice(0, maxResults);
            },
            onVisited: event(),
            onVisitRemoved: visitRemovedEvent
        },
        runtime: {
            id: 'playground',
            getURL: (path = '') => new URL(String(path).replace(/^\//, ''), base).toString(),
            getManifest: () => ({ version: 'playground', name: 'Aura Tab' }),
            sendMessage: async () => ({ success: false, error: 'playground' }),
            onMessage: event(),
            onInstalled: event(),
            onStartup: event(),
            reload: () => location.reload()
        },
        i18n: {
            getUILanguage: () => navigator.language || 'en',
            getMessage: () => ''
        },
        alarms: { create() {}, clear: async () => true, onAlarm: event() },
        search: {
            query: async ({ text }) =>
                window.open(`https://www.google.com/search?q=${encodeURIComponent(text)}`)
        },
        bookmarks: { getTree: async () => [] },
        action: { setIcon: async () => {}, onClicked: event() },
        tabs: { create: async ({ url }) => window.open(url) }
    };

    globalThis.__auraPlayground = {
        setHistoryGranted(value) {
            const next = Boolean(value);
            const added = !historyGranted && next;
            const removed = historyGranted && !next;
            historyGranted = next;
            if (added) permissionAddedEvent.emit({ permissions: ['history'] });
            if (removed) permissionRemovedEvent.emit({ permissions: ['history'] });
        },
        reset() {
            sessionStorage.removeItem(PERSIST_KEY);
            location.reload();
        }
    };
})();
