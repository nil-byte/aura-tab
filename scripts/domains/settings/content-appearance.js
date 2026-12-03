import { t } from '../../platform/i18n.js';
import { backgroundSystem } from '../backgrounds/controller.js';
import { toast } from '../../shared/toast.js';
import { enhancePopupSelects, syncPopupSelect } from '../../shared/mac-popup-select.js';
import {
    SYNC_SETTINGS_DEFAULTS,
    createBackgroundSettingsDefaults,
    getSyncSettings
} from '../../platform/settings-contract.js';
import {
    patchBackgroundSettings as rawPatchBackgroundSettings,
    patchSyncSettings as rawPatchSyncSettings
} from '../../platform/settings-repo.js';

async function patchBackgroundSettings(patch) {
    try {
        return await rawPatchBackgroundSettings(patch);
    } catch (error) {
        console.error('[settings:appearance] patchBackgroundSettings failed:', error);
        toast(t('settingsSaveFailed'));
        return null;
    }
}

async function patchSyncSettings(patch) {
    try {
        return await rawPatchSyncSettings(patch);
    } catch (error) {
        console.error('[settings:appearance] patchSyncSettings failed:', error);
        toast(t('settingsSaveFailed'));
        return null;
    }
}

let _activeAppearanceContainer = null;
let _appearanceGlobalListenersBound = false;

function _ensureAppearanceGlobalListeners() {
    if (_appearanceGlobalListenersBound) return;
    _appearanceGlobalListenersBound = true;

    window.addEventListener('background:localfiles-changed', () => {
        if (!_activeAppearanceContainer?.isConnected) {
            _activeAppearanceContainer = null;
            return;
        }
        void _loadLocalFiles(_activeAppearanceContainer);
    });

    window.addEventListener('background:applied', () => {
        if (!_activeAppearanceContainer?.isConnected) {
            _activeAppearanceContainer = null;
            return;
        }
        void _loadLocalFiles(_activeAppearanceContainer);
    });

    window.addEventListener('mac-settings:close', () => {
        _activeAppearanceContainer = null;
    });
}

const API_KEY_MAX_LENGTH = 256;
const API_KEY_SOURCES = ['unsplash', 'pixabay', 'pexels'];
const ONLINE_SOURCES = [...API_KEY_SOURCES, 'bing'];
const BACKGROUND_APPEARANCE_DEFAULTS = createBackgroundSettingsDefaults();
const LEGACY_HIDDEN_BACKGROUND_SOURCES = new Set(['color']);

const API_LINKS = {
    unsplash: 'https://unsplash.com/developers',
    pixabay: 'https://pixabay.com/api/docs/',
    pexels: 'https://www.pexels.com/api/'
};

const POPUP_CHEVRONS_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6.25L8 3.25L11 6.25"/><path d="M5 9.75L8 12.75L11 9.75"/></svg>`;

function _renderThemePreviewGraphic(variant) {
    return `
        <span class="mac-theme-preview mac-theme-preview--${variant}" aria-hidden="true">
            <span class="mac-theme-preview-menubar"></span>
            <span class="mac-theme-preview-window">
                <span class="mac-theme-preview-sidebar">
                    <span class="mac-theme-preview-dots"><span></span><span></span><span></span></span>
                    <span class="mac-theme-preview-nav"><span></span><span></span><span></span></span>
                </span>
                <span class="mac-theme-preview-body">
                    <span class="mac-theme-preview-card"><span></span><span></span></span>
                </span>
            </span>
            <span class="mac-theme-preview-dock"><span></span><span></span><span></span><span></span></span>
        </span>
    `;
}

