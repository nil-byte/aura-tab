import { browserServices } from '../../platform/browser-services.js';
import { t, tOr } from '../../platform/i18n.js';
import { confirmDialog } from '../../shared/confirm-dialog.js';

const BOOKMARKS_ROW_HTML = `
                        <div class="data-settings-inline-row data-settings-section--bookmarks">
                            <div class="data-settings-inline-row__copy">
                                <span class="data-settings-inline-row__title" data-i18n="macSettingsLinksImportExport"></span>
                                <span class="data-settings-inline-row__desc" data-i18n="macSettingsLinksDesc"></span>
                            </div>
                            <div class="data-settings-inline-row__actions">
                                <div class="mac-button-group mac-button-group--fixed">
                                    <button class="mac-button" id="macExportLinks" data-i18n="linkExportBtn"></button>
                                    <button class="mac-button" id="macImportBookmarks" data-i18n="bookmarkImportBtn"></button>
                                </div>
                            </div>
                        </div>`;

let _linkManagerInstance = null;
let _backupProtectionCount = 0;
let _backupProtectionOverlay = null;
let _backupProtectionBeforeUnload = null;
let _activeDataView = 'backup';
let _dataCloseListenerBound = false;

function _ensureDataCloseReset() {
    if (_dataCloseListenerBound || typeof globalThis.window?.addEventListener !== 'function') {
        return;
    }
    _dataCloseListenerBound = true;
    globalThis.window.addEventListener('mac-settings:close', () => {
        _activeDataView = 'backup';
    });
}

function _buildViewSwitcherHtml(activeView) {
    return `
        <div class="data-view-switcher" id="dataViewSwitcher" role="tablist" data-active-view="${activeView}">
            <span class="data-view-switcher-indicator" aria-hidden="true"></span>
            <button type="button" class="data-view-switcher-btn" role="tab" data-view="backup" aria-selected="${activeView === 'backup'}" data-i18n="dataTabBackup"></button>
            <button type="button" class="data-view-switcher-btn" role="tab" data-view="links" aria-selected="${activeView === 'links'}" data-i18n="linkManagerTitle"></button>
        </div>
    `;
}

