// Chrome and Safari persist data differently (flat keys + icon/asset caches vs. sharded documents),
// so each platform keeps its own backup implementation behind this entry point.
import { IS_SAFARI } from './target.js';
import * as chromeBackup from './backup-manager.chrome.js';
import * as safariBackup from './backup-manager.safari.js';

const impl = IS_SAFARI ? safariBackup : chromeBackup;

export const BackupManager = impl.BackupManager;
export const getBackupManager = impl.getBackupManager;