export function registerAppearanceContent(window) {
    window.registerContentRenderer('appearance', (container) => {
        container.innerHTML = `
            <!-- Theme Settings -->
            <div class="mac-settings-section">
                <div class="mac-settings-section-content">
                    <div class="mac-settings-row mac-settings-row--theme">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title" data-i18n="macSettingsTheme"></span>
                        </div>
                        <div class="mac-settings-row-control mac-theme-picker-control">
                            <input type="checkbox" class="mac-theme-toggle-native" id="macThemeDark" tabindex="-1" aria-hidden="true">
                            <div class="mac-theme-picker" role="radiogroup" data-i18n="macSettingsTheme" data-i18n-attr="aria-label" aria-label="">
                                <button type="button" class="mac-theme-card is-selected" data-theme-choice="light" role="radio" aria-checked="true">
                                    ${_renderThemePreviewGraphic('light')}
                                    <span class="mac-theme-card-label" data-i18n="macSettingsThemeLight"></span>
                                </button>
                                <button type="button" class="mac-theme-card" data-theme-choice="dark" role="radio" aria-checked="false">
                                    ${_renderThemePreviewGraphic('dark')}
                                    <span class="mac-theme-card-label" data-i18n="macSettingsThemeDark"></span>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Background Source -->
            <div class="mac-settings-section">
                <h3 class="mac-settings-section-title" data-i18n="settingsBgSection"></h3>
                <div class="mac-settings-section-content">
                    <div class="mac-settings-row" id="macBgSourceRow">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title" data-i18n="settingsBgSource"></span>
                        </div>
                        <div class="mac-settings-row-control">
                            <div class="mac-select">
                                <select class="mac-select-input" id="macBgSource">
                                    <option value="files" data-i18n="settingsBgSourceLocal"></option>
                                    <option value="unsplash">Unsplash</option>
                                    <option value="pixabay">Pixabay</option>
                                    <option value="pexels">Pexels</option>
                                    <option value="bing" data-i18n="settingsBgSourceBing"></option>
                                </select>
                                <span class="mac-select-arrow" aria-hidden="true">
                                    ${POPUP_CHEVRONS_SVG}
                                </span>
                            </div>
                        </div>
                    </div>

                    <!-- Auto Refresh -->
                    <div class="mac-settings-row" id="macAutoRefreshRow">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title" data-i18n="settingsBgInterval"></span>
                        </div>
                        <div class="mac-settings-row-control">
                            <div class="mac-select">
                                <select class="mac-select-input" id="macAutoRefresh">
                                    <option value="never" data-i18n="settingsBgIntervalNever"></option>
                                    <option value="tabs" data-i18n="settingsBgIntervalTab"></option>
                                    <option value="hour" data-i18n="settingsBgIntervalHour"></option>
                                    <option value="day" data-i18n="settingsBgIntervalDay"></option>
                                </select>
                                <span class="mac-select-arrow" aria-hidden="true">
                                    ${POPUP_CHEVRONS_SVG}
                                </span>
                            </div>
                        </div>
                    </div>

                    <!-- Upload Area (shown when source is local files) -->
                    <div class="mac-settings-row hidden" id="macLocalUploadRow">
                        <input type="file" id="macLocalFileInput" accept="image/*" multiple style="display: none;">
                        <div class="mac-local-files-grid" id="macLocalFilesGrid">
                            <button type="button" class="mac-local-file-add" id="macLocalUpload" data-i18n="settingsBgUploadHint" data-i18n-attr="title" title="${t('settingsBgUploadHint')}" aria-label="${t('settingsBgUploadHint')}">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <line x1="12" y1="5" x2="12" y2="19"/>
                                    <line x1="5" y1="12" x2="19" y2="12"/>
                                </svg>
                            </button>
                        </div>
                    </div>

                    <!-- API Key inputs (shown for online sources) -->
                    <!-- Unsplash API Key -->
                    <div class="mac-settings-row hidden" id="macUnsplashApiRow">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title">Unsplash <span data-i18n="settingsBgApiKey"></span></span>
                            <a href="${API_LINKS.unsplash}" target="_blank" class="mac-api-link" data-i18n="settingsBgApiKeyGet"></a>
                        </div>
                        <div class="mac-settings-row-control" style="flex: 1; max-width: 216px;">
                            <div class="mac-api-input-container">
                                <input type="password" class="mac-api-input" id="macUnsplashApiKey" data-api="unsplash" data-i18n="settingsBgApiKeyPlaceholder" data-i18n-attr="placeholder" placeholder="">
                                <button class="mac-api-toggle-btn" id="macUnsplashApiToggle" type="button" aria-label="Toggle visibility">
                                    <svg class="eye-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                                        <path class="eye-open" d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                                        <circle class="eye-open" cx="12" cy="12" r="3"/>
                                    </svg>
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- Pixabay API Key -->
                    <div class="mac-settings-row hidden" id="macPixabayApiRow">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title">Pixabay <span data-i18n="settingsBgApiKey"></span></span>
                            <a href="${API_LINKS.pixabay}" target="_blank" class="mac-api-link" data-i18n="settingsBgApiKeyGet"></a>
                        </div>
                        <div class="mac-settings-row-control" style="flex: 1; max-width: 216px;">
                            <div class="mac-api-input-container">
                                <input type="password" class="mac-api-input" id="macPixabayApiKey" data-api="pixabay" data-i18n="settingsBgApiKeyPlaceholder" data-i18n-attr="placeholder" placeholder="">
                                <button class="mac-api-toggle-btn" id="macPixabayApiToggle" type="button" aria-label="Toggle visibility">
                                    <svg class="eye-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                                        <path class="eye-open" d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                                        <circle class="eye-open" cx="12" cy="12" r="3"/>
                                    </svg>
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- Pexels API Key -->
                    <div class="mac-settings-row hidden" id="macPexelsApiRow">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title">Pexels <span data-i18n="settingsBgApiKey"></span></span>
                            <a href="${API_LINKS.pexels}" target="_blank" class="mac-api-link" data-i18n="settingsBgApiKeyGet"></a>
                        </div>
                        <div class="mac-settings-row-control" style="flex: 1; max-width: 216px;">
                            <div class="mac-api-input-container">
                                <input type="password" class="mac-api-input" id="macPexelsApiKey" data-api="pexels" data-i18n="settingsBgApiKeyPlaceholder" data-i18n-attr="placeholder" placeholder="">
                                <button class="mac-api-toggle-btn" id="macPexelsApiToggle" type="button" aria-label="Toggle visibility">
                                    <svg class="eye-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                                        <path class="eye-open" d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                                        <circle class="eye-open" cx="12" cy="12" r="3"/>
                                    </svg>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Effect Settings -->
            <div class="mac-settings-section">
                <h3 class="mac-settings-section-title" data-i18n="settingsBgEffects"></h3>
                <div class="mac-settings-section-content">
                    <!-- Overlay Opacity -->
                    <div class="mac-settings-row">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title" data-i18n="settingsBgOverlayOpacity"></span>
                        </div>
                        <div class="mac-settings-row-control" style="flex: 1; max-width: 200px;">
                            <div class="mac-slider">
                                <div class="mac-slider-track-container">
                                    <div class="mac-slider-fill" id="macOverlayFill"></div>
                                    <input type="range" class="mac-slider-input" id="macOverlaySlider" min="0" max="80" value="30" step="1">
                                </div>
                                <span class="mac-slider-value" id="macOverlayValue">30%</span>
                            </div>
                        </div>
                    </div>

                    <!-- Blur Amount -->
                    <div class="mac-settings-row">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title" data-i18n="settingsBgBlur"></span>
                        </div>
                        <div class="mac-settings-row-control" style="flex: 1; max-width: 200px;">
                            <div class="mac-slider">
                                <div class="mac-slider-track-container">
                                    <div class="mac-slider-fill" id="macBlurFill"></div>
                                    <input type="range" class="mac-slider-input" id="macBlurSlider" min="0" max="30" value="0" step="1">
                                </div>
                                <span class="mac-slider-value" id="macBlurValue">0px</span>
                            </div>
                        </div>
                    </div>

                    <!-- Texture -->
                    <div class="mac-settings-row">
                        <div class="mac-settings-row-label">
                            <span class="mac-settings-row-title" data-i18n="settingsBgTexture"></span>
                        </div>
                        <div class="mac-settings-row-control">
                            <div class="mac-texture-selector" id="macTextureSelector">
                                <button class="mac-texture-option active" data-texture="none" data-i18n="textureNone" data-i18n-attr="title" title="">
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                        <circle cx="12" cy="12" r="10"/>
                                        <path d="M4.93 4.93l14.14 14.14"/>
                                    </svg>
                                </button>
                                <button class="mac-texture-option" data-texture="grain" data-i18n="textureGrain" data-i18n-attr="title" title="">
                                    <svg viewBox="0 0 24 24" fill="currentColor">
                                        <circle cx="4" cy="4" r="1.5"/><circle cx="12" cy="4" r="1"/><circle cx="20" cy="4" r="1.5"/>
                                        <circle cx="8" cy="8" r="1"/><circle cx="16" cy="8" r="1.5"/>
                                        <circle cx="4" cy="12" r="1"/><circle cx="12" cy="12" r="1.5"/><circle cx="20" cy="12" r="1"/>
                                        <circle cx="8" cy="16" r="1.5"/><circle cx="16" cy="16" r="1"/>
                                        <circle cx="4" cy="20" r="1"/><circle cx="12" cy="20" r="1.5"/><circle cx="20" cy="20" r="1"/>
                                    </svg>
                                </button>
                                <button class="mac-texture-option" data-texture="grid" data-i18n="textureGrid" data-i18n-attr="title" title="">
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                                        <rect x="3" y="3" width="18" height="18"/>
                                        <line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/>
                                        <line x1="9" y1="3" x2="9" y2="21"/><line x1="15" y1="3" x2="15" y2="21"/>
                                    </svg>
                                </button>
                                <button class="mac-texture-option" data-texture="lines" data-i18n="textureLines" data-i18n-attr="title" title="">
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
                                        <line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
                                        <line x1="3" y1="14" x2="21" y2="14"/><line x1="3" y1="18" x2="21" y2="18"/>
                                    </svg>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        `;

        enhancePopupSelects(container);
        _bindAppearanceEvents(container);
        _loadAppearanceSettings(container);

        _activeAppearanceContainer = container;
        _ensureAppearanceGlobalListeners();
    });
}