export function registerDataContent(window) {
    _ensureDataCloseReset();
    window.registerContentRenderer('data', async (container, context = {}) => {
        const headerActions =
            context?.headerActions instanceof HTMLElement ? context.headerActions : null;
        const activeView = _activeDataView === 'links' ? 'links' : 'backup';
        const switcherHtml = _buildViewSwitcherHtml(activeView);

        if (headerActions) {
            headerActions.innerHTML = switcherHtml;
        }

        container.innerHTML = `
            <div class="data-page-layout" data-active-view="${activeView}">
                ${headerActions ? '' : switcherHtml}

                <div class="data-view-panel data-view-panel--backup${activeView === 'backup' ? '' : ' hidden'}" data-data-panel="backup" role="tabpanel">
                    <section class="data-settings-section data-settings-section--local">
                        <div class="data-settings-section__header">
                            <h3 class="data-settings-section__title" data-i18n="localBackupSection"></h3>
                        </div>
                        <div class="data-settings-section__body data-settings-section__body--compact">
                            <div class="data-settings-inline-row">
                                <div class="data-settings-inline-row__copy">
                                    <span class="data-settings-inline-row__title" data-i18n="settingsDataImportExport"></span>
                                    <span class="data-settings-inline-row__desc" data-i18n="macSettingsDataDesc"></span>
                                </div>
                                <div class="data-settings-inline-row__actions">
                                    <div class="mac-button-group mac-button-group--fixed">
                                        <button class="mac-button" id="macExportData" data-i18n="settingsDataExport"></button>
                                        <button class="mac-button" id="macImportData" data-i18n="settingsDataImport"></button>
                                    </div>
                                    <input type="file" id="macImportDataFileInput" accept=".zip,application/zip" style="display: none;">
                                </div>
                            </div>
${browserServices.capabilities.bookmarks ? BOOKMARKS_ROW_HTML : ''}
                        </div>
                    </section>

                    <section class="data-settings-section data-settings-section--cloud">
                        <div class="data-settings-section__header">
                            <h3 class="data-settings-section__title" data-i18n="webdavBackupSection"></h3>
                        </div>

                        <div class="data-settings-section__body">
                            <div class="data-settings-form">
                                <label class="data-settings-field">
                                    <span class="data-settings-field__label" data-i18n="webdavServerUrl"></span>
                                    <input type="url" class="mac-input data-settings-field__control" id="webdavServerUrl" placeholder="https://dav.example.com/">
                                </label>

                                <label class="data-settings-field">
                                    <span class="data-settings-field__label" data-i18n="webdavRemoteDir"></span>
                                    <input type="text" class="mac-input data-settings-field__control" id="webdavRemoteDir" placeholder="AuraTabBackups">
                                </label>

                                <label class="data-settings-field">
                                    <span class="data-settings-field__label" data-i18n="webdavUsername"></span>
                                    <input type="text" class="mac-input data-settings-field__control" id="webdavUsername" placeholder="">
                                </label>

                                <div class="data-settings-field">
                                    <span class="data-settings-field__label" data-i18n="webdavPassword"></span>
                                    <div class="data-settings-field__password">
                                        <input type="password" class="mac-input data-settings-field__control" id="webdavPassword" data-i18n="webdavPasswordDesc" placeholder="">
                                        <button class="mac-icon-button password-toggle-btn" id="webdavPasswordToggle" type="button" title="Show/Hide Password" aria-label="Toggle visibility">
                                            <svg class="eye-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                                                <circle cx="12" cy="12" r="3"></circle>
                                            </svg>
                                            <svg class="eye-off-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" style="display: none;">
                                                <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
                                                <line x1="1" y1="1" x2="23" y2="23"></line>
                                            </svg>
                                        </button>
                                    </div>
                                </div>
                            </div>

                            <div class="data-settings-actions data-settings-actions--stacked">
                                <span class="data-settings-meta" data-i18n="webdavCredentialsLocalHint"></span>
                                <div class="mac-button-group mac-button-group--fixed">
                                    <button class="mac-button" id="webdavTestConnection" data-i18n="webdavTestConnection"></button>
                                    <button class="mac-button mac-button--primary" id="webdavBackupNow" data-i18n="webdavBackupNow"></button>
                                </div>
                            </div>

                            <div class="data-settings-versions" id="webdavVersionsSection" style="display: none;">
                                <div class="data-settings-versions__header">
                                    <h4 class="data-settings-versions__title" data-i18n="webdavVersionListTitle"></h4>
                                    <button class="mac-icon-button" id="webdavRefreshList" title="Refresh">
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                            <path d="M23 4v6h-6"></path>
                                            <path d="M1 20v-6h6"></path>
                                            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
                                        </svg>
                                    </button>
                                </div>
                                <div class="data-settings-versions__body">
                                    <div class="webdav-versions-list" id="webdavVersionsList">
                                        <div class="webdav-loading">
                                            <div class="webdav-loading-spinner"></div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </section>
                </div>

                <div class="data-view-panel data-view-panel--links${activeView === 'links' ? '' : ' hidden'}" data-data-panel="links" role="tabpanel">
                    <section class="data-settings-section data-settings-section--manager">
                        <div class="data-settings-section__header">
                            <h3 class="data-settings-section__title" data-i18n="linkManagerTitle"></h3>
                        </div>
                        <div class="data-settings-section__body">
                            <div id="linkManagerContainer"></div>
                        </div>
                    </section>
                </div>
            </div>
        `;

        _bindViewSwitcher(container, headerActions);
        _bindDataEvents(container, window);

        await _initLinkManager(container, context);
    });
}

