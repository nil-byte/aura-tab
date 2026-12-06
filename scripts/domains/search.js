import { modalLayer } from '../platform/modal-layer.js';
import { DisposableComponent } from '../platform/lifecycle.js';
import { t } from '../platform/i18n.js';
import { SYNC_SETTINGS_DEFAULTS, getSyncSettings } from '../platform/settings-contract.js';
import { browserServices as defaultBrowserServices } from '../platform/browser-services.js';
import { ONLINE_SUGGESTIONS_KEY } from '../platform/search-settings.js';
import { resolveBackdropTone } from '../shared/color.js';
import { SearchAssist } from './search-assist.js';
import { createEngineIconSvg } from './search-engine-icons.js';

const MODAL_ID = 'engine-switcher';

class Search extends DisposableComponent {
    constructor(services = defaultBrowserServices) {
        super();
        this.services = services;
        this.searchInput = document.getElementById('searchInput');
        this.searchEngineBtn = document.getElementById('searchEngineBtn');
        this.searchContainer = document.querySelector('.search-container');

        this.overlay = document.getElementById('engineSwitcherOverlay');
        this.switcher = document.getElementById('engineSwitcher');
        this.engineButtonsContainer = document.getElementById('engineSwitcherButtons');
        this._engineBtns = [];
        this._engineButtonsRendered = false;

        this.currentEngine = 'default';
        this.openInNewTab = false;
        this.selectedIndex = 0;
        this.isOpen = false;
        this._enginePreferenceVersion = 0;
        this._tabPreferenceVersion = 0;
        this._assistSheetOpen = false;
        this._assistSheetHeight = 0;
        this._switcherAttached = false;
        this._switcherSheetHeight = 0;
        this._keepLiftOnSwitcher = false;

        this._storageManager = null;

        // 'default' label comes from i18n; other engine labels are proper brand names
        this.searchEngines = {
            default: { labelKey: 'searchEngineDefault', searchUrl: '' },
            google: {
                label: 'Google',
                searchUrl: 'https://www.google.com/search?q='
            },
            bing: { label: 'Bing', searchUrl: 'https://www.bing.com/search?q=' },
            baidu: { label: 'Baidu', searchUrl: 'https://www.baidu.com/s?wd=' },
            duckduckgo: {
                label: 'DuckDuckGo',
                searchUrl: 'https://duckduckgo.com/?q='
            },
            yahoo: {
                label: 'Yahoo',
                searchUrl: 'https://search.yahoo.com/search?p='
            },
            yandex: {
                label: 'Yandex',
                searchUrl: 'https://yandex.com/search/?text='
            },
            ecosia: {
                label: 'Ecosia',
                searchUrl: 'https://www.ecosia.org/search?q='
            },
            brave: {
                label: 'Brave',
                searchUrl: 'https://search.brave.com/search?q='
            },
            naver: {
                label: 'Naver',
                searchUrl: 'https://search.naver.com/search.naver?query='
            },
            sogou: { label: 'Sogou', searchUrl: 'https://www.sogou.com/web?query=' }
        };
    }

    get engineBtns() {
        if (!this._engineButtonsRendered && this.engineButtonsContainer && !this.isDestroyed) {
            this.renderEngineButtons();
        }
        return this._engineBtns;
    }

    set engineBtns(value) {
        this._engineBtns = Array.isArray(value) ? value : [];
    }

    /**
     * Get localized label for a search engine
     */
    _getEngineLabel(engine) {
        if (engine.labelKey) {
            return t(engine.labelKey);
        }
        return engine.label;
    }

