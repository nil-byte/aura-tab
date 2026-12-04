import {
    createBackgroundSettingsDefaults,
    getSyncSettings
} from './scripts/platform/settings-contract.js';
import { resolveEffectiveFrequency } from './scripts/domains/backgrounds/refresh-policy.js';
import {
    BACKGROUND_REFRESH_REQUEST_KEY,
    createBackgroundRefreshRequest
} from './scripts/domains/backgrounds/refresh-request.js';
import {
    browserServices,
    registerHistorySearchWorker
} from './scripts/platform/browser-services.js';
import { SYNC_DOC_KEYS } from './scripts/platform/storage-model.js';
import { IS_SAFARI } from './scripts/platform/target.js';
import { registerFaviconWorker } from './scripts/platform/favicon-worker.js';

const ALARM_NAME = 'refreshBackground';
const SHOW_CHANGELOG_MESSAGE = 'showChangelog';
const NEWTAB_PAGE_PATH = 'newtab.html';
let autoRefreshSyncChain = Promise.resolve();

browserServices.runtime.addInstalledListener(async (details) => {
    try {
        await browserServices.alarms.clear(ALARM_NAME);
        await syncAutoRefresh();

        if (details.reason === 'install' && !(await hasStoredBackgroundSettings())) {
            await browserServices.storage.sync.set({
                backgroundSettings: createBackgroundSettingsDefaults()
            });
        }

        if (details.reason === 'update') {
            try {
                const version = browserServices.runtime.getManifest()?.version || '';
                await browserServices.runtime.sendMessage({
                    type: SHOW_CHANGELOG_MESSAGE,
                    version
                });
            } catch (error) {
                if (!isExpectedConnectionError(error)) {
                    console.error('[SW] showChangelog broadcast error:', error);
                }
            }
        }
    } catch (error) {
        console.error('[SW] onInstalled error:', error);
    }
});

browserServices.runtime.addStartupListener(() => {
    syncAutoRefresh().catch((error) => {
        console.error('[SW] onStartup error:', error);
    });
});

browserServices.alarms.addListener(async (alarm) => {
    if (alarm.name !== ALARM_NAME) return;

    try {
        const { backgroundSettings } = await getSyncSettings({
            backgroundSettings: null
        });
        const backgroundType = backgroundSettings?.type || 'files';
        const effectiveFrequency = resolveEffectiveFrequency(
            backgroundType,
            backgroundSettings?.frequency || 'never'
        );

        // Local images and solid colors do not need timed refresh
        if (backgroundType === 'files' || backgroundType === 'color') {
            return;
        }
        if (effectiveFrequency === 'never' || effectiveFrequency === 'tabs') {
            return;
        }

        await notifyRefreshBackground();
    } catch (error) {
        if (!isExpectedConnectionError(error)) {
            console.error('[SW] Alarm handler error:', error);
        }
    }
});

if (browserServices.capabilities.offscreenFavicon) {
    registerFaviconWorker();
}

if (!IS_SAFARI) {
    registerHistorySearchWorker();
}

if (IS_SAFARI) {
    // Safari has no new tab override fallback in the toolbar; the button opens Aura Tab directly.
    browserServices.action.addClickListener(async () => {
        try {
            const url = browserServices.runtime.getUrl(NEWTAB_PAGE_PATH);
            await browserServices.tabs.create({
                url,
                active: true
            });
        } catch (error) {
            console.error('[SW] action click open newtab error:', error);
        }
    });
}

browserServices.storage.addChangeListener((changes, areaName) => {
    if (areaName !== 'sync' || !changes.backgroundSettings) return;

    const { oldValue, newValue } = changes.backgroundSettings;
    const newSettings = newValue;
    if (!newSettings || typeof newSettings !== 'object') return;

    const oldFreq = oldValue && typeof oldValue === 'object' ? oldValue.frequency : undefined;
    const newFreq = newSettings.frequency;
    const oldType = oldValue && typeof oldValue === 'object' ? oldValue.type : undefined;
    const newType = newSettings.type;
    if (oldFreq === newFreq && oldType === newType) return;

    syncAutoRefresh().catch((error) => {
        console.error('[SW] Storage change sync error:', error);
    });
});

async function hasStoredBackgroundSettings() {
    if (IS_SAFARI) {
        const existing = await browserServices.api.storage?.sync?.get?.(SYNC_DOC_KEYS.appSettings);
        return Boolean(existing?.[SYNC_DOC_KEYS.appSettings]);
    }
    const { backgroundSettings } = await browserServices.storage.sync.get({
        backgroundSettings: undefined
    });
    return Boolean(backgroundSettings);
}

function isExpectedConnectionError(error) {
    if (!error) return false;
    const message = error.message || String(error);
    return (
        message.includes('Could not establish connection') ||
        message.includes('Receiving end does not exist') ||
        message.includes('The message port closed')
    );
}

async function notifyRefreshBackground() {
    if (IS_SAFARI) {
        // Safari background pages cannot reliably message suspended new tab pages; hand off through storage.
        await browserServices.storage.local.set({
            [BACKGROUND_REFRESH_REQUEST_KEY]: createBackgroundRefreshRequest('alarm')
        });
        return;
    }
    try {
        await browserServices.runtime.sendMessage({ type: ALARM_NAME });
    } catch (error) {
        if (!isExpectedConnectionError(error)) {
            throw error;
        }
    }
}

async function syncAutoRefresh() {
    autoRefreshSyncChain = autoRefreshSyncChain
        .then(async () => {
            const { backgroundSettings } = await getSyncSettings({
                backgroundSettings: null
            });
            const interval = backgroundSettings?.frequency || 'never';
            const backgroundType = backgroundSettings?.type || 'files';
            await applyAutoRefresh(interval, backgroundType);
        })
        .catch((error) => {
            console.error('[SW] syncAutoRefresh error:', error);
        });

    return autoRefreshSyncChain;
}

async function applyAutoRefresh(interval, backgroundType) {
    const effectiveInterval = resolveEffectiveFrequency(backgroundType, interval);

    await browserServices.alarms.clear(ALARM_NAME);

    if (
        effectiveInterval === 'never' ||
        effectiveInterval === 'tabs' ||
        backgroundType === 'files' ||
        backgroundType === 'color'
    ) {
        return;
    }

    let periodInMinutes;
    switch (effectiveInterval) {
        case 'hour':
            periodInMinutes = 60;
            break;
        case 'day':
            periodInMinutes = 24 * 60;
            break;
        default:
            return;
    }

    // Chrome MV3 minimum interval is 1 minute, all values here satisfy this
    await browserServices.alarms.create(ALARM_NAME, {
        periodInMinutes,
        // Set initial trigger delay to avoid triggering immediately after startup
        delayInMinutes: Math.min(3, periodInMinutes)
    });
}