function _bindViewSwitcher(container, headerActions) {
    const switcherRoot = headerActions || container;
    const switcher = switcherRoot.querySelector('#dataViewSwitcher');
    const layout = container.querySelector('.data-page-layout');
    if (!switcher || !layout) return;

    const tabs = Array.from(switcher.querySelectorAll('.data-view-switcher-btn'));
    const backupPanel = layout.querySelector('[data-data-panel="backup"]');
    const linksPanel = layout.querySelector('[data-data-panel="links"]');

    const setView = (nextView) => {
        if (nextView !== 'backup' && nextView !== 'links') return;
        _activeDataView = nextView;
        switcher.dataset.activeView = nextView;
        layout.dataset.activeView = nextView;
        for (const tab of tabs) {
            tab.setAttribute('aria-selected', String(tab.dataset.view === nextView));
        }
        backupPanel?.classList.toggle('hidden', nextView !== 'backup');
        linksPanel?.classList.toggle('hidden', nextView !== 'links');

        const contentBody = container.closest('.mac-content-body');
        if (contentBody) {
            contentBody.scrollTop = 0;
            contentBody.closest('.mac-content')?.classList.remove('is-scrolled');
        }
    };

    switcher.addEventListener('click', (event) => {
        const btn =
            event.target instanceof HTMLElement
                ? event.target.closest('.data-view-switcher-btn')
                : null;
        if (btn instanceof HTMLElement && btn.dataset.view) {
            setView(btn.dataset.view);
        }
    });

    switcher.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const currentIndex = tabs.indexOf(
            /** @type {HTMLButtonElement} */ (document.activeElement)
        );
        if (currentIndex === -1 || tabs.length === 0) return;
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const nextTab = tabs[(currentIndex + delta + tabs.length) % tabs.length];
        if (nextTab?.dataset.view) {
            nextTab.focus();
            setView(nextTab.dataset.view);
        }
    });
}

async function _initLinkManager(container, context = {}) {
    const managerContainer = container.querySelector('#linkManagerContainer');
    if (!managerContainer) return;

    if (_linkManagerInstance) {
        _linkManagerInstance.destroy();
        _linkManagerInstance = null;
    }

    try {
        const { LinkManagerComponent } = await import('../quicklinks/link-manager.js');
        if (context.isCurrent && !context.isCurrent()) return;
        _linkManagerInstance = new LinkManagerComponent(managerContainer);
    } catch (error) {
        if (context.isCurrent && !context.isCurrent()) return;
        console.error('[DataSettings] Failed to init Link Manager:', error);
        managerContainer.innerHTML = `<p style="color: var(--text-tertiary); font-size: 13px;">${t('linkManagerLoadError')}</p>`;
    }
}

function _bindDataEvents(container, macWindow) {
    const exportDataBtn = container.querySelector('#macExportData');
    if (exportDataBtn) {
        exportDataBtn.addEventListener('click', () => _handleExportData(container));
    }

    const importDataBtn = container.querySelector('#macImportData');
    const importDataFileInput = container.querySelector('#macImportDataFileInput');
    if (importDataBtn && importDataFileInput) {
        importDataBtn.addEventListener('click', () => {
            importDataFileInput.value = '';
            importDataFileInput.click();
        });

        importDataFileInput.addEventListener('change', (e) => _handleImportData(e));
    }

    const exportLinksBtn = container.querySelector('#macExportLinks');
    if (exportLinksBtn) {
        exportLinksBtn.addEventListener('click', async () => {
            macWindow.close();
            const { linkExportUI } = await import('../bookmarks/export-ui.js');
            linkExportUI.open();
        });
    }

    const importBookmarksBtn = container.querySelector('#macImportBookmarks');
    if (importBookmarksBtn) {
        importBookmarksBtn.addEventListener('click', async () => {
            macWindow.close();
            const { bookmarkImportUI } = await import('../bookmarks/ui.js');
            bookmarkImportUI.open();
        });
    }

    _bindWebDAVEvents(container);
}