    init() {
        if (this.isDestroyed || this.isInitialized) return;

        this._updateEngineTriggerUi();
        this.loadSavedPreferences();
        this.assist = new SearchAssist({
            container: this.searchContainer,
            input: this.searchInput,
            events: this._events,
            search: this.services.search,
            awaitingOnlineConsent: this.services.search.suggestionsAvailable === true,
            onSelect: (row) => {
                if (row.kind === 'history') {
                    this.services.openUrl(row.url, { newTab: this.openInNewTab });
                } else {
                    void this.executeSearch(row.title);
                }
            },
            onSheetChange: (open, height) => this._setAssistSheet(open, height)
        });
        this._bindEvents();
        this._initStorageListener();
        this._applyInitialBackdropTone();
        this._events.add(window, 'background:applied', (e) => {
            this._backdropZones = e?.detail?.zones || null;
            this._applyBackdropTone(e?.detail?.zones?.center || e?.detail?.color);
        });
        this._events.add(window, 'background:filters-changed', (e) =>
            this._applyBackdropTone(
                this._backdropZones?.center || this._backdropColor,
                e.detail?.overlay
            )
        );
        if (this.assist.panel && this.services.search.historyAvailable) {
            this._addDisposable(
                this.services.search.onHistoryAccessAdded?.(() => {
                    this.assist?.handleHistoryAccessGranted?.();
                })
            );
            this._addDisposable(
                this.services.search.onHistoryAccessRemoved?.(() => {
                    if (this.assist.history) this.assist.dismiss();
                })
            );
        }
        if (this.assist.panel && this.services.search.suggestionsAvailable) {
            const revision = (this._assistPreferenceVersion ??= 0);
            const finishOnlineInitialization = (value) => {
                if (!this.isDestroyed && revision === this._assistPreferenceVersion) {
                    this.assist.finishOnlineInitialization(value);
                }
            };
            void this.services.storage.local.get({ [ONLINE_SUGGESTIONS_KEY]: false }).then(
                (settings) => finishOnlineInitialization(settings?.[ONLINE_SUGGESTIONS_KEY]),
                () => finishOnlineInitialization(false)
            );
        }

        // Listen for language changes to re-render engine buttons only if already rendered
        this._events.add(window, 'languageChanged', () => {
            if (this._engineButtonsRendered) {
                this.renderEngineButtons();
            } else {
                this._updateEngineTriggerUi();
            }
        });

        this._markInitialized();
    }