function _syncThemeCards(container, isDark) {
    const targetChoice = isDark ? 'dark' : 'light';
    container.querySelectorAll('.mac-theme-card[data-theme-choice]').forEach((card) => {
        const isSelected = card.dataset.themeChoice === targetChoice;
        card.classList.toggle('is-selected', isSelected);
        card.setAttribute('aria-checked', String(isSelected));
    });
}

function _bindAppearanceEvents(container) {
    const themeToggle = container.querySelector('#macThemeDark');
    const themeCards = Array.from(container.querySelectorAll('.mac-theme-card[data-theme-choice]'));

    if (themeToggle) {
        themeToggle.addEventListener('change', async (e) => {
            const isDark = Boolean(e.target.checked);
            _syncThemeCards(container, isDark);
            await patchSyncSettings({ uiTheme: isDark ? 'dark' : 'light' });
        });
    }

    themeCards.forEach((card) => {
        card.addEventListener('click', () => {
            const isDark = card.dataset.themeChoice === 'dark';
            _syncThemeCards(container, isDark);
            if (themeToggle && themeToggle.checked !== isDark) {
                themeToggle.checked = isDark;
                themeToggle.dispatchEvent(new Event('change', { bubbles: true }));
            }
        });
        card.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            const idx = themeCards.indexOf(card);
            const nextCard =
                themeCards[
                    (idx + (e.key === 'ArrowRight' ? 1 : -1) + themeCards.length) %
                        themeCards.length
                ];
            nextCard?.focus();
            nextCard?.click();
        });
    });

    const bgSourceSelect = container.querySelector('#macBgSource');
    if (bgSourceSelect) {
        bgSourceSelect.addEventListener('change', async (e) => {
            const source = e.target.value;
            const patch = source === 'bing' ? { type: source, frequency: 'day' } : { type: source };
            await patchBackgroundSettings(patch);
            _updateSourceUI(container, source);
        });
    }

    const autoRefreshSelect = container.querySelector('#macAutoRefresh');
    if (autoRefreshSelect) {
        autoRefreshSelect.addEventListener('change', async (e) => {
            await patchBackgroundSettings({ frequency: e.target.value });
        });
    }

    _bindApiKeyEvents(container);

    _bindLocalFilesEvents(container);

    _bindSliderEvents(
        container,
        'macOverlaySlider',
        'macOverlayValue',
        'macOverlayFill',
        '%',
        80,
        'overlay'
    );
    _bindSliderEvents(container, 'macBlurSlider', 'macBlurValue', 'macBlurFill', 'px', 30, 'blur');

    const textureSelector = container.querySelector('#macTextureSelector');
    if (textureSelector) {
        textureSelector.addEventListener('click', async (e) => {
            const option = e.target.closest('.mac-texture-option');
            if (!option) return;

            const texture = option.dataset.texture;
            textureSelector.querySelectorAll('.mac-texture-option').forEach((opt) => {
                opt.classList.toggle('active', opt === option);
            });
            await patchBackgroundSettings({ texture: { type: texture } });
        });
    }
}