async function _handleExportData(container) {
    const { toast } = await import('../../shared/toast.js');

    const exportBtn =
        container?.querySelector?.('#macExportData') || document.querySelector('#macExportData');
    const originalText = exportBtn?.textContent;

    try {
        if (exportBtn) {
            exportBtn.disabled = true;
            exportBtn.textContent = t('exportingData');
        }

        const { getBackupManager } = await import('../../platform/backup-manager.js');
        const backupManager = getBackupManager();

        await _withBackupProtection(async () => {
            const result = await backupManager.downloadBackupStreaming({
                onProgress: ({ percent }) => {
                    if (exportBtn) {
                        exportBtn.textContent = `${t('exportingData')} ${Math.round(percent)}%`;
                    }
                }
            });

            if (result.success) {
                toast(t('settingsExported'));
            } else if (result.error !== 'user_cancelled') {
                throw new Error(result.error);
            }
        });
    } catch (error) {
        console.error('[DataSettings] Export failed:', error);
        if (error?.message === 'backup_too_large') {
            toast(t('settingsBackupTooLarge'), { type: 'error' });
        } else {
            toast(t('settingsExportFailed'), { type: 'error' });
        }
    } finally {
        if (exportBtn) {
            exportBtn.disabled = false;
            exportBtn.textContent = originalText || t('settingsDataExport');
        }
    }
}

async function _handleImportData(e) {
    const file = e?.target?.files?.[0];
    if (!file) return;

    const { toast } = await import('../../shared/toast.js');

    if (!file.name.toLowerCase().endsWith('.zip')) {
        toast(t('importFormatChanged'), {
            type: 'error'
        });
        return;
    }

    const confirmed = await confirmDialog(t('importConfirm'));
    if (!confirmed) return;

    try {
        toast(t('webdavRestoring'), {
            type: 'info',
            duration: 5000
        });

        const { getBackupManager } = await import('../../platform/backup-manager.js');
        const backupManager = getBackupManager();

        await _withBackupProtection(async () => {
            const result = await backupManager.restoreFromBackup(file);

            if (result.success) {
                toast(t('settingsImportComplete'));
                backupManager.triggerReload();
            } else {
                const errorKey = result.error ? `import_${result.error}` : 'settingsImportFailed';
                toast(tOr(errorKey, t('settingsImportFailed')), { type: 'error' });
            }
        });
    } catch (error) {
        console.error('[DataSettings] Import failed:', error);
        toast(t('settingsImportFailed'), { type: 'error' });
    }
}

const WEBDAV_CONFIG_KEY = 'webdavConfig';
const webdavListOwners = new WeakMap();

function hasLegacyWebDAVConfig(config) {
    if (!config || typeof config !== 'object') return false;
    return Boolean(
        String(config.baseUrl || '').trim() ||
        String(config.username || '').trim() ||
        String(config.password || '')
    );
}

