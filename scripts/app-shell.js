import './platform/browser-api.js';
import { initBackgroundSystem, backgroundSystem } from './domains/backgrounds/controller.js';
import { initLayout } from './domains/layout.js';
import { initClock } from './domains/clock.js';
import { initSearch } from './domains/search.js';
import { initQuickLinks } from './domains/quicklinks/index.js';
import { initHtmlI18n, initLanguage } from './platform/i18n.js';
import { initMacSettings } from './domains/settings/window.js';
import { libraryStore } from './domains/backgrounds/library-store.js';
import { initChangelog } from './domains/changelog/index.js';
import { getSyncSettings } from './platform/settings-contract.js';
import { browserServices } from './platform/browser-services.js';

const FIRST_PAINT_API_KEY = '__AURA_FIRST_PAINT__';
const FIRST_PAINT_DISARM_TIMEOUT_MS = 3000;

function getFirstPaintApi() {
    const api = globalThis[FIRST_PAINT_API_KEY];
    return api && typeof api === 'object' ? api : null;
}

async function whenDomReady() {
    if (document.readyState === 'loading') {
        await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    }
}

export class AppShell {
    async init() {
        const firstPaintApi = getFirstPaintApi();
        firstPaintApi?.armFirstPaint?.();

        let firstPaintDisarmed = false;
        const disarmFirstPaint = () => {
            if (firstPaintDisarmed) return;
            firstPaintDisarmed = true;
            firstPaintApi?.disarmFirstPaint?.();
        };

        const disarmAfterBackgroundPaint = () => {
            if (typeof requestAnimationFrame !== 'function') {
                setTimeout(disarmFirstPaint, 0);
                return;
            }

            requestAnimationFrame(() => {
                requestAnimationFrame(disarmFirstPaint);
            });
        };

        window.addEventListener('background:applied', disarmAfterBackgroundPaint, { once: true });
        setTimeout(disarmFirstPaint, FIRST_PAINT_DISARM_TIMEOUT_MS);

        await whenDomReady();
        await initLanguage();
        await this.#initTheme();
        initHtmlI18n();
        void initChangelog();
        void initBackgroundSystem().catch((error) => {
            console.error('[Aura Tab] background init failed:', error);
            disarmFirstPaint();
        });

        initLayout({ backgroundSystem });
        initClock();
        initSearch(browserServices);

        this.#schedule(() => {
            void (async () => {
                await initQuickLinks();
                void libraryStore.init().catch(() => {});
                const macWindow = initMacSettings();
                const settingsBtn = document.getElementById('settingsBtn');
                settingsBtn?.addEventListener('click', (event) => {
                    event.preventDefault();
                    macWindow?.toggle?.();
                });
            })().catch((error) => {
                console.error('[Aura Tab] quicklinks/settings init failed:', error);
            });
        });
    }

    async #initTheme() {
        const apply = (theme) => {
            document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
        };

        try {
            const { uiTheme } = await getSyncSettings({ uiTheme: undefined });
            apply(uiTheme);
        } catch (error) {
            console.warn('[Aura Tab] theme init failed:', error);
        }

        browserServices.storage.addChangeListener((changes, areaName) => {
            if (areaName !== 'sync' || !changes.uiTheme) return;
            apply(changes.uiTheme.newValue);
        });
    }

    #schedule(fn) {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(fn, { timeout: 1200 });
            return;
        }

        setTimeout(fn, 0);
    }
}