function _bindApiKeyEvents(container) {
    const apiInputs = container.querySelectorAll('.mac-api-input');
    const toggleButtons = container.querySelectorAll('.mac-api-toggle-btn');

    apiInputs.forEach((input) => {
        const apiType = input.dataset.api;

        input.addEventListener('blur', () => _saveApiKey(input, apiType));

        input.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') {
                input.blur();
            }
        });
    });

    toggleButtons.forEach((button) => {
        button.addEventListener('click', () => {
            const inputContainer = button.closest('.mac-api-input-container');
            const input = inputContainer?.querySelector('.mac-api-input');
            if (!input) return;

            const isRevealing = input.type === 'password';
            if (isRevealing) {
                input.type = 'text';
                input.value = input.dataset.value || '';
            } else {
                input.type = 'password';
                input.value = input.dataset.value ? '•'.repeat(12) : '';
            }
            const iconSvg = button.querySelector('.eye-icon');
            if (iconSvg) {
                iconSvg.innerHTML = isRevealing
                    ? '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>'
                    : '<path class="eye-open" d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle class="eye-open" cx="12" cy="12" r="3"/>';
            }
        });
    });
}

async function _saveApiKey(input, apiType) {
    const value = input.value.trim();

    if (value === '') {
        delete input.dataset.value;
        input.value = '';
        toast(t('settingsApiKeyCleared'));
        await patchBackgroundSettings({ apiKeys: { [apiType]: '' } });
        return;
    }

    if (value === input.dataset.value || value === '•'.repeat(12)) {
        return;
    }

    const safeValue = value.slice(0, API_KEY_MAX_LENGTH);
    input.dataset.value = safeValue;
    await patchBackgroundSettings({ apiKeys: { [apiType]: safeValue } });

    if (input.type === 'password') {
        input.value = '•'.repeat(12);
    }
    toast(t('settingsApiKeySaved'));
}