function _bindWebDAVEvents(container) {
    _loadWebDAVConfig(container);

    const testBtn = container.querySelector('#webdavTestConnection');
    if (testBtn) {
        testBtn.addEventListener('click', () => _handleWebDAVTestConnection(container));
    }

    const backupBtn = container.querySelector('#webdavBackupNow');
    if (backupBtn) {
        backupBtn.addEventListener('click', () => _handleWebDAVBackup(container));
    }

    const refreshBtn = container.querySelector('#webdavRefreshList');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => _handleWebDAVRefreshList(container));
    }

    const passwordToggleBtn = container.querySelector('#webdavPasswordToggle');
    if (passwordToggleBtn) {
        passwordToggleBtn.addEventListener('click', () => {
            const passwordInput = container.querySelector('#webdavPassword');
            const eyeIcon = passwordToggleBtn.querySelector('.eye-icon');
            const eyeOffIcon = passwordToggleBtn.querySelector('.eye-off-icon');
            if (passwordInput) {
                if (passwordInput.type === 'password') {
                    passwordInput.type = 'text';
                    eyeIcon.style.display = 'none';
                    eyeOffIcon.style.display = 'block';
                } else {
                    passwordInput.type = 'password';
                    eyeIcon.style.display = 'block';
                    eyeOffIcon.style.display = 'none';
                }
            }
        });
    }

    const inputs = container.querySelectorAll(
        '#webdavServerUrl, #webdavRemoteDir, #webdavUsername, #webdavPassword'
    );
    for (const input of inputs) {
        const invalidate = () => {
            const list = _invalidateWebDAVList(container);
            if (list) list.textContent = t('webdavConfigRequired');
        };
        input.addEventListener('input', invalidate);
        input.addEventListener('change', () => {
            invalidate();
            void _saveWebDAVConfig(container);
        });
    }
}

function _invalidateWebDAVList(container) {
    const list = container.querySelector('#webdavVersionsList');
    webdavListOwners.get(list)?.abort();
    webdavListOwners.delete(list);
    return list;
}

async function _loadWebDAVConfig(container) {
    try {
        const localResult = await browserServices.storage.local.get({
            [WEBDAV_CONFIG_KEY]: null
        });
        let config = localResult[WEBDAV_CONFIG_KEY];
        if (!config) {
            try {
                const syncResult = await browserServices.storage.sync.get({
                    [WEBDAV_CONFIG_KEY]: null
                });
                const legacySyncConfig = syncResult[WEBDAV_CONFIG_KEY];
                if (hasLegacyWebDAVConfig(legacySyncConfig)) {
                    await browserServices.storage.local.set({
                        [WEBDAV_CONFIG_KEY]: legacySyncConfig
                    });
                    config = legacySyncConfig;
                }
            } catch (error) {
                console.warn(
                    '[DataSettings] Legacy synced WebDAV config migration deferred:',
                    error
                );
            }
        }
        if (!config) return;

        const serverUrlInput = container.querySelector('#webdavServerUrl');
        const remoteDirInput = container.querySelector('#webdavRemoteDir');
        const usernameInput = container.querySelector('#webdavUsername');
        const passwordInput = container.querySelector('#webdavPassword');

        if (serverUrlInput && config.baseUrl) serverUrlInput.value = config.baseUrl;
        if (remoteDirInput && config.remoteDir) remoteDirInput.value = config.remoteDir;
        if (usernameInput && config.username) usernameInput.value = config.username;
        if (passwordInput && config.password) passwordInput.value = config.password;
    } catch (error) {
        console.error('[DataSettings] Failed to load WebDAV config:', error);
    }
}

async function _saveWebDAVConfig(container) {
    try {
        const config = _getWebDAVConfigFromForm(container);
        await browserServices.storage.local.set({ [WEBDAV_CONFIG_KEY]: config });
    } catch (error) {
        console.error('[DataSettings] Failed to save WebDAV config:', error);
    }
}

function _getWebDAVConfigFromForm(container) {
    return {
        baseUrl: container.querySelector('#webdavServerUrl')?.value?.trim() || '',
        remoteDir: container.querySelector('#webdavRemoteDir')?.value?.trim() || 'AuraTabBackups',
        username: container.querySelector('#webdavUsername')?.value?.trim() || '',
        password: container.querySelector('#webdavPassword')?.value || ''
    };
}

function _validateWebDAVConfig(config) {
    if (!config.baseUrl) {
        return { valid: false, error: 'webdavInvalidUrl' };
    }

    try {
        const url = new URL(config.baseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
            return { valid: false, error: 'webdavInvalidUrl' };
        }
    } catch {
        return { valid: false, error: 'webdavInvalidUrl' };
    }

    if (!config.username) {
        return { valid: false, error: 'webdavUsernameRequired' };
    }

    return { valid: true };
}

