import { MacWindowBase } from '../../platform/mac-window-base.js';
import { t, tOr, initHtmlI18n } from '../../platform/i18n.js';
import { enhancePopupSelects } from '../../shared/mac-popup-select.js';
import {
    registerGeneralContent,
    registerAboutContent,
    registerChangelogContent
} from './content-core.js';
import { registerAppearanceContent } from './content-appearance.js';
import { registerDockContent } from './content-dock.js';
import { registerDataContent } from './content-data.js';

const MENU_ITEMS = [
    {
        key: 'general',
        icon: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7.04 7.04 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.48.41l-.36 2.54c-.59.24-1.13.56-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87a.48.48 0 0 0 .12.61l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.49.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.48-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.03-1.58ZM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2Z"/>
        </svg>`,
        labelKey: 'macSettingsGeneral'
    },
    {
        key: 'appearance',
        icon: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Zm0-5a1 1 0 0 1 1 1v1.5a1 1 0 1 1-2 0V3a1 1 0 0 1 1-1Zm0 17.5a1 1 0 0 1 1 1V22a1 1 0 1 1-2 0v-1.5a1 1 0 0 1 1-1ZM4.93 4.93a1 1 0 0 1 1.41 0l1.06 1.06a1 1 0 1 1-1.41 1.41L4.93 6.34a1 1 0 0 1 0-1.41Zm11.67 11.67a1 1 0 0 1 1.41 0l1.06 1.06a1 1 0 1 1-1.41 1.41l-1.06-1.06a1 1 0 0 1 0-1.41ZM2 12a1 1 0 0 1 1-1h1.5a1 1 0 1 1 0 2H3a1 1 0 0 1-1-1Zm16.5 0a1 1 0 0 1 1-1H21a1 1 0 1 1 0 2h-1.5a1 1 0 0 1-1-1ZM4.93 19.07a1 1 0 0 1 0-1.41l1.06-1.06a1 1 0 1 1 1.41 1.41l-1.06 1.06a1 1 0 0 1-1.41 0Zm11.67-11.67a1 1 0 0 1 0-1.41l1.06-1.06a1 1 0 1 1 1.41 1.41l-1.06 1.06a1 1 0 0 1-1.41 0Z"/>
        </svg>`,
        labelKey: 'macSettingsAppearance'
    },
    {
        key: 'dock',
        icon: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm2 11.5a1 1 0 0 0 0 2h12a1 1 0 1 0 0-2H6Z"/>
        </svg>`,
        labelKey: 'macSettingsDock'
    },
    {
        key: 'data',
        icon: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M4 4a2 2 0 0 0-2 2v2a1 1 0 0 0 1 1h18a1 1 0 0 0 1-1V6a2 2 0 0 0-2-2H4Zm-1 7v7a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7H3Zm6 3a1 1 0 0 1 1-1h4a1 1 0 1 1 0 2h-4a1 1 0 0 1-1-1Z"/>
        </svg>`,
        labelKey: 'macSettingsData'
    },
    {
        key: 'about',
        icon: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 4.8a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5Zm1.25 10.45a1 1 0 1 1-2 0v-5a1 1 0 1 1 2 0v5Z"/>
        </svg>`,
        labelKey: 'macSettingsAbout'
    },
    {
        key: 'changelog',
        icon: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 2a10 10 0 1 0 10 10A10.01 10.01 0 0 0 12 2Zm3.7 13.7a1 1 0 0 1-1.4 0l-3-3A1 1 0 0 1 11 12V7a1 1 0 0 1 2 0v4.59l2.7 2.7a1 1 0 0 1 0 1.41Z"/>
        </svg>`,
        labelKey: 'macSettingsChangelog'
    }
];

export class MacSettingsWindow extends MacWindowBase {
    constructor() {
        super();

        // Settings window specific state
        this._selectedMenu = 'general';

        // Content renderer mapping
        this._contentRenderers = new Map();
        this._renderSequence = 0;

        // Initialize
        this._init();
    }

    _getModalId() {
        return 'mac-settings';
    }

    _getOverlayId() {
        return 'macSettingsOverlay';
    }

