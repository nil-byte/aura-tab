import { browserServices } from '../../platform/browser-services.js';
import { IS_SAFARI } from '../../platform/target.js';
import { clamp } from '../../shared/text.js';

export const QUICKLINKS_SYNC_KEYS = Object.freeze({
    enabled: 'quicklinksEnabled',
    style: 'quicklinksStyle',
    newTab: 'quicklinksNewTab',
    dockCount: 'quicklinksDockCount',
    magnifyScale: 'quicklinksMagnifyScale',
    dockPosition: 'quicklinksDockPosition',
    showBackdrop: 'quicklinksShowBackdrop',
    gridColumns: 'launchpadGridColumns',
    gridRows: 'launchpadGridRows'
});

const QUICKLINKS_ALLOWED_STYLES = Object.freeze(['large', 'medium', 'small']);

export const QUICKLINKS_BOUNDS = Object.freeze({
    // Default dock size is part of each platform's shipped defaults (Chrome 5, Safari 15).
    dockCount: Object.freeze({ min: 0, max: 20, default: IS_SAFARI ? 15 : 5 }),
    magnifyScale: Object.freeze({ min: 0, max: 100, default: 50 }),
    gridColumns: Object.freeze({ min: 4, max: 10, default: 6 }),
    gridRows: Object.freeze({ min: 2, max: 6, default: 4 })
});

export const QUICKLINKS_STORE_DEFAULTS = Object.freeze({
    enabled: true,
    style: 'medium',
    newTab: true,
    dockCount: QUICKLINKS_BOUNDS.dockCount.default,
    magnifyScale: QUICKLINKS_BOUNDS.magnifyScale.default,
    dockPosition: 'bottom',
    // Safari ships with the backdrop off; Chrome users keep the original default.
    showBackdrop: !IS_SAFARI,
    launchpadGridColumns: QUICKLINKS_BOUNDS.gridColumns.default,
    launchpadGridRows: QUICKLINKS_BOUNDS.gridRows.default
});

export const QUICKLINKS_SYNC_DEFAULTS = Object.freeze({
    [QUICKLINKS_SYNC_KEYS.enabled]: QUICKLINKS_STORE_DEFAULTS.enabled,
    [QUICKLINKS_SYNC_KEYS.style]: QUICKLINKS_STORE_DEFAULTS.style,
    [QUICKLINKS_SYNC_KEYS.newTab]: QUICKLINKS_STORE_DEFAULTS.newTab,
    [QUICKLINKS_SYNC_KEYS.dockCount]: QUICKLINKS_STORE_DEFAULTS.dockCount,
    [QUICKLINKS_SYNC_KEYS.magnifyScale]: QUICKLINKS_STORE_DEFAULTS.magnifyScale,
    [QUICKLINKS_SYNC_KEYS.dockPosition]: QUICKLINKS_STORE_DEFAULTS.dockPosition,
    [QUICKLINKS_SYNC_KEYS.showBackdrop]: QUICKLINKS_STORE_DEFAULTS.showBackdrop,
    [QUICKLINKS_SYNC_KEYS.gridColumns]: QUICKLINKS_STORE_DEFAULTS.launchpadGridColumns,
    [QUICKLINKS_SYNC_KEYS.gridRows]: QUICKLINKS_STORE_DEFAULTS.launchpadGridRows
});

export const SETTINGS_ITEM_ID = '__SYSTEM_SETTINGS__';
export const PHOTOS_ITEM_ID = '__SYSTEM_PHOTOS__';
export const SYSTEM_ITEM_IDS = new Set([SETTINGS_ITEM_ID, PHOTOS_ITEM_ID]);

export const STORE_ERROR_CODES = Object.freeze({
    SYNC_QUOTA_EXCEEDED: 'SYNC_QUOTA_EXCEEDED',
    SYNC_QUOTA_PRECHECK_FAILED: 'SYNC_QUOTA_PRECHECK_FAILED',
    UNKNOWN_ERROR: 'UNKNOWN_ERROR'
});