async function _handleWebDAVTestConnection(container) {
    const { toast } = await import('../../shared/toast.js');
    const config = _getWebDAVConfigFromForm(container);

    const validation = _validateWebDAVConfig(config);
    if (!validation.valid) {
        toast(t(validation.error), { type: 'error' });
        return;
    }

    await _saveWebDAVConfig(container);

    const testBtn = container.querySelector('#webdavTestConnection');
    if (testBtn) {
        testBtn.disabled = true;
        testBtn.textContent = t('webdavConnecting');
    }

    try {
        const { WebDAVClient } = await import('../../shared/webdav-client.js');
        const client = new WebDAVClient(config);

        const result = await client.testConnection();

        if (result.success) {
            const dirOk = await client.ensureDir();
            if (dirOk) {
                toast(t('webdavConnectionSuccess'), {
                    type: 'success'
                });
                _showVersionsSection(container);
                await _handleWebDAVRefreshList(container);
            } else {
                toast(t('webdavDirCreateFailed'), {
                    type: 'error'
                });
            }
        } else {
            const errorKey = `webdav_${result.message}`;
            toast(tOr(errorKey, t('webdavConnectionFailed')), {
                type: 'error'
            });
        }
    } catch (error) {
        console.error('[DataSettings] WebDAV test connection error:', error);
        toast(t('webdavConnectionFailed'), {
            type: 'error'
        });
    } finally {
        if (testBtn) {
            testBtn.disabled = false;
            testBtn.textContent = t('webdavTestConnection');
        }
    }
}

async function _handleWebDAVBackup(container) {
    const { toast } = await import('../../shared/toast.js');
    const config = _getWebDAVConfigFromForm(container);

    const validation = _validateWebDAVConfig(config);
    if (!validation.valid) {
        toast(t(validation.error), { type: 'error' });
        return;
    }

    await _saveWebDAVConfig(container);

    const backupBtn = container.querySelector('#webdavBackupNow');
    if (backupBtn) {
        backupBtn.disabled = true;
        backupBtn.textContent = t('webdavBackingUp');
    }

    try {
        await _withBackupProtection(async () => {
            const { WebDAVClient, generateBackupFilename } =
                await import('../../shared/webdav-client.js');
            const client = new WebDAVClient(config);
            if (!(await client.ensureDir())) {
                toast(t('webdavDirCreateFailed'), { type: 'error' });
                return;
            }

            const { getBackupManager } = await import('../../platform/backup-manager.js');
            const backupManager = getBackupManager();

            const { blob: zipBlob, cleanup } = await backupManager.createBackupForUpload({
                onProgress: ({ percent }) => {
                    if (backupBtn) {
                        backupBtn.textContent = `${t('webdavBackingUp')} ${Math.round(percent)}%`;
                    }
                }
            });

            let uploadOk;
            try {
                uploadOk = await client.putFile(generateBackupFilename(), zipBlob);
            } finally {
                await cleanup?.();
            }

            if (uploadOk) {
                toast(t('webdavBackupSuccess'), {
                    type: 'success'
                });
                _showVersionsSection(container);
                await _handleWebDAVRefreshList(container);
            } else {
                toast(t('webdavBackupFailed'), { type: 'error' });
            }
        });
    } catch (error) {
        console.error('[DataSettings] WebDAV backup error:', error);
        if (error?.message === 'backup_too_large') {
            toast(t('settingsBackupTooLarge'), { type: 'error' });
        } else {
            toast(t('webdavBackupFailed'), { type: 'error' });
        }
    } finally {
        if (backupBtn) {
            backupBtn.disabled = false;
            backupBtn.textContent = t('webdavBackupNow');
        }
    }
}