    _getWindowId() {
        return 'macSettingsWindow';
    }

    _getTitlebarSelector() {
        return '#macSettingsTitlebar';
    }

    _getResizeHandlesSelector() {
        return '.mac-resize-handle';
    }

    _getResizeOptions() {
        return {
            minWidth: 680,
            minHeight: 480,
            maxWidth: 1160,
            maxHeight: 860
        };
    }

    _getOpenEventName() {
        return 'mac-settings:open';
    }

    _getCloseEventName() {
        return 'mac-settings:close';
    }

    _onAfterOpen() {
        this._renderContent(this._selectedMenu);
    }

    _onAfterClose() {
        this._renderSequence += 1;
    }

    _resetState() {
        this._selectedMenu = 'general';
        this._isExpanded = false;
        this._window?.classList.remove('is-expanded');
        const menu = this._window?.querySelector('#macSettingsMenu');
        if (menu) {
            menu.querySelectorAll('.mac-menu-item').forEach((item) => {
                const isActive = item.dataset.menu === 'general';
                item.classList.toggle('active', isActive);
                item.setAttribute('aria-selected', String(isActive));
            });
        }

        const title = this._window?.querySelector('#macSettingsTitle');
        if (title) {
            title.textContent = t('macSettingsGeneral');
        }
        this._window?.querySelector('#macSettingsHeaderActions')?.replaceChildren();
    }

    _init() {
        this._renderWindowContent();
        if (!this._initializeBase()) {
            return;
        }
        this._bindSettingsEvents();
        initHtmlI18n(this._window);
    }

    _renderWindowContent() {
        const windowEl = document.getElementById(this._getWindowId());
        if (!windowEl) return;

        windowEl.innerHTML = `
            <!-- Title Bar (Drag Area) -->
            <div class="mac-titlebar mac-settings-titlebar" id="macSettingsTitlebar">
                <div class="mac-window-controls">
                    <button type="button" class="mac-window-btn mac-window-btn--close" id="macSettingsClose" aria-label="${t('ariaClose')}"></button>
                    <button type="button" class="mac-window-btn mac-window-btn--minimize" id="macSettingsMinimize" aria-label="${t('ariaMinimize')}"></button>
                    <button type="button" class="mac-window-btn mac-window-btn--expand" id="macSettingsExpand" data-i18n="ariaExpand" data-i18n-attr="aria-label" aria-label=""></button>
                </div>
            </div>

            <!-- Sidebar -->
            <div class="mac-sidebar mac-settings-sidebar">
                <nav class="mac-sidebar-menu mac-settings-menu" id="macSettingsMenu" role="tablist">
                    ${this._renderMenuItems()}
                </nav>
            </div>

            <!-- Content Area -->
            <div class="mac-content mac-settings-content">
                <div class="mac-content-header mac-settings-content-header">
                    <h1 class="mac-content-title mac-settings-content-title" id="macSettingsTitle" data-i18n="macSettingsGeneral"></h1>
                    <div class="mac-content-header-actions" id="macSettingsHeaderActions"></div>
                </div>
                <div class="mac-content-body mac-settings-content-body" id="macSettingsContentBody">
                    <!-- Content dynamically filled by _renderContent() -->
                </div>
            </div>

            <!-- Resize Handles -->
            <div class="mac-resize-handle mac-resize-handle--e" data-resize="e"></div>
            <div class="mac-resize-handle mac-resize-handle--s" data-resize="s"></div>
            <div class="mac-resize-handle mac-resize-handle--se" data-resize="se"></div>
        `;
    }

    _renderMenuItems() {
        return MENU_ITEMS.map(
            (item) => `
            <button class="mac-menu-item${item.key === this._selectedMenu ? ' active' : ''}"
                    data-menu="${item.key}"
                    role="tab"
                    aria-selected="${item.key === this._selectedMenu}"
                    aria-controls="macSettingsContentBody">
                <span class="mac-menu-item-badge mac-menu-item-badge--${item.key}" aria-hidden="true">${item.icon}</span>
                <span class="mac-menu-item-label" data-i18n="${item.labelKey}"></span>
            </button>
        `
        ).join('');
    }