    renderEngineButtons() {
        if (!this.engineButtonsContainer) return;

        this._engineButtonsRendered = true;
        const fragment = document.createDocumentFragment();
        const btns = Object.entries(this.searchEngines).map(([key, engine]) => {
            const btn = document.createElement('button');
            btn.className = 'engine-btn';
            btn.dataset.engine = key;
            btn.tabIndex = 0;
            btn.type = 'button';

            const iconWrap = document.createElement('span');
            iconWrap.className = 'engine-btn-icon';
            iconWrap.setAttribute('aria-hidden', 'true');
            iconWrap.append(createEngineIconSvg(key, { size: 24 }));

            const label = document.createElement('span');
            label.className = 'engine-btn-label';
            label.textContent = this._getEngineLabel(engine);

            const indicator = document.createElement('span');
            indicator.className = 'engine-btn-indicator';
            indicator.setAttribute('aria-hidden', 'true');

            btn.append(iconWrap, label, indicator);
            fragment.appendChild(btn);
            return btn;
        });

        this.engineButtonsContainer.replaceChildren(fragment);
        this._engineBtns = btns;

        this._engineBtns.forEach((btn, index) => {
            const on = btn.dataset.engine === this.currentEngine;
            btn.classList.toggle('selected', on);
            if (on) this.selectedIndex = index;
            btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        this._updateEngineTriggerUi();
    }

    _applyInitialBackdropTone() {
        try {
            const styles = getComputedStyle(document.documentElement);
            const color =
                styles.getPropertyValue('--ct-wallpaper-color-center').trim() ||
                styles.getPropertyValue('--ct-wallpaper-color').trim();
            if (color) this._applyBackdropTone(color);
        } catch {}
    }

    _applyBackdropTone(color, overlayAlpha) {
        this._backdropColor = color;
        if (!Number.isFinite(overlayAlpha)) {
            try {
                overlayAlpha =
                    parseFloat(
                        getComputedStyle(document.documentElement).getPropertyValue('--bg-overlay')
                    ) || 0;
            } catch {}
        }
        const tone = resolveBackdropTone(color, { threshold: 0.14, overlayAlpha });
        for (const el of [this.searchContainer, this.switcher]) {
            if (!el) continue;
            if (tone) {
                el.dataset.backdropTone = tone;
            } else {
                delete el.dataset.backdropTone;
            }
        }
    }

    _setAssistSheet(open, height) {
        this._assistSheetOpen = Boolean(open);
        this._assistSheetHeight = this._assistSheetOpen ? Math.max(0, Math.ceil(height || 0)) : 0;
        this._syncSheetSurface();
    }

    _syncSheetSurface() {
        const switcherSheet = this.isOpen && this._switcherAttached;
        const sheetOpen = this._assistSheetOpen || switcherSheet;
        const height = this._assistSheetOpen
            ? this._assistSheetHeight
            : switcherSheet
              ? this._switcherSheetHeight
              : 0;
        if (this.searchContainer) {
            this.searchContainer.classList.toggle('is-sheet-open', sheetOpen);
            this.searchContainer.classList.toggle('is-switcher-open', this.isOpen);
            this.searchContainer.classList.toggle(
                'keep-lift',
                this.isOpen && this._keepLiftOnSwitcher
            );
            if (sheetOpen && height > 0) {
                this.searchContainer.style.setProperty('--search-sheet-ext', `${height}px`);
            } else {
                this.searchContainer.style.removeProperty('--search-sheet-ext');
            }
        }
        this.searchContainer
            ?.closest('.layout-container')
            ?.classList.toggle('has-assist-open', sheetOpen);
    }

    _updateEngineTriggerUi() {
        const engineKey = Object.hasOwn(this.searchEngines, this.currentEngine)
            ? this.currentEngine
            : 'default';
        const engine = this.searchEngines[engineKey];
        const engineLabel = engine ? this._getEngineLabel(engine) : '';
        if (this.searchEngineBtn) {
            const nextIcon = createEngineIconSvg(engineKey, {
                size: 21,
                className: 'search-engine-icon'
            });
            const existingIcon = this.searchEngineBtn.querySelector('.search-engine-icon');
            if (existingIcon) {
                existingIcon.replaceWith(nextIcon);
            } else {
                this.searchEngineBtn.prepend(nextIcon);
            }
            this.searchEngineBtn.dataset.engineIcon = engineKey;
            this.searchEngineBtn.setAttribute('aria-expanded', String(this.isOpen));
            const baseLabel = t('ariaSwitchEngine');
            const fullLabel =
                engineKey !== 'default' && engineLabel
                    ? `${baseLabel} (${engineLabel})`
                    : baseLabel;
            this.searchEngineBtn.setAttribute('aria-label', fullLabel);
            this.searchEngineBtn.title = fullLabel;
        }
    }

    _getTargetRestBarRect() {
        const barRect = this.searchContainer?.getBoundingClientRect();
        if (!barRect) return null;
        let currentTy = 0;
        try {
            const tf = getComputedStyle(this.searchContainer).transform;
            if (tf && tf !== 'none') {
                const match = tf.match(/matrix\(([^)]+)\)/);
                if (match) {
                    const parts = match[1].split(',').map((n) => parseFloat(n.trim()));
                    if (parts.length === 6 && Number.isFinite(parts[5])) currentTy = parts[5];
                }
            }
        } catch {}
        const targetTy = -2;
        const deltaY = targetTy - currentTy;
        if (!Number.isFinite(deltaY) || Math.abs(deltaY) > 6 || !barRect.width) {
            return barRect;
        }
        return {
            left: barRect.left,
            top: barRect.top + deltaY,
            bottom: barRect.bottom + deltaY,
            width: barRect.width,
            height: barRect.height
        };
    }

    _positionSwitcher() {
        if (!this.switcher || !this.searchContainer) return;
        const barRect = this._getTargetRestBarRect();
        if (!barRect || (!barRect.width && !barRect.height)) {
            this._switcherAttached = true;
            this._switcherSheetHeight = 0;
            return;
        }

        const margin = 12;
        const gap = 8;
        const viewportW = window.innerWidth || document.documentElement.clientWidth || 1024;
        const viewportH = window.innerHeight || document.documentElement.clientHeight || 768;
        const targetWidth = Math.min(Math.round(barRect.width), viewportW - margin * 2);

        this.switcher.style.width = `${targetWidth}px`;
        this.switcher.dataset.placement = 'below';
        this.switcher.classList.add('is-measuring');
        const switcherRect = this.switcher.getBoundingClientRect();
        this.switcher.classList.remove('is-measuring');

        const width = switcherRect.width || targetWidth;
        const height = switcherRect.height || 156;

        const spaceBelow = viewportH - barRect.bottom - margin;
        const spaceAbove = barRect.top - gap - margin;
        const openUpward = height > spaceBelow && height <= spaceAbove;

        const left = Math.max(
            margin,
            Math.min(Math.round(barRect.left), viewportW - width - margin)
        );
        const rawBottom = Math.round(barRect.bottom);
        let top;
        if (openUpward) {
            this.switcher.dataset.placement = 'above';
            top = Math.max(margin, Math.round(barRect.top) - height - gap);
            this._switcherAttached = false;
            this._switcherSheetHeight = 0;
        } else {
            const fitsFlush = rawBottom + height <= viewportH - margin;
            this.switcher.dataset.placement = fitsFlush ? 'below' : 'standalone';
            top = fitsFlush ? rawBottom : Math.max(margin, viewportH - height - margin);
            this._switcherAttached = fitsFlush;
            this._switcherSheetHeight = fitsFlush ? Math.ceil(height) : 0;
        }

        const btnRect = this.searchEngineBtn?.getBoundingClientRect();
        const anchorCenterX =
            btnRect && btnRect.width ? btnRect.left + btnRect.width / 2 : left + 28;
        const originX = Math.max(16, Math.min(anchorCenterX - left, width - 16));

        this.switcher.style.left = `${Math.round(left)}px`;
        this.switcher.style.top = `${Math.round(top)}px`;
        this.switcher.style.transformOrigin = `${Math.round(originX)}px ${openUpward ? '100%' : '0%'}`;
    }

    _bindEvents() {
        this._events.add(this.searchInput, 'keydown', (e) => this.handleSearch(e));
        this._events.add(this.searchInput, 'focus', () => {
            this.searchContainer.classList.add('focused');
        });
        this._events.add(this.searchInput, 'blur', () => {
            this.searchContainer.classList.remove('focused');
        });

        this._events.add(this.searchContainer, 'click', (e) => {
            if (!e.target.closest('.search-engine-wrapper, [data-search-assist]')) {
                this.searchInput.focus();
            }
        });
        this._events.add(this.searchContainer, 'search:hidden', () => {
            if (this.isOpen) this.closeSwitcher(false, { restoreFocus: false });
        });

        this._events.add(this.searchEngineBtn, 'click', (e) => {
            e.stopPropagation();
            if (this.isOpen) {
                this.closeSwitcher(false);
            } else {
                this.openSwitcher();
            }
        });

        if (this.engineButtonsContainer) {
            this._events.add(this.engineButtonsContainer, 'click', async (e) => {
                const btn = e.target.closest('.engine-btn');
                if (!btn) return;

                const index = this.engineBtns.indexOf(btn);
                if (index !== -1) {
                    const saved = await this.selectEngine(index);
                    if (saved) this.closeSwitcher(true);
                }
            });

            let lastPointerX = -1;
            let lastPointerY = -1;
            this._events.add(this.engineButtonsContainer, 'mousemove', (e) => {
                if (e.clientX === lastPointerX && e.clientY === lastPointerY) return;
                lastPointerX = e.clientX;
                lastPointerY = e.clientY;
                const btn = e.target.closest('.engine-btn');
                if (!btn) return;

                const index = this.engineBtns.indexOf(btn);
                if (index !== -1 && index !== this.selectedIndex) {
                    this.updateHighlight(index);
                }
            });
        }

        const realignSearchSurfaces = () => {
            if (this.isOpen) {
                this._positionSwitcher();
                this._syncSheetSurface();
            }
            if (this._assistSheetOpen) this.assist.syncSheet(true);
        };
        this._events.add(window, 'resize', realignSearchSurfaces);
        const layout = this.searchContainer.closest('.layout-container');
        if (layout) {
            const onLayoutSettled = (event) => {
                if (event.target === layout && event.propertyName === 'transform')
                    realignSearchSurfaces();
            };
            this._events.add(layout, 'transitionend', onLayoutSettled);
            this._events.add(layout, 'transitioncancel', onLayoutSettled);
        }
        this._events.add(document, 'keydown', (e) => this.handleKeyNavigation(e));
    }

    _initStorageListener() {
        this._storageManager = this._getStorageManager();

        this._storageManager.register('search-sync', (changes, areaName) => {
            if (areaName === 'local' && changes[ONLINE_SUGGESTIONS_KEY]) {
                this._assistPreferenceVersion = (this._assistPreferenceVersion ?? 0) + 1;
                this.assist.setOnline(changes[ONLINE_SUGGESTIONS_KEY].newValue);
            }
            if (areaName !== 'sync') return;

            if (changes.searchOpenInNewTab) {
                this._tabPreferenceVersion++;
                this.setOpenInNewTab(Boolean(changes.searchOpenInNewTab.newValue));
            }

            if (changes.preferredSearchEngine) {
                const engine = changes.preferredSearchEngine.newValue;
                if (typeof engine === 'string') {
                    this._enginePreferenceVersion++;
                    this.setSearchEngine(engine);
                }
            }
        });
    }

    async loadSavedPreferences() {
        const engineVersion = this._enginePreferenceVersion;
        const tabVersion = this._tabPreferenceVersion;
        try {
            const settings = await getSyncSettings({
                preferredSearchEngine: SYNC_SETTINGS_DEFAULTS.preferredSearchEngine,
                searchOpenInNewTab: SYNC_SETTINGS_DEFAULTS.searchOpenInNewTab
            });
            if (this.isDestroyed) return;
            if (tabVersion === this._tabPreferenceVersion) {
                this.setOpenInNewTab(settings.searchOpenInNewTab);
            }
            if (engineVersion === this._enginePreferenceVersion) {
                this.setSearchEngine(settings.preferredSearchEngine);
            }
        } catch {
            // Ignore storage errors
        }
    }

    setOpenInNewTab(openInNewTab) {
        this.openInNewTab = Boolean(openInNewTab);
    }

    setSearchEngine(engine) {
        if (!Object.hasOwn(this.searchEngines, engine)) return;
        if (engine !== this.currentEngine) this.assist?.dismiss();
        this.currentEngine = engine;
        const engineKeys = Object.keys(this.searchEngines);
        const keyIndex = engineKeys.indexOf(engine);
        if (keyIndex !== -1) {
            this.selectedIndex = keyIndex;
        }

        this._engineBtns.forEach((btn, index) => {
            if (btn.dataset.engine === engine) {
                btn.classList.add('selected');
                this.selectedIndex = index;
            } else {
                btn.classList.remove('selected');
            }
            btn.setAttribute('aria-pressed', btn.dataset.engine === engine ? 'true' : 'false');
        });
        this._updateEngineTriggerUi();
    }

    openSwitcher() {
        if (this.isOpen || this.isDestroyed) return;
        this.assist?.dismiss();
        if (!this._engineButtonsRendered) {
            this.renderEngineButtons();
        }

        this._keepLiftOnSwitcher = Boolean(this.searchContainer?.classList.contains('focused'));
        this.isOpen = true;
        this._positionSwitcher();
        this.overlay.classList.add('active');
        this.overlay.setAttribute('aria-hidden', 'false');
        this._syncSheetSurface();
        this._updateEngineTriggerUi();

        modalLayer.register(
            MODAL_ID,
            modalLayer.constructor.LEVEL.CONTEXT_MENU,
            this.overlay,
            (event) => this.closeSwitcher(false, { restoreFocus: event?.key === 'Escape' }),
            { hitTestElement: this.switcher, zIndexElement: this.overlay }
        );

        this.engineBtns.forEach((btn, index) => {
            const on = btn.dataset.engine === this.currentEngine;
            btn.classList.toggle('selected', on);
            btn.setAttribute('aria-pressed', on ? 'true' : 'false');
            if (on) this.selectedIndex = index;
        });

        const selectedBtn = this.engineBtns[this.selectedIndex];
        if (selectedBtn) {
            selectedBtn.focus();
        }
    }

    closeSwitcher(saveSelection = false, { restoreFocus = true } = {}) {
        if (!this.isOpen) return;

        this.isOpen = false;
        this._switcherAttached = false;
        this._switcherSheetHeight = 0;
        this._keepLiftOnSwitcher = false;
        this.overlay.classList.remove('active');

        // Move focus out before aria-hidden: Esc/outside-dismiss can leave focus on .engine-btn otherwise.
        if (this.overlay.contains(document.activeElement)) {
            if (restoreFocus) {
                this.searchInput?.focus();
            } else {
                /** @type {HTMLElement} */ (document.activeElement).blur();
            }
        }

        this.overlay.setAttribute('aria-hidden', 'true');
        this._syncSheetSurface();
        this._updateEngineTriggerUi();

        modalLayer.unregister(MODAL_ID);

        if (!saveSelection) {
            this.loadSavedPreferences();
        }
    }

    async selectEngine(index) {
        if (index < 0 || index >= this.engineBtns.length) return false;

        const engine = this.engineBtns[index].dataset.engine;
        try {
            await this.services.storage.sync.set({ preferredSearchEngine: engine });
            this._enginePreferenceVersion++;
            this.setSearchEngine(engine);
            return true;
        } catch (error) {
            console.error('[Search] Failed to save preferred engine:', error);
            this.setSearchEngine(this.currentEngine);
            return false;
        }
    }

    updateHighlight(index) {
        if (index < 0 || index >= this.engineBtns.length) return;

        this.selectedIndex = index;

        this.engineBtns.forEach((btn, i) => {
            btn.classList.toggle('selected', i === index);
            // aria-pressed reflects committed selection (currentEngine), not hover/keyboard preview ring.
            btn.setAttribute(
                'aria-pressed',
                btn.dataset.engine === this.currentEngine ? 'true' : 'false'
            );
        });
    }

    _getSwitcherColumns() {
        try {
            const templateCols = getComputedStyle(this.engineButtonsContainer)?.gridTemplateColumns;
            if (templateCols && templateCols !== 'none') {
                const count = templateCols.trim().split(/\s+/).length;
                if (count >= 1 && count <= 12) return count;
            }
        } catch {}
        const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
        return vw <= 560 ? 4 : 6;
    }

    async handleKeyNavigation(e) {
        if (!this.isOpen || !this.engineBtns.length) return;
        const total = this.engineBtns.length;
        const cols = this._getSwitcherColumns();
        const currentRow = Math.floor(this.selectedIndex / cols);
        const lastRow = Math.floor((total - 1) / cols);

        switch (e.key) {
            case 'ArrowLeft':
                e.preventDefault();
                e.stopPropagation();
                this.navigatePrev();
                break;

            case 'ArrowRight':
                e.preventDefault();
                e.stopPropagation();
                this.navigateNext();
                break;

            case 'ArrowDown': {
                e.preventDefault();
                e.stopPropagation();
                const nextIndex =
                    currentRow < lastRow
                        ? Math.min(total - 1, this.selectedIndex + cols)
                        : this.selectedIndex % cols;
                this.updateHighlight(nextIndex);
                this.engineBtns[nextIndex]?.focus();
                break;
            }

            case 'ArrowUp': {
                e.preventDefault();
                e.stopPropagation();
                const prevIndex =
                    this.selectedIndex - cols >= 0
                        ? this.selectedIndex - cols
                        : Math.min(total - 1, lastRow * cols + (this.selectedIndex % cols));
                this.updateHighlight(prevIndex);
                this.engineBtns[prevIndex]?.focus();
                break;
            }

            case 'Home':
                e.preventDefault();
                e.stopPropagation();
                this.updateHighlight(0);
                this.engineBtns[0]?.focus();
                break;

            case 'End':
                e.preventDefault();
                e.stopPropagation();
                this.updateHighlight(total - 1);
                this.engineBtns[total - 1]?.focus();
                break;

            case 'Tab':
                e.preventDefault();
                e.stopPropagation();
                if (e.shiftKey) {
                    this.navigatePrev();
                } else {
                    this.navigateNext();
                }
                break;

            case ' ':
            case 'Enter':
                e.preventDefault();
                e.stopPropagation();
                if (await this.selectEngine(this.selectedIndex)) {
                    this.closeSwitcher(true);
                }
                break;
        }
    }

    navigateNext() {
        const nextIndex = (this.selectedIndex + 1) % this.engineBtns.length;
        this.updateHighlight(nextIndex);
        this.engineBtns[nextIndex].focus();
    }

    navigatePrev() {
        const prevIndex =
            (this.selectedIndex - 1 + this.engineBtns.length) % this.engineBtns.length;
        this.updateHighlight(prevIndex);
        this.engineBtns[prevIndex].focus();
    }

    async handleSearch(e) {
        if (
            this.searchContainer?.hasAttribute('inert') ||
            this.isOpen ||
            e.isComposing ||
            e.keyCode === 229 ||
            this.assist?.handleKey(e)
        )
            return;
        if (e.key !== 'Enter') return;

        const query = this.searchInput.value.trim();
        if (!query) return;

        await this.executeSearch(query);
    }

    async executeSearch(query) {
        await this.services.search.execute({
            query,
            engineKey: this.currentEngine,
            engineMap: this.searchEngines,
            openInNewTab: this.openInNewTab
        });
    }

    destroy() {
        if (this.isDestroyed) return;
        this.assist?.destroy();

        if (this.isOpen) {
            this.closeSwitcher(false);
        }

        this.searchInput = null;
        this.searchEngineBtn = null;
        this.searchContainer = null;
        this.overlay = null;
        this.switcher = null;
        this.engineButtonsContainer = null;
        this._engineBtns = [];
        this._engineButtonsRendered = false;

        super.destroy();
    }
}

export function initSearch(services = defaultBrowserServices) {
    const search = new Search(services);
    search.init();
    return search;
}