async function _handleWebDAVRefreshList(container) {
    const config = _getWebDAVConfigFromForm(container);
    const listContainer = _invalidateWebDAVList(container);

    if (!listContainer) return;

    const validation = _validateWebDAVConfig(config);
    if (!validation.valid) {
        listContainer.innerHTML = `
            <div class="webdav-empty">${t('webdavConfigRequired')}</div>
        `;
        return;
    }

    const controller = new AbortController();
    webdavListOwners.set(listContainer, controller);
    window.addEventListener('mac-settings:close', () => controller.abort(), {
        once: true,
        signal: controller.signal
    });
    const wasConnected = container.isConnected;
    const isCurrent = () =>
        !controller.signal.aborted &&
        webdavListOwners.get(listContainer) === controller &&
        (!wasConnected || container.isConnected) &&
        container.querySelector('#webdavVersionsList') === listContainer &&
        Object.entries(_getWebDAVConfigFromForm(container)).every(
            ([key, value]) => config[key] === value
        );
    listContainer.innerHTML = `
        <div class="webdav-loading">
            <div class="webdav-loading-spinner"></div>
        </div>
    `;

    try {
        await _saveWebDAVConfig(container);
        const { WebDAVClient, formatFileSize, formatDateTime } =
            await import('../../shared/webdav-client.js');
        if (!isCurrent()) return;
        const client = new WebDAVClient(config);

        const files = await client.listFiles({ signal: controller.signal });
        if (!isCurrent()) return;

        if (files.length === 0) {
            listContainer.innerHTML = `
                <div class="webdav-empty">${t('webdavNoVersions')}</div>
            `;
            return;
        }

        _renderVersionsList(listContainer, files, {
            formatFileSize,
            formatDateTime,
            restore: (filename) => _handleWebDAVRestore(container, client, filename, isCurrent),
            remove: (filename) => _handleWebDAVDelete(container, client, filename, isCurrent)
        });
    } catch (error) {
        if (!isCurrent()) return;
        console.error('[DataSettings] WebDAV list files error:', error);
        listContainer.innerHTML = `
            <div class="webdav-empty">${t('webdavListFailed')}</div>
        `;
    }
}

function _showVersionsSection(container) {
    const section = container.querySelector('#webdavVersionsSection');
    if (section) {
        section.style.display = '';
    }
}

function _renderVersionsList(listContainer, files, handlers) {
    const template = document.createElement('template');
    template.innerHTML = `
        <div class="webdav-version-item">
            <div class="webdav-version-info">
                <span class="webdav-version-name"></span>
                <span class="webdav-version-meta"></span>
            </div>
            <div class="webdav-version-actions">
                <button type="button" class="mac-button mac-button--small webdav-restore-btn"></button>
                <button type="button" class="mac-button mac-button--small webdav-delete-btn"></button>
            </div>
        </div>
    `;
    const rows = document.createDocumentFragment();
    for (const file of files) {
        const row = /** @type {HTMLElement} */ (template.content.firstElementChild.cloneNode(true));
        row.dataset.filename = file.filename;
        row.querySelector('.webdav-version-name').textContent = file.filename;
        row.querySelector('.webdav-version-meta').textContent =
            `${handlers.formatDateTime(file.lastModified)} · ${handlers.formatFileSize(file.contentLength)}`;

        const restore = /** @type {HTMLButtonElement} */ (row.querySelector('.webdav-restore-btn'));
        restore.dataset.filename = file.filename;
        restore.textContent = t('webdavRestore');
        restore.addEventListener('click', () => handlers.restore(file.filename));

        const remove = /** @type {HTMLButtonElement} */ (row.querySelector('.webdav-delete-btn'));
        remove.dataset.filename = file.filename;
        remove.textContent = t('webdavDelete');
        remove.addEventListener('click', () => handlers.remove(file.filename));
        rows.appendChild(row);
    }
    listContainer.replaceChildren(rows);
}

