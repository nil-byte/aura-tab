import { isPlainObject } from '../../shared/text.js';
import { browserServices } from '../../platform/browser-services.js';
import { resolveDisplayTargetWidth } from './controller-actions.js';
import { getProvider } from './source-remote.js';
import { warmCacheUrl } from './image-cache.js';

export { resolveDisplayTargetWidth };

export const PREWARM_POOL_STORAGE_KEY = 'aura:bgPrewarmPool:v1';
export const DISPLAY_TARGET_WIDTH_KEY = 'aura:bgTargetWidth:v1';
export const REFILL_PREWARM_POOL_MESSAGE = 'refillPrewarmPool';

const PREWARM_ENTRY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_POOL_SIZE = 2;
const SKIP_PREWARM_SOURCES = new Set(['files', 'color', 'bing']);
const WIDTH_SIZED_SOURCES = new Set(['unsplash', 'pexels']);
const inFlightRefills = new Map();

async function withPoolLock(task, fallback) {
    const locks = globalThis.navigator?.locks;
    if (!locks?.request) return fallback;
    try {
        return await locks.request(PREWARM_POOL_STORAGE_KEY, { mode: 'exclusive' }, task);
    } catch {
        // The live provider still works if this context cannot safely claim a pool entry.
        return fallback;
    }
}

function getLocalStorageArea() {
    const local = browserServices?.storage?.local;
    if (!local || typeof local.get !== 'function' || typeof local.set !== 'function') {
        return null;
    }
    return local;
}

function isExpectedRuntimeError(error) {
    if (!error) return false;
    const message = error.message || String(error);
    return (
        message.includes('Could not establish connection') ||
        message.includes('Receiving end does not exist') ||
        message.includes('The message port closed') ||
        message.includes('Extension context invalidated')
    );
}

function sanitizePoolEntries(entries, now = Date.now()) {
    if (!Array.isArray(entries)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const id = typeof entry.id === 'string' ? entry.id : '';
        const fullUrl = entry.urls?.full;
        if (!id || !fullUrl || seen.has(id)) continue;
        const cachedAt = Number(entry.cachedAt);
        if (Number.isFinite(cachedAt) && now - cachedAt > PREWARM_ENTRY_TTL_MS) continue;
        seen.add(id);
        out.push(entry);
    }
    return out;
}

function matchesTargetWidth(entry, width) {
    return !width || !entry.targetWidth || entry.targetWidth === width;
}

async function readPoolMap() {
    const local = getLocalStorageArea();
    if (!local) return {};
    const data = await local.get({ [PREWARM_POOL_STORAGE_KEY]: {} });
    const raw = data?.[PREWARM_POOL_STORAGE_KEY];
    return isPlainObject(raw) ? { ...raw } : {};
}

async function writePoolMap(poolMap) {
    const local = getLocalStorageArea();
    if (!local) return false;
    try {
        await local.set({ [PREWARM_POOL_STORAGE_KEY]: poolMap });
        return true;
    } catch {
        return false;
    }
}

export async function saveDisplayTargetWidth(targetWidth) {
    const local = getLocalStorageArea();
    const width = resolveDisplayTargetWidth(targetWidth);
    if (!local) return width;
    try {
        await local.set({ [DISPLAY_TARGET_WIDTH_KEY]: width });
    } catch {}
    return width;
}

export async function getStoredDisplayTargetWidth() {
    const local = getLocalStorageArea();
    if (!local) return resolveDisplayTargetWidth();
    try {
        const data = await local.get({ [DISPLAY_TARGET_WIDTH_KEY]: null });
        const stored = Number(data?.[DISPLAY_TARGET_WIDTH_KEY]);
        if (Number.isFinite(stored) && stored > 0) {
            return resolveDisplayTargetWidth(stored);
        }
    } catch {}
    return resolveDisplayTargetWidth();
}

