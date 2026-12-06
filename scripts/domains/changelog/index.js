import { browserServices } from '../../platform/browser-services.js';
import { normalizeLocaleForChangelog, loadChangelogData, pickChangelogItems } from './utils.js';

const LAST_SEEN_VERSION_KEY = 'changelog:lastSeenVersion';
const SHOW_CHANGELOG_MESSAGE = 'showChangelog';

async function shouldShowVersion(version) {
    const v = String(version || '');
    if (!v) return false;
    const { [LAST_SEEN_VERSION_KEY]: lastSeen = '' } = await browserServices.storage.local.get({
        [LAST_SEEN_VERSION_KEY]: ''
    });
    return v !== lastSeen;
}

let runtimeHandler = null;
let languageBound = false;
let viewModulePromise = null;
let loadedView = null;
let presentedVersion = '';
const versionsLoading = new Set();

function loadChangelogView() {
    if (!viewModulePromise) {
        viewModulePromise = import('./view.js')
            .then((mod) => {
                loadedView = mod;
                return mod;
            })
            .catch((error) => {
                viewModulePromise = null;
                throw error;
            });
    }
    return viewModulePromise;
}

function getVersion() {
    const m = browserServices.runtime.getManifest();
    return (m && m.version) || '';
}

function getUiLang() {
    return normalizeLocaleForChangelog(
        document.documentElement.lang || browserServices.i18n.getUILanguage()
    );
}

export async function initChangelog() {
    const version = getVersion();

    // Listen for language changes to refresh open changelog in real-time
    if (!languageBound) {
        languageBound = true;
        window.addEventListener('languageChanged', (e) => {
            if (!loadedView?.isVisible?.()) return;
            void loadChangelogData()
                .then((data) => {
                    if (!loadedView?.isVisible?.()) return;
                    const newLocale = normalizeLocaleForChangelog(
                        e.detail.locale || document.documentElement.lang
                    );
                    // Use currently displayed version (may be historical), fallback to current version if unavailable
                    const currentV =
                        document
                            .querySelector('.changelog-version')
                            ?.textContent?.split(' ')
                            .pop() || version;
                    const sel = pickChangelogItems(data, currentV, newLocale);
                    loadedView.updateContent({
                        items: sel.items,
                        version: currentV
                    });
                })
                .catch(() => {});
        });
    }

    if (runtimeHandler) {
        browserServices.runtime.onMessage?.removeListener?.(runtimeHandler);
    }
    runtimeHandler = (msg) => {
        if (!msg || msg.type !== SHOW_CHANGELOG_MESSAGE) return false;
        void showVersion(String(msg.version || version || ''));
        return false;
    };
    browserServices.runtime.onMessage?.addListener?.(runtimeHandler);
    await showVersion(version);
}

async function showVersion(version) {
    // Startup and the worker may announce the release on either side of the first render.
    if (version === presentedVersion || versionsLoading.has(version)) return;
    versionsLoading.add(version);
    try {
        if (!(await shouldShowVersion(version))) return;
        const data = await loadChangelogData();
        if (!Object.hasOwn(data, version)) return;
        const view = await loadChangelogView();
        const { items, moreUrl } = pickChangelogItems(data, version, getUiLang());
        view.mount({
            version,
            items,
            moreUrl,
            onClose: async () => {
                await browserServices.storage.local.set({ [LAST_SEEN_VERSION_KEY]: version });
            },
            onMore: () => openChangelogTab()
        });
        presentedVersion = version;
    } catch (error) {
        console.warn('[Aura Tab] Failed to show changelog:', error);
    } finally {
        versionsLoading.delete(version);
    }
}

async function openChangelogTab() {
    try {
        // Loaded on demand: the settings window is not part of the first paint.
        const { initMacSettings } = await import('../settings/window.js');
        const macSettingsWindow = initMacSettings();
        macSettingsWindow.open();
        // Prefer menu click selection to avoid calling private methods directly
        const clickSelect = () => {
            const btn = document.querySelector(
                '#macSettingsMenu .mac-menu-item[data-menu="changelog"]'
            );
            if (btn) btn.click();
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(clickSelect);
        } else {
            setTimeout(clickSelect, 0);
        }
    } catch {
        // ignore
    }
}
