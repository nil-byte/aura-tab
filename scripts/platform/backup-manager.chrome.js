import { setStorageInChunks } from '../shared/storage.js';
import { buildIconCacheKey, normalizeIconCacheUrl } from '../shared/text.js';
import { BaseBackupManager, LOCAL_FILES_IDB_CONFIG } from './backup-core.js';
import { browserServices } from './browser-services.js';

// Chrome backup format. Storage layouts differ per platform, so backups record
// the platform that wrote them and are only restored on the same platform.
const BACKUP_PLATFORM = 'chrome';
const IDB_CONFIGS = {
    iconCache: {
        dbName: 'aura-tab-icon-cache',
        storeName: 'icons',
        version: 2,
        keyPath: 'cacheKey',
        indexes: [
            { name: 'lastAccessedAt', keyPath: 'lastAccessedAt', unique: false },
            { name: 'cachedAt', keyPath: 'cachedAt', unique: false }
        ],
        blobFields: ['blob'],
        required: false
    },
    assets: {
        dbName: 'aura-tab-assets',
        storeName: 'images',
        version: 1,
        keyPath: 'id',
        indexes: [
            { name: 'lastAccessedAt', keyPath: 'lastAccessedAt', unique: false },
            { name: 'cachedAt', keyPath: 'cachedAt', unique: false },
            { name: 'isUserPinned', keyPath: 'isUserPinned', unique: false },
            { name: 'status', keyPath: 'status', unique: false }
        ],
        blobFields: ['thumbnailBlob', 'fullBlob'],
        required: true
    },
    localFiles: LOCAL_FILES_IDB_CONFIG
};
const IDB_PATH_MAP = {
    iconCache: 'icon-cache',
    assets: 'assets',
    localFiles: 'local-files'
};
const EXPORT_STAGES = [
    {
        configKey: 'iconCache',
        stage: 'iconCache',
        basePath: 'idb/icon-cache',
        startPercent: 10,
        spanPercent: 20
    },
    {
        configKey: 'assets',
        stage: 'assets',
        basePath: 'idb/assets',
        startPercent: 35,
        spanPercent: 30
    },
    {
        configKey: 'localFiles',
        stage: 'localFiles',
        basePath: 'idb/local-files',
        startPercent: 65,
        spanPercent: 25
    }
];
const RESTORE_STAGES = [
    {
        configKey: 'iconCache',
        stage: 'restoreIconCache',
        basePath: 'idb/icon-cache',
        startPercent: 65,
        spanPercent: 5
    },
    {
        configKey: 'assets',
        stage: 'restoreAssets',
        basePath: 'idb/assets',
        startPercent: 75,
        spanPercent: 10
    },
    {
        configKey: 'localFiles',
        stage: 'restoreLocalFiles',
        basePath: 'idb/local-files',
        startPercent: 85,
        spanPercent: 10
    }
];

export class BackupManager extends BaseBackupManager {
    _getPlatform() {
        return BACKUP_PLATFORM;
    }

    _getIdbConfigs() {
        return IDB_CONFIGS;
    }

    _getIdbPathMap() {
        return IDB_PATH_MAP;
    }

    _getExportStages() {
        return EXPORT_STAGES;
    }

    _getRestoreStages() {
        return RESTORE_STAGES;
    }

    _filterLocalDataForExport(localData) {
        const filteredLocalData = { ...localData };
        delete filteredLocalData.webdavConfig;
        return filteredLocalData;
    }

    async _restoreStorageAreas(syncData, localData) {
        const currentWebdavConfig = await this._getCurrentWebdavConfig();
        if (currentWebdavConfig) {
            localData.webdavConfig = currentWebdavConfig;
        }
        await this._smartRestoreStorage('sync', syncData);
        await this._smartRestoreStorage('local', localData, ['webdavConfig']);
    }

    _buildRestoreContext(syncData) {
        return {
            iconCacheLookup: this._buildIconCacheRestoreLookup(syncData)
        };
    }

    async _getCurrentWebdavConfig() {
        try {
            const { webdavConfig = null } = await browserServices.storage.local.get({
                webdavConfig: null
            });
            return webdavConfig || null;
        } catch {
            return null;
        }
    }

