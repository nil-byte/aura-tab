import {
    createBackgroundSettingsDefaults,
    getSyncSettings
} from './scripts/platform/settings-contract.js';
import {
    resolveEffectiveFrequency,
    shouldRefreshBackground
} from './scripts/domains/backgrounds/refresh-policy.js';
import {
    BACKGROUND_REFRESH_REQUEST_KEY,
    createBackgroundRefreshRequest
} from './scripts/domains/backgrounds/refresh-request.js';
import {
    REFILL_PREWARM_POOL_MESSAGE,
    getStoredDisplayTargetWidth,
    refillPrewarmPool
} from './scripts/domains/backgrounds/prewarm-pool.js';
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
    syncAutoRefresh()
        .then(() => triggerPrewarmRefill())
        .catch((error) => {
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
            if (effectiveFrequency === 'tabs') {
                void triggerPrewarmRefill();
            }
            return;
        }

        const lastBackgroundChange = await readLastBackgroundChange();
        if (
            lastBackgroundChange &&
            !shouldRefreshBackground(backgroundType, effectiveFrequency, lastBackgroundChange)
        ) {
            // A successful change since the original schedule moved the deadline.
            // Re-read settings in the same chain as startup/settings changes.
            await syncAutoRefresh();
            void triggerPrewarmRefill();
            return;
        }

        try {
            await notifyRefreshBackground();
        } catch (error) {
            // The repeating alarm has already advanced. Retry the still-due handoff
            // on the next aligned deadline instead of waiting a full period.
            await syncAutoRefresh();
            throw error;
        }
        void triggerPrewarmRefill();
    } catch (error) {
        if (!isExpectedConnectionError(error)) {
            console.error('[SW] Alarm handler error:', error);
        }
    }
});

browserServices.runtime.onMessage?.addListener?.((message) => {
    if (message?.type !== REFILL_PREWARM_POOL_MESSAGE) return false;
    void triggerPrewarmRefill({ targetWidth: message.targetWidth, source: message.source });
    return false;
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

async function readLastBackgroundChange() {
    try {
        const data = await browserServices.storage?.local?.get?.({
            lastBackgroundChange: null
        });
        return data?.lastBackgroundChange ?? null;
    } catch {
        return null;
    }
}

async function triggerPrewarmRefill({ targetWidth: targetWidthOverride, source } = {}) {
    try {
        const { backgroundSettings: settings } = await getSyncSettings({
            backgroundSettings: null
        });
        const backgroundType = settings?.type || 'files';
        if (source && source !== backgroundType) return;
        const effectiveFrequency = resolveEffectiveFrequency(
            backgroundType,
            settings?.frequency || 'never'
        );
        if (
            backgroundType === 'files' ||
            backgroundType === 'color' ||
            backgroundType === 'bing' ||
            effectiveFrequency === 'never'
        ) {
            return;
        }
        const targetWidth =
            Number.isFinite(targetWidthOverride) && targetWidthOverride > 0
                ? targetWidthOverride
                : await getStoredDisplayTargetWidth();
        const apiKey = settings?.apiKeys?.[backgroundType] || '';
        await refillPrewarmPool({
            source: backgroundType,
            apiKey,
            targetWidth
        });
    } catch (error) {
        if (!isExpectedConnectionError(error)) {
            console.warn('[SW] Prewarm pool refill skipped:', error?.message || error);
        }
    }
}

function computeAlignedDelayMinutes(
    effectiveInterval,
    backgroundType,
    lastBackgroundChange,
    periodInMinutes
) {
    const lastTs = lastBackgroundChange ? new Date(lastBackgroundChange).getTime() : NaN;
    if (effectiveInterval === 'hour') {
        if (!Number.isFinite(lastTs)) {
            return Math.min(3, periodInMinutes);
        }
        const remainingMs = lastTs + 60 * 60 * 1000 - Date.now();
        if (remainingMs <= 60_000) return 1;
        return Math.min(periodInMinutes, Math.ceil(remainingMs / 60_000));
    }

    if (effectiveInterval === 'day') {
        if (backgroundType === 'bing') {
            const now = new Date();
            const nextMidnight = new Date(now);
            nextMidnight.setHours(24, 0, 5, 0);
            const remainingMs = nextMidnight.getTime() - now.getTime();
            return Math.max(1, Math.min(periodInMinutes, Math.ceil(remainingMs / 60_000)));
        }
        if (!Number.isFinite(lastTs)) {
            return Math.min(3, periodInMinutes);
        }
        const remainingMs = lastTs + 24 * 60 * 60 * 1000 - Date.now();
        if (remainingMs <= 60_000) return 1;
        return Math.min(periodInMinutes, Math.ceil(remainingMs / 60_000));
    }

    return Math.min(3, periodInMinutes);
}

async function applyAutoRefresh(interval, backgroundType) {
    const effectiveInterval = resolveEffectiveFrequency(backgroundType, interval);

    if (
        effectiveInterval === 'never' ||
        effectiveInterval === 'tabs' ||
        backgroundType === 'files' ||
        backgroundType === 'color'
    ) {
        await browserServices.alarms.clear(ALARM_NAME);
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
            await browserServices.alarms.clear(ALARM_NAME);
            return;
    }

    const lastBackgroundChange = await readLastBackgroundChange();
    const delayInMinutes = computeAlignedDelayMinutes(
        effectiveInterval,
        backgroundType,
        lastBackgroundChange,
        periodInMinutes
    );

    // Chrome MV3 minimum interval is 1 minute, all values here satisfy this
    await browserServices.alarms.create(ALARM_NAME, {
        periodInMinutes,
        delayInMinutes
    });
}
