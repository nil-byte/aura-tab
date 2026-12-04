import { BaseBackupManager, LOCAL_FILES_IDB_CONFIG } from './backup-core.js';
import { browserServices } from './browser-services.js';
import {
    applyLegacyLocalPatch,
    applyLegacySyncPatch,
    isManagedSyncKey,
    splitLibraryItemsByKind,
    SYNC_DOC_KEYS
} from './storage-model.js';
import { assertSyncBudget } from './sync-budget.js';

// Safari backup format. Storage layouts differ per platform, so backups record
// the platform that wrote them and are only restored on the same platform.
const BACKUP_PLATFORM = 'safari';
const IDB_CONFIGS = {
    localFiles: LOCAL_FILES_IDB_CONFIG
};
const IDB_PATH_MAP = {
    localFiles: 'local-media'
};
const EXPORT_STAGES = [
    {
        configKey: 'localFiles',
        stage: 'localMedia',
        basePath: 'idb/local-media',
        startPercent: 10,
        spanPercent: 70
    }
];
const RESTORE_STAGES = [
    {
        configKey: 'localFiles',
        stage: 'restoreLocalMedia',
        basePath: 'idb/local-media',
        startPercent: 65,
        spanPercent: 25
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
        const { localItems: localLibraryItems } = splitLibraryItemsByKind(
            localData.libraryItems ?? {}
        );
        return {
            currentBackground: localData.currentBackground ?? null,
            lastBackgroundChange: localData.lastBackgroundChange ?? null,
            lastBackgroundColor: localData.lastBackgroundColor ?? null,
            backgroundFiles: localData.backgroundFiles ?? {},
            libraryItems: localLibraryItems,
            libraryItemsWriteId: localData.libraryItemsWriteId ?? null
        };
    }

    async _smartRestoreStorage(areaName, newData, preservedKeys) {
        const rawArea = browserServices.api.storage[areaName];
        const current = await rawArea.get(null);
        let updates;
        if (areaName === 'sync') {
            // Replace managed settings from defaults, retaining legacy WebDAV in the cloud shard.
            const { appSettings, cloudConfig, quicklinksLayout } = SYNC_DOC_KEYS;
            const docs = applyLegacySyncPatch(
                { [cloudConfig]: current[cloudConfig] },
                { backgroundSettings: {}, ...newData }
            );
            updates = Object.fromEntries(
                Object.entries(newData).filter(([key]) => !isManagedSyncKey(key))
            );
            for (const key of [appSettings, cloudConfig, quicklinksLayout]) {
                updates[key] = docs[key];
            }
            await assertSyncBudget(rawArea, updates, () => current);
        } else {
            const { docs, passthrough } = applyLegacyLocalPatch({}, newData);
            updates = { ...passthrough, ...docs };
        }
        await rawArea.set(updates);
        const staleKeys = Object.keys(current).filter(
            (key) => !Object.hasOwn(updates, key) && !preservedKeys.includes(key)
        );
        if (staleKeys.length) await rawArea.remove(staleKeys);
    }
}

let _backupManagerInstance = null;
export function getBackupManager() {
    if (!_backupManagerInstance) {
        _backupManagerInstance = new BackupManager();
    }
    return _backupManagerInstance;
}