function _createLocalUploadTile() {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'mac-local-file-add';
    tile.id = 'macLocalUpload';
    const hint = t('settingsBgUploadHint');
    tile.dataset.i18n = 'settingsBgUploadHint';
    tile.dataset.i18nAttr = 'title';
    tile.title = hint;
    tile.setAttribute('aria-label', hint);
    tile.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="12" y1="5" x2="12" y2="19"/>
            <line x1="5" y1="12" x2="19" y2="12"/>
        </svg>
    `;
    return tile;
}

function _bindLocalFilesEvents(container) {
    const fileInput = container.querySelector('#macLocalFileInput');
    const filesGrid = container.querySelector('#macLocalFilesGrid');

    if (!fileInput || !filesGrid) return;

    fileInput.addEventListener('change', async (e) => {
        const files = e.target.files;
        if (files?.length > 0) {
            await _handleLocalFilesUpload(container, files);
        }
        fileInput.value = '';
    });

    filesGrid.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        filesGrid.classList.add('dragover');
    });

    filesGrid.addEventListener('dragleave', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!filesGrid.contains(e.relatedTarget)) {
            filesGrid.classList.remove('dragover');
        }
    });

    filesGrid.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        filesGrid.classList.remove('dragover');

        const files = e.dataTransfer?.files;
        if (files?.length > 0) {
            await _handleLocalFilesUpload(container, files);
        }
    });

    filesGrid.addEventListener('click', async (e) => {
        const addTile = e.target.closest('.mac-local-file-add');
        if (addTile) {
            fileInput.click();
            return;
        }

        const deleteBtn = e.target.closest('.mac-local-file-delete');
        const item = e.target.closest('.mac-local-file-item');

        if (deleteBtn && item) {
            e.stopPropagation();
            await _deleteLocalFile(container, item.dataset.id);
            return;
        }

        if (item) {
            await _selectLocalFile(container, item.dataset.id);
        }
    });
}

async function _handleLocalFilesUpload(container, files) {
    try {
        await backgroundSystem.whenReady();
        await backgroundSystem.addLocalFiles(files, { origin: 'mac-settings' });
        await _loadLocalFiles(container);
        toast(t('bgUploadSuccess'));
    } catch (error) {
        console.error('[MacSettings] Failed to upload local files:', error);
        toast(t('bgUploadFailed') + ': ' + (error.message || t('unknownError')));
    }
}

async function _loadLocalFiles(container) {
    const filesGrid = container.querySelector('#macLocalFilesGrid');
    if (!filesGrid) return;

    try {
        await backgroundSystem.whenReady();
        const localFiles = await backgroundSystem.getLocalFiles();
        const systemFiles = backgroundSystem.getSystemBackgrounds();

        const files = [...systemFiles, ...localFiles];

        filesGrid.innerHTML = '';

        for (const file of files) {
            const item = document.createElement('div');
            item.className = 'mac-local-file-item';
            item.dataset.id = file.id;

            const currentBg = backgroundSystem.getCurrentBackground();
            if (currentBg?.id === file.id) {
                item.classList.add('selected');
            } else if (file.file?.selected) {
                item.classList.add('selected');
            }

            const img = document.createElement('img');
            img.src = file.urls.small;
            img.alt = 'Background';
            img.loading = 'lazy';
            img.onerror = () => {
                img.remove();
                item.classList.add('broken');
            };

            item.appendChild(img);

            if (!file.isSystem) {
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'mac-local-file-delete';
                deleteBtn.innerHTML = `
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M18 6L6 18"/><path d="M6 6l12 12"/>
                    </svg>
                `;
                deleteBtn.type = 'button';
                item.appendChild(deleteBtn);
            }

            filesGrid.appendChild(item);
        }

        filesGrid.appendChild(_createLocalUploadTile());
    } catch (error) {
        console.error('[MacSettings] Failed to load local files:', error);
    }
}

async function _selectLocalFile(container, id) {
    const filesGrid = container.querySelector('#macLocalFilesGrid');
    if (!filesGrid) return;

    try {
        await backgroundSystem.whenReady();

        const localFiles = await backgroundSystem.getLocalFiles();
        const systemFiles = backgroundSystem.getSystemBackgrounds();
        const files = [...systemFiles, ...localFiles];

        const file = files.find((f) => f.id === id);
        if (!file) return;

        filesGrid.querySelectorAll('.mac-local-file-item').forEach((item) => {
            item.classList.toggle('selected', item.dataset.id === id);
        });

        await backgroundSystem.applyBackground(file);
    } catch (error) {
        console.error('[MacSettings] Failed to select local file:', error);
    }
}

async function _deleteLocalFile(container, id) {
    if (id === 'default') return;

    try {
        await backgroundSystem.whenReady();
        await backgroundSystem.deleteLocalFile(id, { origin: 'mac-settings' });
        await _loadLocalFiles(container);
    } catch (error) {
        console.error('[MacSettings] Failed to delete local file:', error);
        toast(t('bgDeleteFailed'));
    }
}

function _bindSliderEvents(container, sliderId, valueId, fillId, unit, max, settingKey, min = 0) {
    const slider = container.querySelector(`#${sliderId}`);
    const valueEl = container.querySelector(`#${valueId}`);
    const fillEl = container.querySelector(`#${fillId}`);

    if (!slider) return;

    const updateUI = (value) => {
        const percent = ((value - min) / (max - min)) * 100;
        if (valueEl) valueEl.textContent = `${value}${unit}`;
        slider.style.setProperty('--mac-slider-percent', `${percent}%`);
        if (fillEl) {
            fillEl.style.width = `${percent}%`;
        }
    };

    slider.addEventListener('input', (e) => {
        const value = parseInt(e.target.value, 10);
        updateUI(value);
    });

    slider.addEventListener('change', async (e) => {
        const value = parseInt(e.target.value, 10);
        await patchBackgroundSettings({ [settingKey]: value });
    });
}

