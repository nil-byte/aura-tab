import { initBackgroundSystem, backgroundSystem } from './domains/backgrounds/controller.js';
import { initLayout } from './domains/layout.js';
import { initClock } from './domains/clock.js';
import { initSearch } from './domains/search.js';
import { initQuickLinks } from './domains/quicklinks/index.js';
import { initHtmlI18n, initLanguage } from './platform/i18n.js';
import { libraryStore } from './domains/backgrounds/library-store.js';
import { initChangelog } from './domains/changelog/index.js';
import { getSyncSettings } from './platform/settings-contract.js';
import { browserServices } from './platform/browser-services.js';
import { afterFirstPaint } from './shared/idle.js';

const FIRST_PAINT_API_KEY = '__AURA_FIRST_PAINT__';
// The settings window is ~250KB of code nobody needs for the first
// paint: load it on first use, and warm it up once the page has painted and gone idle.

function loadSettingsWindow() {
    return import('./domains/settings/window.js').then((m) => m.initMacSettings());
}
const FIRST_PAINT_DISARM_TIMEOUT_MS = 3000;

function getFirstPaintApi() {
    const api = globalThis[FIRST_PAINT_API_KEY];
    return api && typeof api === 'object' ? api : null;
}

async function whenDomReady() {
    if (document.readyState === 'loading') {
        await new Promise((resolve) =>
            document.addEventListener('DOMContentLoaded', resolve, { once: true })
        );
    }
}

export class AppShell {
    constructor() {
        this._initialized = false;
        this._initPromise = null;
        this._settingsButtonBound = false;
    }

    async init() {
        if (this._initialized) return;
        if (this._initPromise) return this._initPromise;

        this._initPromise = this.#runInit();
        try {
            await this._initPromise;
            this._initialized = true;
        } finally {
            this._initPromise = null;
        }
    }

    async #runInit() {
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
        const themeReady = this.#initTheme();
        await initLanguage();
        initHtmlI18n();
        void initBackgroundSystem().catch((error) => {
            console.error('[Aura Tab] background init failed:', error);
            disarmFirstPaint();
        });
        await themeReady;
        void initChangelog();

        initLayout({ backgroundSystem });
        initClock();
        initSearch(browserServices);
        this.#bindSettingsButton();

        this.#schedule(() => {
            void Promise.resolve()
                .then(() => initQuickLinks())
                .catch((error) => {
                    console.error('[Aura Tab] quicklinks init failed:', error);
                });
        });
        // Resuming wallpaper downloads does not depend on the quicklinks sync store.
        afterFirstPaint(() => {
            void libraryStore.init().catch(() => {});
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

    #bindSettingsButton() {
        if (this._settingsButtonBound) return;
        const settingsBtn = document.getElementById('settingsBtn');
        if (!settingsBtn) return;

        this._settingsButtonBound = true;
        settingsBtn.addEventListener('click', (event) => {
            event.preventDefault();
            loadSettingsWindow()
                .then((macWindow) => macWindow?.toggle?.())
                .catch((error) => console.error('[Aura Tab] settings init failed:', error));
        });
        afterFirstPaint(() => {
            void import('./domains/settings/window.js').catch(() => {});
        });
    }

    #schedule(fn) {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(fn, { timeout: 300 });
            return;
        }

        setTimeout(fn, 0);
    }
}