    async _smartRestoreStorage(areaName, newData, preservedKeys = []) {
        const area =
            areaName === 'sync' ? browserServices.storage.sync : browserServices.storage.local;
        const currentData = await area.get(null);
        const currentKeys = Object.keys(currentData);
        await setStorageInChunks(areaName, newData);
        const newKeysSet = new Set(Object.keys(newData));
        const preservedSet = new Set(preservedKeys);
        const keysToRemove = currentKeys.filter(
            (key) => !newKeysSet.has(key) && !preservedSet.has(key)
        );
        if (keysToRemove.length > 0) {
            await area.remove(keysToRemove);
        }
    }

    _normalizeEntriesForImport(configKey, entry, options = {}) {
        if (!entry || typeof entry !== 'object') return [];
        if (configKey === 'iconCache') {
            return this._normalizeIconCacheEntriesForImport(entry, options.iconCacheLookup);
        }
        return [entry];
    }

    _normalizeIconCacheEntriesForImport(rawEntry, lookup) {
        const blob = rawEntry.blob;
        if (!(blob instanceof Blob) || blob.size <= 0) {
            return [];
        }

        const sourceUrl = normalizeIconCacheUrl(
            rawEntry.sourceUrl || rawEntry.iconUrl || rawEntry.url || ''
        );
        const now = Date.now();
        const cachedAt =
            Number.isFinite(rawEntry.cachedAt) && rawEntry.cachedAt > 0 ? rawEntry.cachedAt : now;
        const lastAccessedAt =
            Number.isFinite(rawEntry.lastAccessedAt) && rawEntry.lastAccessedAt > 0
                ? rawEntry.lastAccessedAt
                : cachedAt;
        const size =
            Number.isFinite(rawEntry.size) && rawEntry.size > 0 ? rawEntry.size : blob.size;

        const candidateKeys = this._resolveIconCacheKeysForImport(rawEntry, lookup, sourceUrl);
        if (candidateKeys.length === 0) {
            return [];
        }

        return candidateKeys.map((cacheKey) => ({
            cacheKey,
            blob,
            sourceUrl: sourceUrl || '',
            sourceKind: rawEntry.sourceKind || 'legacy',
            mimeType: rawEntry.mimeType || blob.type || '',
            width: Number(rawEntry.width) || 0,
            height: Number(rawEntry.height) || 0,
            score: Number(rawEntry.score) || 0,
            purpose: rawEntry.purpose || '',
            discoveryVersion: Number(rawEntry.discoveryVersion) || 0,
            cachedAt,
            lastAccessedAt,
            size
        }));
    }

    _resolveIconCacheKeysForImport(rawEntry, lookup, sourceUrl = '') {
        const keys = new Set();
        const addKey = (value) => {
            const s = typeof value === 'string' ? value.trim() : '';
            if (!s) return;
            keys.add(s);
        };

        const modernCacheKey = this._toModernIconCacheKey(rawEntry.cacheKey);
        const modernIdKey = this._toModernIconCacheKey(rawEntry.id);
        const hasModernKey = Boolean(modernCacheKey || modernIdKey);

        addKey(rawEntry.cacheKey);
        addKey(modernIdKey);

        const pageUrl = normalizeIconCacheUrl(
            rawEntry.pageUrl || rawEntry.page || rawEntry.linkUrl || ''
        );
        if (pageUrl) {
            addKey(
                buildIconCacheKey(
                    pageUrl,
                    rawEntry.customIconUrl || rawEntry.icon || sourceUrl || ''
                )
            );
            if (sourceUrl) {
                addKey(buildIconCacheKey(pageUrl, sourceUrl));
            }
        }

        if (lookup && lookup.byPageUrl && pageUrl) {
            const byPage = lookup.byPageUrl.get(pageUrl);
            if (byPage) addKey(byPage);
        }

        let matchedByIconUrl = false;
        if (lookup && sourceUrl && lookup.byIconUrl) {
            const byIcon = lookup.byIconUrl.get(sourceUrl);
            if (byIcon) {
                matchedByIconUrl = byIcon.size > 0;
                for (const key of byIcon) addKey(key);
            }
        }

        const hostname = this._normalizeHostname(
            rawEntry.hostname ||
                rawEntry.domain ||
                rawEntry.host ||
                rawEntry.id ||
                pageUrl ||
                sourceUrl
        );

        if (!hasModernKey && !matchedByIconUrl && lookup && hostname && lookup.byHostname) {
            const byHost = lookup.byHostname.get(hostname);
            if (byHost) {
                for (const key of byHost) addKey(key);
            }
        }

        return [...keys];
    }