function _updateSourceUI(container, source) {
    const isLegacyHiddenSource = LEGACY_HIDDEN_BACKGROUND_SOURCES.has(source);
    const isLocalSource = source === 'files';
    const isBingSource = source === 'bing';
    const sourceRow = container.querySelector('#macBgSourceRow');
    const autoRefreshRow = container.querySelector('#macAutoRefreshRow');

    // Keep hidden legacy sources runnable without exposing them in the UI again.
    if (sourceRow) {
        sourceRow.classList.toggle('hidden', isLegacyHiddenSource);
    }
    if (autoRefreshRow) {
        autoRefreshRow.classList.toggle('hidden', isLegacyHiddenSource);
    }

    const localFilesRow = container.querySelector('#macLocalUploadRow');
    if (localFilesRow) {
        localFilesRow.classList.toggle('hidden', isLegacyHiddenSource || !isLocalSource);
    }

    const unsplashRow = container.querySelector('#macUnsplashApiRow');
    const pixabayRow = container.querySelector('#macPixabayApiRow');
    const pexelsRow = container.querySelector('#macPexelsApiRow');

    if (unsplashRow) {
        unsplashRow.classList.toggle('hidden', isLegacyHiddenSource || source !== 'unsplash');
    }
    if (pixabayRow) {
        pixabayRow.classList.toggle('hidden', isLegacyHiddenSource || source !== 'pixabay');
    }
    if (pexelsRow) {
        pexelsRow.classList.toggle('hidden', isLegacyHiddenSource || source !== 'pexels');
    }

    const autoRefreshSelect = container.querySelector('#macAutoRefresh');
    if (autoRefreshSelect) {
        if (isBingSource) {
            autoRefreshSelect.value = 'day';
        }
        autoRefreshSelect.disabled = isLegacyHiddenSource || isBingSource;
        syncPopupSelect(autoRefreshSelect);
    }
}