    _bindSettingsEvents() {
        if (!this._window) return;
        this._events.add(window, 'languageChanged', () => {
            initHtmlI18n(this._window);
            this._renderContent(this._selectedMenu);
        });

        const menu = this._window.querySelector('#macSettingsMenu');
        if (menu) {
            this._events.add(menu, 'click', (e) => {
                const item = e.target.closest('.mac-menu-item');
                if (item && item.dataset.menu) {
                    this._selectMenu(item.dataset.menu);
                }
            });
            this._bindSidebarKeyboardNav(menu, '.mac-menu-item', (item) => {
                if (item.dataset.menu) {
                    this._selectMenu(item.dataset.menu);
                }
            });
        }

        const contentBody = this._window.querySelector('#macSettingsContentBody');
        const contentRoot = this._window.querySelector('.mac-settings-content');
        this._bindScrollEdge(contentBody, contentRoot);
    }

    registerContentRenderer(menuKey, renderer) {
        this._contentRenderers.set(menuKey, renderer);
    }

    _selectMenu(menuKey) {
        if (menuKey === this._selectedMenu) return;

        this._selectedMenu = menuKey;
        const menu = this._window?.querySelector('#macSettingsMenu');
        if (menu) {
            menu.querySelectorAll('.mac-menu-item').forEach((item) => {
                const isActive = item.dataset.menu === menuKey;
                item.classList.toggle('active', isActive);
                item.setAttribute('aria-selected', String(isActive));
            });
        }

        const title = this._window?.querySelector('#macSettingsTitle');
        if (title) {
            const menuItem = MENU_ITEMS.find((m) => m.key === menuKey);
            if (menuItem?.labelKey) {
                title.dataset.i18n = menuItem.labelKey;
            } else {
                delete title.dataset.i18n;
            }
            title.textContent = tOr(menuItem?.labelKey, menuKey);
        }

        this._renderContent(menuKey);
    }

    _renderContent(menuKey) {
        const container = this._window?.querySelector('#macSettingsContentBody');
        if (!container) return;
        container.scrollTop = 0;
        this._window?.querySelector('.mac-settings-content')?.classList.remove('is-scrolled');
        const headerActions = this._window?.querySelector('#macSettingsHeaderActions') || null;
        headerActions?.replaceChildren();

        const renderId = ++this._renderSequence;
        const renderRoot = document.createElement('div');
        renderRoot.className = 'mac-settings-render-root';
        renderRoot.style.display = 'contents';
        container.replaceChildren(renderRoot);
        const isCurrent = () =>
            renderId === this._renderSequence &&
            this._selectedMenu === menuKey &&
            renderRoot.isConnected;
        const renderer = this._contentRenderers.get(menuKey);
        // Every menu registers a renderer (content-*.js); nothing to draw until it has.
        if (renderer) {
            const context = { menuKey, isCurrent, headerActions };
            const finish = () => {
                if (isCurrent()) {
                    initHtmlI18n(renderRoot);
                    if (headerActions) {
                        initHtmlI18n(headerActions);
                    }
                    enhancePopupSelects(renderRoot);
                }
            };
            const fail = (error) => {
                if (!isCurrent()) return;
                console.error('[MacSettingsWindow] Failed to render settings content:', error);
                renderRoot.innerHTML = `
                    <div class="mac-settings-placeholder">
                        <p>${t('macSettingsContentLoadError')}</p>
                    </div>
                `;
                initHtmlI18n(renderRoot);
            };
            try {
                const result = renderer(renderRoot, context);
                if (result && typeof result.then === 'function') {
                    result.then(finish).catch(fail);
                } else {
                    finish();
                }
            } catch (error) {
                fail(error);
            }
        }
    }
}

let _instance = null;

export function getMacSettingsWindow() {
    if (!_instance) {
        _instance = new MacSettingsWindow();
    }
    return _instance;
}

export function initMacSettings() {
    const window = getMacSettingsWindow();
    registerGeneralContent(window);
    registerAppearanceContent(window);
    registerDockContent(window);
    registerDataContent(window);
    registerAboutContent(window);
    registerChangelogContent(window);
    return window;
}