export const CONFIG = {
    LINK_PREFIX: 'qlink_',
    PAGE_BREAK: '__PAGE_BREAK__',
    DEFAULT_ITEMS_PER_PAGE: 24,
    MAX_DOCK_COUNT: QUICKLINKS_BOUNDS.dockCount.max,
    MAX_TITLE_LENGTH: 200,
    MAX_URL_LENGTH: 2000,
    MAX_ICON_LENGTH: 2000,
    MAX_TAGS_PER_ITEM: 5,
    MAX_TAG_LENGTH: 10,
    MAX_TOTAL_TAGS: 100,
    DEFAULT_TAG: '__UNCATEGORIZED__',
    GRID_DENSITY: {
        COL_MIN: QUICKLINKS_BOUNDS.gridColumns.min,
        COL_MAX: QUICKLINKS_BOUNDS.gridColumns.max,
        ROW_MIN: QUICKLINKS_BOUNDS.gridRows.min,
        ROW_MAX: QUICKLINKS_BOUNDS.gridRows.max,
        DEFAULT_COLS: QUICKLINKS_BOUNDS.gridColumns.default,
        DEFAULT_ROWS: QUICKLINKS_BOUNDS.gridRows.default
    },
    CHUNK_MAX_BYTES: 7600,
    FOLDER_PREFIX: 'qfolder_',
    MAX_FOLDER_CHILDREN: 24,
    MAX_FOLDER_TITLE_LENGTH: 50,
    STORAGE_VERSION: 6,
    QUOTA_BYTES_PER_ITEM: 8192,
    MAX_COMMIT_RETRIES: 3,
    COMMIT_RETRY_DELAY: 100,
    SYNC_QUOTA_BYTES_FALLBACK: 102400
};

export const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'chrome:', 'edge:', 'about:']);
try {
    const extensionProtocol = new URL(browserServices.runtime.getUrl('/')).protocol;
    if (extensionProtocol) {
        ALLOWED_URL_PROTOCOLS.add(extensionProtocol);
    }
} catch {}

export const DANGEROUS_PROTOCOLS = ['javascript', 'data', 'vbscript', 'blob'];

export function normalizeQuicklinksStyle(value) {
    return QUICKLINKS_ALLOWED_STYLES.includes(value) ? value : QUICKLINKS_STORE_DEFAULTS.style;
}

export function clampQuicklinksDockCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return QUICKLINKS_BOUNDS.dockCount.default;
    return clamp(Math.floor(n), QUICKLINKS_BOUNDS.dockCount.min, QUICKLINKS_BOUNDS.dockCount.max);
}

export function clampQuicklinksMagnifyScale(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return QUICKLINKS_BOUNDS.magnifyScale.default;
    return clamp(n, QUICKLINKS_BOUNDS.magnifyScale.min, QUICKLINKS_BOUNDS.magnifyScale.max);
}

export function normalizeQuicklinksDockPosition(value) {
    return value === 'top' ? 'top' : 'bottom';
}

export function clampLaunchpadGridColumns(value) {
    const n = Number.parseInt(String(value), 10);
    if (!Number.isFinite(n)) return QUICKLINKS_BOUNDS.gridColumns.default;
    return clamp(n, QUICKLINKS_BOUNDS.gridColumns.min, QUICKLINKS_BOUNDS.gridColumns.max);
}

export function clampLaunchpadGridRows(value) {
    const n = Number.parseInt(String(value), 10);
    if (!Number.isFinite(n)) return QUICKLINKS_BOUNDS.gridRows.default;
    return clamp(n, QUICKLINKS_BOUNDS.gridRows.min, QUICKLINKS_BOUNDS.gridRows.max);
}

export function isConcreteStoreEntry(entry, pageBreak) {
    return typeof entry === 'string' && entry !== pageBreak;
}

export function normalizeStoreEntries(
    raw,
    { pageBreak, linkPrefix, folderPrefix, isSystemItemId }
) {
    if (!Array.isArray(raw)) return [];
    return raw.filter((entry) => {
        if (!entry) return false;
        if (entry === pageBreak) return true;
        if (typeof entry === 'string' && entry.startsWith(linkPrefix)) return true;
        if (typeof entry === 'string' && entry.startsWith(folderPrefix)) return true;
        if (typeof entry === 'string' && isSystemItemId(entry)) return true;
        return false;
    });
}

export function normalizeStoreStructure(items, pageBreak) {
    const next = Array.isArray(items) ? items.slice() : [];
    const out = [];

    for (const entry of next) {
        if (entry === pageBreak) {
            if (out.length === 0) continue;
            if (out[out.length - 1] === pageBreak) continue;
            out.push(entry);
            continue;
        }
        out.push(entry);
    }

    while (out.length > 0 && out[out.length - 1] === pageBreak) {
        out.pop();
    }

    return out;
}

export function dedupeStoreEntries(entries, pageBreak) {
    const out = [];
    const seenItemIds = new Set();

    for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry === pageBreak) {
            out.push(entry);
            continue;
        }
        if (!isConcreteStoreEntry(entry, pageBreak)) continue;
        if (seenItemIds.has(entry)) continue;
        seenItemIds.add(entry);
        out.push(entry);
    }

    return out;
}