async function _loadAppearanceSettings(container) {
    try {
        const {
            uiTheme = SYNC_SETTINGS_DEFAULTS.uiTheme,
            backgroundSettings = BACKGROUND_APPEARANCE_DEFAULTS
        } = await getSyncSettings({
            uiTheme: undefined,
            backgroundSettings: undefined
        });
        const themeToggle = container.querySelector('#macThemeDark');
        const isDark = uiTheme === 'dark';
        if (themeToggle) themeToggle.checked = isDark;
        _syncThemeCards(container, isDark);

        const bgSourceSelect = container.querySelector('#macBgSource');
        const currentSource = backgroundSettings.type || BACKGROUND_APPEARANCE_DEFAULTS.type;
        if (bgSourceSelect) {
            if (!LEGACY_HIDDEN_BACKGROUND_SOURCES.has(currentSource)) {
                bgSourceSelect.value = currentSource;
            }
            _updateSourceUI(container, currentSource);
            syncPopupSelect(bgSourceSelect);
        }

        const autoRefreshSelect = container.querySelector('#macAutoRefresh');
        const effectiveFrequency =
            currentSource === 'bing'
                ? 'day'
                : backgroundSettings.frequency || BACKGROUND_APPEARANCE_DEFAULTS.frequency;
        if (autoRefreshSelect) {
            autoRefreshSelect.value = effectiveFrequency;
            syncPopupSelect(autoRefreshSelect);
        }

        _loadApiKeys(container, backgroundSettings.apiKeys || {});

        if (currentSource === 'files') {
            await _loadLocalFiles(container);
        }

        _loadSlider(
            container,
            'macOverlaySlider',
            'macOverlayValue',
            'macOverlayFill',
            backgroundSettings.overlay ?? BACKGROUND_APPEARANCE_DEFAULTS.overlay,
            '%',
            80
        );
        _loadSlider(
            container,
            'macBlurSlider',
            'macBlurValue',
            'macBlurFill',
            backgroundSettings.blur ?? BACKGROUND_APPEARANCE_DEFAULTS.blur,
            'px',
            30
        );

        const textureSelector = container.querySelector('#macTextureSelector');
        if (textureSelector) {
            const activeTexture =
                backgroundSettings.texture?.type || BACKGROUND_APPEARANCE_DEFAULTS.texture.type;
            textureSelector.querySelectorAll('.mac-texture-option').forEach((opt) => {
                opt.classList.toggle('active', opt.dataset.texture === activeTexture);
            });
        }
    } catch (error) {
        console.error('[MacSettings] Failed to load appearance settings:', error);
    }
}

function _loadApiKeys(container, apiKeys) {
    ONLINE_SOURCES.forEach((source) => {
        const input = container.querySelector(`#mac${_capitalize(source)}ApiKey`);
        if (!input) return;

        const savedKey = apiKeys[source] || '';
        if (savedKey) {
            input.dataset.value = savedKey;
            input.value = '•'.repeat(12);
        } else {
            input.value = '';
            delete input.dataset.value;
        }
    });
}

function _capitalize(str) {
    return str.charAt(0).toUpperCase() + str.slice(1);
}

function _loadSlider(container, sliderId, valueId, fillId, value, unit, max, min = 0) {
    const slider = container.querySelector(`#${sliderId}`);
    const valueEl = container.querySelector(`#${valueId}`);
    const fillEl = container.querySelector(`#${fillId}`);

    if (slider) {
        slider.value = String(value);
        const percent = ((value - min) / (max - min)) * 100;
        slider.style.setProperty('--mac-slider-percent', `${percent}%`);
    }
    if (valueEl) valueEl.textContent = `${value}${unit}`;
    if (fillEl) {
        const percent = ((value - min) / (max - min)) * 100;
        fillEl.style.width = `${percent}%`;
    }
}