export async function popPrewarmedBackground(source) {
    if (!source || SKIP_PREWARM_SOURCES.has(source)) return null;
    const width = WIDTH_SIZED_SOURCES.has(source) ? resolveDisplayTargetWidth() : null;
    return withPoolLock(async () => {
        const poolMap = await readPoolMap();
        const currentEntries = Array.isArray(poolMap[source]) ? poolMap[source] : [];
        if (!currentEntries.length) return null;
        const valid = sanitizePoolEntries(currentEntries);
        const index = valid.findIndex((entry) => matchesTargetWidth(entry, width));
        const [popped] = index < 0 ? [] : valid.splice(index, 1);
        if (!popped && valid.length === currentEntries.length) return null;
        if (valid.length > 0) {
            poolMap[source] = valid;
        } else {
            delete poolMap[source];
        }
        if (!(await writePoolMap(poolMap)) || !popped) return null;
        const { cachedAt: _cachedAt, targetWidth: _targetWidth, ...background } = popped;
        return background;
    }, null);
}

export async function clearPrewarmPool(source = null) {
    await withPoolLock(async () => {
        const poolMap = await readPoolMap();
        if (source) {
            if (!Object.hasOwn(poolMap, source)) return;
            delete poolMap[source];
            await writePoolMap(poolMap);
        } else if (Object.keys(poolMap).length > 0) {
            await writePoolMap({});
        }
    });
}

export async function refillPrewarmPool({
    source,
    apiKey = '',
    targetWidth,
    poolSize = DEFAULT_POOL_SIZE
} = {}) {
    if (!source || SKIP_PREWARM_SOURCES.has(source)) return 0;
    const provider = getProvider(source);
    if (!provider) return 0;
    if (provider.requiresApiKey !== false && !apiKey) return 0;

    if (inFlightRefills.has(source)) {
        return inFlightRefills.get(source);
    }

    const task = (async () => {
        const width = resolveDisplayTargetWidth(
            targetWidth ?? (await getStoredDisplayTargetWidth())
        );
        const entryWidth = WIDTH_SIZED_SOURCES.has(source) ? width : null;
        const matching = (entries) =>
            sanitizePoolEntries(entries).filter((entry) => matchesTargetWidth(entry, entryWidth));
        const existing = await withPoolLock(
            async () => matching((await readPoolMap())[source]),
            null
        );
        if (!existing) return 0;
        if (existing.length >= poolSize) {
            return 0;
        }

        const needed = Math.max(1, poolSize - existing.length);
        const options = { targetWidth: width };
        const items =
            typeof provider.fetchBatch === 'function'
                ? await provider.fetchBatch(apiKey, needed, '', options)
                : [await provider.fetchRandom(apiKey, '', options)].filter(Boolean);

        const existingIds = new Set(existing.map((entry) => entry.id));
        const now = Date.now();
        const added = [];

        for (const item of items) {
            if (!item?.id || !item?.urls?.full || existingIds.has(item.id)) continue;
            const warmedFull =
                typeof caches !== 'undefined' ? await warmCacheUrl(item.urls.full) : true;
            if (!warmedFull) continue;
            if (
                item.urls.small &&
                item.urls.small !== item.urls.full &&
                typeof caches !== 'undefined'
            ) {
                void warmCacheUrl(item.urls.small);
            }
            existingIds.add(item.id);
            added.push({
                ...item,
                cachedAt: now,
                ...(entryWidth ? { targetWidth: entryWidth } : {})
            });
        }

        if (added.length === 0) return 0;
        return withPoolLock(async () => {
            const latestMap = await readPoolMap();
            const latestValid = matching(latestMap[source]);
            const seen = new Set(latestValid.map((entry) => entry.id));
            const merged = [...latestValid];
            for (const entry of added) {
                if (!seen.has(entry.id)) {
                    seen.add(entry.id);
                    merged.push(entry);
                }
            }
            latestMap[source] = merged.slice(0, poolSize);
            const inserted = latestMap[source].length - latestValid.length;
            return inserted > 0 && (await writePoolMap(latestMap)) ? inserted : 0;
        }, 0);
    })()
        .catch(() => 0)
        .finally(() => {
            inFlightRefills.delete(source);
        });

    inFlightRefills.set(source, task);
    return task;
}

export async function requestSwPrewarmRefill({ source, targetWidth } = {}) {
    if (!source || SKIP_PREWARM_SOURCES.has(source)) return;
    const width = await saveDisplayTargetWidth(targetWidth);
    try {
        await browserServices?.runtime?.sendMessage?.({
            type: REFILL_PREWARM_POOL_MESSAGE,
            source,
            targetWidth: width
        });
    } catch (error) {
        if (!isExpectedRuntimeError(error)) {
            console.warn('[PrewarmPool] sendMessage error:', error);
        }
    }
}