async function _handleWebDAVRestore(container, client, filename, isCurrent) {
    const { toast } = await import('../../shared/toast.js');
    if (!isCurrent()) return;

    const confirmed = await confirmDialog(t('webdavRestoreConfirm'), {
        confirmLabel: t('webdavRestore')
    });
    if (!confirmed || !isCurrent()) return;

    _setVersionButtonsDisabled(container, true);

    try {
        toast(t('webdavRestoring'), {
            type: 'info',
            duration: 5000
        });

        await _withBackupProtection(async () => {
            const zipBlob = await client.getFile(filename);
            if (!zipBlob) {
                toast(t('webdavRestoreFailed'), { type: 'error' });
                return;
            }

            const { getBackupManager } = await import('../../platform/backup-manager.js');
            const backupManager = getBackupManager();

            const result = await backupManager.restoreFromBackup(zipBlob);

            if (result.success) {
                toast(t('webdavRestoreSuccess'), {
                    type: 'success'
                });
                backupManager.triggerReload();
            } else {
                const errorKey = result.error ? `import_${result.error}` : 'webdavRestoreFailed';
                toast(tOr(errorKey, t('webdavRestoreFailed')), {
                    type: 'error'
                });
            }
        });
    } catch (error) {
        console.error('[DataSettings] WebDAV restore error:', error);
        toast(t('webdavRestoreFailed'), { type: 'error' });
    } finally {
        _setVersionButtonsDisabled(container, false);
    }
}

async function _handleWebDAVDelete(container, client, filename, isCurrent) {
    const { toast } = await import('../../shared/toast.js');
    if (!isCurrent()) return;

    const confirmed = await confirmDialog(t('webdavDeleteConfirm'), {
        confirmLabel: t('webdavDelete'),
        confirmVariant: 'danger'
    });
    if (!confirmed || !isCurrent()) return;

    try {
        const ok = await client.deleteFile(filename);

        if (ok) {
            toast(t('webdavDeleteSuccess'), { type: 'success' });
            if (isCurrent()) await _handleWebDAVRefreshList(container);
        } else {
            toast(t('webdavDeleteFailed'), { type: 'error' });
        }
    } catch (error) {
        console.error('[DataSettings] WebDAV delete error:', error);
        toast(t('webdavDeleteFailed'), { type: 'error' });
    }
}

function _setVersionButtonsDisabled(container, disabled) {
    const buttons = container.querySelectorAll('.webdav-restore-btn, .webdav-delete-btn');
    for (const btn of buttons) {
        btn.disabled = disabled;
    }
}

async function _withBackupProtection(task) {
    _backupProtectionCount++;

    if (_backupProtectionCount === 1) {
        _backupProtectionBeforeUnload = (e) => {
            e.preventDefault();
            e.returnValue = '';
            return '';
        };
        window.addEventListener('beforeunload', _backupProtectionBeforeUnload);

        _backupProtectionOverlay = document.createElement('div');
        _backupProtectionOverlay.className = 'mac-settings-backup-overlay';
        const dialog = document.createElement('div');
        dialog.className = 'mac-settings-backup-dialog';

        const spinner = document.createElement('div');
        spinner.className = 'webdav-loading-spinner';

        const message = document.createElement('div');
        message.textContent = t('settingsBackupInProgress');

        dialog.appendChild(spinner);
        dialog.appendChild(message);
        _backupProtectionOverlay.appendChild(dialog);
        document.body.appendChild(_backupProtectionOverlay);
    }

    try {
        await task();
    } finally {
        _backupProtectionCount = Math.max(0, _backupProtectionCount - 1);
        if (_backupProtectionCount === 0) {
            if (_backupProtectionBeforeUnload) {
                window.removeEventListener('beforeunload', _backupProtectionBeforeUnload);
            }
            if (_backupProtectionOverlay?.parentNode) {
                _backupProtectionOverlay.parentNode.removeChild(_backupProtectionOverlay);
            }
            _backupProtectionBeforeUnload = null;
            _backupProtectionOverlay = null;
        }
    }
}
