import { BaseBackupManager, LOCAL_FILES_IDB_CONFIG } from './backup-core.js';
import { browserServices } from './browser-services.js';
import { splitLibraryItemsByKind } from './storage-model.js';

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

    async _smartRestoreStorage(areaName, newData) {
        const area =
            areaName === 'sync' ? browserServices.storage.sync : browserServices.storage.local;
        await area.clear?.();
        await area.set(newData);
    }
}

let _backupManagerInstance = null;
export function getBackupManager() {
    if (!_backupManagerInstance) {
        _backupManagerInstance = new BackupManager();
    }
    return _backupManagerInstance;
}
