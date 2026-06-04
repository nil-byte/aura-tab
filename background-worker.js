import { restoreToolbarIcon } from './scripts/platform/toolbar-icon-service.js';
import { createBackgroundSettingsDefaults } from './scripts/platform/settings-contract.js';
import { resolveEffectiveFrequency } from './scripts/domains/backgrounds/refresh-policy.js';
import { browserServices } from './scripts/platform/browser-services.js';

const ALARM_NAME = 'refreshBackground';
const SHOW_CHANGELOG_MESSAGE = 'showChangelog';
const NEWTAB_PAGE_PATH = 'newtab.html';
let autoRefreshSyncChain = Promise.resolve();

browserServices.runtime.addInstalledListener(async (details) => {
    try {
        // Clear old timers, resync
        await browserServices.alarms.clear(ALARM_NAME);
        await syncAutoRefresh();

        // Initialize default settings on first install
        if (details.reason === 'install') {
            const { backgroundSettings } = await browserServices.storage.sync.get({ backgroundSettings: undefined });
            if (!backgroundSettings) {
                await browserServices.storage.sync.set({
                    backgroundSettings: createBackgroundSettingsDefaults()
                });
            }
        }

        // Restore custom toolbar icons (after install/update)
        restoreToolbarIcon().catch(error => {
            console.error('[SW] toolbar icon restore on install:', error);
        });

        // Trigger changelog notification broadcast after update
        if (details.reason === 'update') {
            try {
                const version = browserServices.runtime.getManifest()?.version || '';
                await browserServices.runtime.sendMessage({ type: SHOW_CHANGELOG_MESSAGE, version });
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
    restoreToolbarIcon().catch(error => {
        console.error('[SW] toolbar icon restore on startup:', error);
    });
    syncAutoRefresh().catch(error => {
        console.error('[SW] onStartup error:', error);
    });
});

browserServices.alarms.addListener(async (alarm) => {
    if (alarm.name !== ALARM_NAME) return;

    try {
        const { backgroundSettings } = await browserServices.storage.sync.get({ backgroundSettings: null });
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

browserServices.action.addClickListener(async () => {
    try {
        await browserServices.tabs.create({
            url: browserServices.runtime.getUrl(NEWTAB_PAGE_PATH),
            active: true
        });
    } catch (error) {
        console.error('[SW] action click open newtab error:', error);
    }
});

browserServices.storage.addChangeListener((changes, areaName) => {
    if (areaName === 'local' && changes.toolbarIconConfig) {
        restoreToolbarIcon().catch(error => {
            console.error('[SW] toolbar icon update on storage change:', error);
        });
        return;
    }

    if (areaName !== 'sync' || !changes.backgroundSettings) return;

    const { oldValue, newValue } = changes.backgroundSettings;
    const newSettings = newValue;
    if (!newSettings || typeof newSettings !== 'object') return;

    const oldFreq = (oldValue && typeof oldValue === 'object') ? oldValue.frequency : undefined;
    const newFreq = newSettings.frequency;
    const oldType = (oldValue && typeof oldValue === 'object') ? oldValue.type : undefined;
    const newType = newSettings.type;
    if (oldFreq === newFreq && oldType === newType) return;

    syncAutoRefresh().catch(error => {
        console.error('[SW] Storage change sync error:', error);
    });
});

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
            const { backgroundSettings } = await browserServices.storage.sync.get({ backgroundSettings: null });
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

    // First clear existing timers
    await browserServices.alarms.clear(ALARM_NAME);

    // These cases do not need background timers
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