    _toModernIconCacheKey(value) {
        if (typeof value !== 'string') return '';
        const trimmed = value.trim();
        if (!trimmed) return '';
        if (trimmed.startsWith('v2|p:')) {
            return trimmed;
        }
        return '';
    }

    _normalizeHostname(value) {
        if (!value || typeof value !== 'string') return '';
        const trimmed = value.trim();
        if (!trimmed) return '';

        const stripWww = (hostname) => hostname.replace(/^www\./i, '').toLowerCase();
        try {
            const normalizedUrl = normalizeIconCacheUrl(trimmed);
            if (normalizedUrl) {
                const parsed = new URL(normalizedUrl);
                return stripWww(parsed.hostname || '');
            }
        } catch {}

        const safe = trimmed
            .replace(/^[a-z]+:\/\//i, '')
            .split('/')[0]
            .split(':')[0]
            .trim();
        if (!safe) return '';
        return stripWww(safe);
    }

    _buildIconCacheRestoreLookup(syncData) {
        const byHostname = new Map();
        const byIconUrl = new Map();
        const byPageUrl = new Map();

        if (!syncData || typeof syncData !== 'object') {
            return { byHostname, byIconUrl, byPageUrl };
        }

        const itemsById = new Map();
        const addItem = (id, item) => {
            if (typeof id !== 'string' || !id) return;
            if (!item || typeof item !== 'object') return;
            if (item.type === 'folder') return;
            itemsById.set(id, item);
        };

        const quicklinkIds = Array.isArray(syncData.quicklinksItems)
            ? syncData.quicklinksItems.filter(
                  (id) => typeof id === 'string' && id && id !== '__PAGE_BREAK__'
              )
            : [];

        for (const id of quicklinkIds) {
            const inlineEntry = syncData[id];
            addItem(id, inlineEntry);
        }

        const activeSetId =
            typeof syncData.quicklinksActiveSet === 'string' ? syncData.quicklinksActiveSet : '';
        if (activeSetId) {
            const indexKey = `quicklinksChunkSet_${activeSetId}_index`;
            const chunkKeys = Array.isArray(syncData[indexKey]) ? syncData[indexKey] : [];
            for (const chunkKey of chunkKeys) {
                if (
                    typeof chunkKey !== 'string' ||
                    !chunkKey.startsWith(`quicklinksChunkSet_${activeSetId}_`)
                ) {
                    continue;
                }
                const chunk = syncData[chunkKey];
                if (!chunk || typeof chunk !== 'object') continue;
                for (const [id, item] of Object.entries(chunk)) {
                    addItem(id, item);
                }
            }
        }

        for (const [id, value] of Object.entries(syncData)) {
            if (!id.startsWith('qlink_')) continue;
            addItem(id, value);
        }

        for (const item of itemsById.values()) {
            const pageUrl = normalizeIconCacheUrl(item.url || '');
            if (!pageUrl) continue;

            const customIconUrl = normalizeIconCacheUrl(item.icon || '');
            const modernKey = buildIconCacheKey(pageUrl, customIconUrl || '');
            if (!modernKey) continue;

            byPageUrl.set(pageUrl, modernKey);

            const hostname = this._normalizeHostname(pageUrl);
            if (hostname) {
                if (!byHostname.has(hostname)) byHostname.set(hostname, new Set());
                byHostname.get(hostname).add(modernKey);
            }

            if (customIconUrl) {
                if (!byIconUrl.has(customIconUrl)) byIconUrl.set(customIconUrl, new Set());
                byIconUrl.get(customIconUrl).add(modernKey);
            }
        }

        return { byHostname, byIconUrl, byPageUrl };
    }
}

let _backupManagerInstance = null;
export function getBackupManager() {
    if (!_backupManagerInstance) {
        _backupManagerInstance = new BackupManager();
    }
    return _backupManagerInstance;
}
