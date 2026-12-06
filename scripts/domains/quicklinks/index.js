import { store } from './store.js';
import { toast } from '../../shared/toast.js';
import { dock } from './dock.js';
import { launchpad } from './launchpad.js';
import { contextMenu } from './context-menu.js';
import { t } from '../../platform/i18n.js';
import {
    buildIconCacheKey,
    discoverFaviconUrlCandidates,
    getFaviconUrlCandidates,
    releaseFaviconImage,
    setImageSrcWithFallback
} from '../../shared/favicon.js';
import { modalLayer } from '../../platform/modal-layer.js';
import { iconCache } from '../../platform/icon-cache.js';
import { DisposableComponent, createDebounce } from '../../platform/lifecycle.js';
import { browserServices } from '../../platform/browser-services.js';
import { blurActiveElementWithin, restoreFocus } from '../../shared/focus-restoration.js';
import { getInitial, isValidQuicklinkUrl, normalizeUrlForNavigation } from '../../shared/text.js';
import {
    ICON_PALETTE,
    createTextIconContent,
    normalizeCustomIconColor,
    normalizeIconAppearance,
    resolveIconColor,
    resolveIconMode,
    truncateIconText
} from './icon-appearance.js';

const MODAL_ID = 'quicklink-dialog';

async function _initIconCacheIntegration() {
    try {
        await iconCache.init();
        iconCache.subscribeToStore(store);
    } catch (error) {
        console.error('[QuickLinksApp] Failed to init icon cache integration:', error);
    }
}

class QuickLinksApp extends DisposableComponent {
    constructor() {
        super();

        this.dialogOverlay = null;
        this.refs = {};
        /** @type {HTMLElement | null} */
        this._previousActiveElement = null;
        this._dialogRevision = 0;
        this._savingDialogRevision = null;
        this._editBaseline = null;
        this.editState = {
            isEditing: false,
            editingId: null,
            source: null, // 'launchpad' | 'dock' | null
            tags: [],
            iconMode: 'auto',
            iconColor: 'blue'
        };

        this._debouncedPreview = createDebounce(() => this._updatePreviewIcon(), 500);
    }

    async init() {
        if (this.isDestroyed || this.isInitialized) return;

        await store.init();

        contextMenu.init();
        dock.init();
        await launchpad.init();

        this._bindDialogElements();
        this._bindDialogEvents();
        this._bindGlobalEvents();

        _initIconCacheIntegration().catch((error) => {
            console.error('[QuickLinksApp] Icon cache integration failed:', error);
        });

        this._markInitialized();
    }

    _bindDialogElements() {
        const byId = (id) => document.getElementById(id);

        this.refs = {
            dialogOverlay: byId('quicklinkDialogOverlay'),
            cancelBtn: byId('quicklinkCancelBtn'),
            saveBtn: byId('quicklinkSaveBtn'),
            deleteBtn: byId('quicklinkDeleteBtn'),
            dialogTitle: byId('quicklinkDialogTitle'),

            titleInput: byId('quicklinkTitleInput'),
            urlInput: byId('quicklinkUrlInput'),
            iconInput: byId('quicklinkIconInput'),
            iconTextInput: byId('quicklinkIconTextInput'),
            iconMode: byId('quicklinkIconMode'),
            modeSlot: byId('quicklinkModeSlot'),
            colorSwatches: byId('quicklinkColorSwatches'),
            colorWell: byId('quicklinkColorWell'),
            customColorInput: byId('quicklinkCustomColorInput'),
            dockCheckbox: byId('quicklinkDockCheckbox'),
            previewIcon: byId('quicklinkPreviewIcon'),
            refreshIconRow: byId('quicklinkRefreshIconRow'),
            refreshIconBtn: byId('quicklinkRefreshIconBtn'),
            refreshIconLabel: byId('quicklinkRefreshIconLabel'),

            tagsInput: byId('quicklinkTagsInput'),
            tagsContainer: byId('quicklinkTagsContainer'),
            tagsSuggestions: byId('quicklinkTagsSuggestions'),

            urlError: byId('quicklinkUrlError')
        };

        this.dialogOverlay = this.refs.dialogOverlay;
        this._renderColorSwatches();
    }

    _renderColorSwatches() {
        const container = this.refs.colorSwatches;
        const colorWell = this.refs.colorWell;
        if (!container || !colorWell) return;
        if (container.querySelector('.quicklink-color-swatch')) return;

        const frag = document.createDocumentFragment();
        for (const [key, hex] of Object.entries(ICON_PALETTE)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'quicklink-color-swatch';
            btn.dataset.colorKey = key;
            btn.setAttribute('role', 'radio');
            btn.setAttribute('aria-checked', 'false');
            btn.setAttribute('aria-label', key);
            btn.style.setProperty('--swatch-color', hex);
            frag.appendChild(btn);
        }
        container.insertBefore(frag, colorWell);
    }

    _bindDialogEvents() {
        if (!this.dialogOverlay) return;

        if (this.refs.cancelBtn) {
            this._events.add(this.refs.cancelBtn, 'click', () => this.closeDialog());
        }

        if (this.refs.saveBtn) {
            this._events.add(this.refs.saveBtn, 'click', () => this._handleDialogSave());
        }

        if (this.refs.deleteBtn) {
            this._events.add(this.refs.deleteBtn, 'click', () => this._handleDialogDelete());
        }

        if (this.refs.refreshIconBtn) {
            this._events.add(this.refs.refreshIconBtn, 'click', () =>
                this._handleRefreshIconCache()
            );
        }

        const urlInput = this.refs.urlInput;
        if (urlInput) {
            this._events.add(urlInput, 'blur', () => this._updatePreviewIcon());
            this._events.add(urlInput, 'input', () => {
                this._clearUrlValidation();
                this._debouncedPreview.call();
            });
        }

        const iconInput = this.refs.iconInput;
        if (iconInput) {
            this._events.add(iconInput, 'blur', () => this._updatePreviewIcon());
            this._events.add(iconInput, 'input', () => this._debouncedPreview.call());
        }
        const titleInput = this.refs.titleInput;
        if (titleInput) {
            this._events.add(titleInput, 'input', () => {
                if (this.editState.iconMode === 'text') {
                    this._updatePreviewIcon();
                } else {
                    this._debouncedPreview.call();
                }
            });
        }
        this._events.add(this.refs.iconMode, 'click', (event) => {
            const button = event.target.closest('[data-mode]');
            if (button) this._setIconMode(button.dataset.mode);
        });
        this._events.add(this.refs.iconTextInput, 'input', () => this._updatePreviewIcon());
        if (this.refs.colorSwatches) {
            this._events.add(this.refs.colorSwatches, 'click', (event) => {
                const swatch = event.target.closest('.quicklink-color-swatch[data-color-key]');
                if (!swatch) return;
                this.editState.iconColor = swatch.dataset.colorKey;
                this._syncColorWell();
                this._updatePreviewIcon();
            });
        }
        this._events.add(this.refs.colorWell, 'click', () => {
            const color = resolveIconColor(this.editState.iconColor) || ICON_PALETTE.blue;
            if (this.refs.customColorInput) this.refs.customColorInput.value = color;
            this.refs.customColorInput?.click();
        });
        this._events.add(this.refs.customColorInput, 'input', (event) => {
            this._setCustomColor(event.target.value, { updateNative: false });
        });

        const tagsInput = this.refs.tagsInput;
        if (tagsInput) {
            this._events.add(tagsInput, 'keydown', (e) => this._handleTagKeydown(e));
            this._events.add(tagsInput, 'input', () => this._renderTagSuggestions());
            this._events.add(tagsInput, 'focus', () => this._renderTagSuggestions());
            this._events.add(document, 'click', (e) => this._handleClickOutsideTags(e));
        }

        [titleInput, urlInput, iconInput, this.refs.iconTextInput].forEach((input) => {
            if (!input) return;
            this._events.add(input, 'keypress', (e) => {
                if (e.key === 'Enter') {
                    this._handleDialogSave();
                }
            });
        });
    }

    _bindGlobalEvents() {
        this._events.add(window, 'quicklink:add', () => this.openDialog());

        this._events.add(window, 'quicklink:edit', (e) => {
            const detail = e.detail || {};
            const source = detail.source || null;
            this.openDialog(detail.item || detail, source);
        });
    }

    openDialog(link = null, source = null) {
        if (!this.dialogOverlay || this.isDestroyed) return;
        this._dialogRevision += 1;
        this._debouncedPreview.cancel();

        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLElement && !this.dialogOverlay.contains(activeEl)) {
            this._previousActiveElement = activeEl;
        }

        const { titleInput, urlInput, iconInput, dockCheckbox, dialogTitle, refreshIconRow } =
            this.refs;

        this.editState.isEditing = Boolean(link && link._id);
        this.editState.editingId = link ? link._id : null;
        this.editState.source = source;
        const appearance = !link?.icon ? normalizeIconAppearance(link?.iconAppearance) : null;
        this.editState.iconMode = resolveIconMode(link || {});
        this.editState.iconColor = appearance?.color || 'blue';
        const customColor = resolveIconColor(this.editState.iconColor) || ICON_PALETTE.blue;
        if (this.refs.customColorInput) this.refs.customColorInput.value = customColor;

        const rawTags = link && Array.isArray(link.tags) ? link.tags : [];
        const nextTags = [];
        const seenLower = new Set();
        for (const t of rawTags) {
            const normalized = String(t || '')
                .trim()
                .slice(0, store.CONFIG.MAX_TAG_LENGTH);
            if (!normalized) continue;
            const key = normalized.toLowerCase();
            if (seenLower.has(key)) continue;
            seenLower.add(key);
            nextTags.push(normalized);
            if (nextTags.length >= store.CONFIG.MAX_TAGS_PER_ITEM) break;
        }
        this.editState.tags = nextTags;

        if (this.refs.tagsSuggestions) this.refs.tagsSuggestions.replaceChildren();
        if (this.refs.tagsInput) this.refs.tagsInput.value = '';

        this._renderTags();

        if (dialogTitle) {
            dialogTitle.textContent = this.editState.isEditing
                ? t('dialogEditLink')
                : t('dialogAddLink');
        }

        this.refs.deleteBtn?.classList.toggle('hidden', !this.editState.isEditing);
        refreshIconRow?.classList.toggle('hidden', !this.editState.isEditing);
        if (this.refs.refreshIconBtn) this.refs.refreshIconBtn.disabled = false;
        if (this.refs.refreshIconLabel)
            this.refs.refreshIconLabel.textContent = t('iconCacheRefreshBtn');

        if (titleInput) titleInput.value = link ? link.title : '';
        if (urlInput) urlInput.value = link ? link.url : '';
        if (iconInput) iconInput.value = link ? link.icon || '' : '';
        if (this.refs.iconTextInput) this.refs.iconTextInput.value = appearance?.text || '';
        this._syncColorWell();
        this._setIconMode(this.editState.iconMode, false);

        if (dockCheckbox) {
            if (link && link._id) {
                dockCheckbox.checked = store.isPinned(link._id);
            } else {
                dockCheckbox.checked = store.hasDockCapacity();
            }
        }
        const originalUrl = this._normalizeUrl(link?.url || '');
        this._editBaseline = this.editState.isEditing
            ? {
                  title: link.title?.trim() || this._getTitleFromUrl(originalUrl),
                  url: originalUrl,
                  icon: link.icon?.trim() || '',
                  iconAppearance: appearance || undefined,
                  tags: nextTags.slice(),
                  pinned: Boolean(dockCheckbox?.checked)
              }
            : null;

        this._clearUrlValidation();
        this._updatePreviewIcon();
        this.dialogOverlay.classList.add('active');
        this.dialogOverlay.setAttribute('aria-hidden', 'false');

        const hitTestEl =
            this.dialogOverlay.querySelector('.quicklink-dialog') || this.dialogOverlay;
        modalLayer.register(
            MODAL_ID,
            modalLayer.constructor.LEVEL.DIALOG,
            this.dialogOverlay,
            () => this.closeDialog(),
            { hitTestElement: hitTestEl, zIndexElement: this.dialogOverlay }
        );
        modalLayer.bringToFront(MODAL_ID);

        const focusTarget = this.editState.isEditing ? titleInput : urlInput;
        this._timers.setTimeout('focusTitle', () => focusTarget?.focus(), 100);
    }

    closeDialog() {
        if (!this.dialogOverlay) return;

        this._timers.clearTimeout('focusTitle');
        const prevFocus = this._previousActiveElement;
        this._previousActiveElement = null;

        const wasActive = this.dialogOverlay.classList.contains('active');
        if (!wasActive) {
            if (this.dialogOverlay.contains(document.activeElement)) {
                restoreFocus(prevFocus, { excludeRoot: this.dialogOverlay });
                blurActiveElementWithin(this.dialogOverlay);
            }
            return;
        }

        this.dialogOverlay.classList.remove('active');
        if (this.dialogOverlay.contains(document.activeElement)) {
            restoreFocus(prevFocus, { excludeRoot: this.dialogOverlay });
            blurActiveElementWithin(this.dialogOverlay);
        }
        this.dialogOverlay.setAttribute('aria-hidden', 'true');
        modalLayer.unregister(MODAL_ID);
        this._dialogRevision += 1;
        this._editBaseline = null;
        this._debouncedPreview.cancel();
        this._releasePreviewIcon();

        const wasFromLaunchpad = this.editState.source === 'launchpad';

        this.editState.isEditing = false;
        this.editState.editingId = null;
        this.editState.source = null;
        this.editState.tags = [];
        this.editState.iconMode = 'auto';
        this.editState.iconColor = 'blue';

        if (wasFromLaunchpad) {
            launchpad.resumeFromPaused();
        }
    }

    _clearUrlValidation() {
        const { urlInput, urlError } = this.refs;
        if (urlError) urlError.textContent = '';
        if (urlInput) {
            urlInput.removeAttribute('aria-invalid');
            urlInput.classList.remove('quicklink-input-invalid');
        }
    }

    _setCustomColor(value, { updateNative = true } = {}) {
        const color = normalizeCustomIconColor(value);
        if (!color) return false;
        this.editState.iconColor = color;
        if (updateNative && this.refs.customColorInput) this.refs.customColorInput.value = color;
        this._syncColorWell();
        this._updatePreviewIcon();
        return true;
    }

    _setUrlInvalid(message) {
        const { urlInput, urlError } = this.refs;
        if (urlError) urlError.textContent = message;
        if (urlInput) {
            urlInput.setAttribute('aria-invalid', 'true');
            urlInput.classList.add('quicklink-input-invalid');
        }
    }

    async _handleDialogSave() {
        const revision = this._dialogRevision;
        if (
            !this.dialogOverlay?.classList.contains('active') ||
            this._savingDialogRevision === revision
        )
            return;
        const { titleInput, urlInput, iconInput, dockCheckbox } = this.refs;
        const editingId = this.editState.isEditing ? this.editState.editingId : null;
        const baseline = this._editBaseline;

        const title = titleInput?.value.trim() || '';
        let url = urlInput?.value.trim() || '';
        const icon = this.editState.iconMode === 'custom' ? iconInput?.value.trim() || '' : '';
        const text = truncateIconText(this.refs.iconTextInput?.value, 2);
        const iconAppearance =
            this.editState.iconMode === 'text'
                ? {
                      mode: 'text',
                      text: text || this._getInitial(title || url || '?'),
                      color: this.editState.iconColor
                  }
                : undefined;

        this._clearUrlValidation();

        if (!url) {
            urlInput?.focus();
            return;
        }

        if (!isValidQuicklinkUrl(url)) {
            this._setUrlInvalid(t('toastInvalidUrl'));
            urlInput?.focus();
            return;
        }

        url = this._normalizeUrl(url);
        const wantPinned = Boolean(dockCheckbox?.checked);
        const draft = {
            title: title || this._getTitleFromUrl(url),
            url,
            icon,
            iconAppearance,
            tags: this.editState.tags.slice()
        };

        this._savingDialogRevision = revision;
        try {
            let saved;
            if (editingId) {
                // An unchanged field belongs to the latest sync snapshot, not this open form.
                const updates = Object.fromEntries(
                    Object.entries(draft).filter(
                        ([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline?.[key])
                    )
                );
                saved = Object.keys(updates).length
                    ? await store.updateItem(editingId, updates)
                    : store.getItem(editingId);
                if (!saved) return;

                if (wantPinned && !baseline?.pinned) {
                    const result = await store.pinToDock(editingId);
                    if (!result?.ok && result?.reason === 'full') {
                        toast(t('toastSavedButDockFull'));
                    }
                } else if (!wantPinned && baseline?.pinned) {
                    await store.unpinFromDock(editingId);
                }
            } else {
                saved = await store.addItem(draft);

                if (wantPinned && saved?._id) {
                    const result = await store.pinToDock(saved._id);
                    if (!result?.ok && result?.reason === 'full') {
                        toast(t('toastSavedButDockFull'));
                    }
                }
            }

            this._cacheIconAfterSave(saved.url, saved.icon);

            if (revision === this._dialogRevision) this.closeDialog();
        } catch (error) {
            console.error('[QuickLinksApp] Save failed:', error);
        } finally {
            if (this._savingDialogRevision === revision) this._savingDialogRevision = null;
        }
    }

    async _handleDialogDelete() {
        const id = this.editState.editingId;
        const revision = this._dialogRevision;
        if (!id || this._savingDialogRevision === revision) return;

        this._savingDialogRevision = revision;
        try {
            await store.deleteItem(id);
            if (revision === this._dialogRevision) this.closeDialog();
        } catch (error) {
            console.error('[QuickLinksApp] Delete failed:', error);
        } finally {
            if (this._savingDialogRevision === revision) this._savingDialogRevision = null;
        }
    }

    async _handleRefreshIconCache() {
        if (!this.editState.editingId) return;
        const revision = this._dialogRevision;

        const { urlInput, iconInput, refreshIconBtn, refreshIconLabel } = this.refs;
        const url = urlInput?.value.trim();

        if (!url) {
            toast(t('toastUrlRequired'));
            return;
        }

        const normalizedUrl = this._normalizeUrl(url);
        const customIconUrl =
            this.editState.iconMode === 'custom' ? iconInput?.value.trim() || '' : '';
        const cacheKey = buildIconCacheKey(normalizedUrl, customIconUrl);

        if (!cacheKey) {
            toast(t('toastInvalidUrl'));
            return;
        }

        if (refreshIconBtn) {
            refreshIconBtn.disabled = true;
        }
        const originalLabel = refreshIconLabel?.textContent;
        if (refreshIconLabel) {
            refreshIconLabel.textContent = t('iconCacheRefreshing');
        }

        try {
            await iconCache.init();
            iconCache.removeFromNegativeCache(cacheKey);

            const success = customIconUrl
                ? await iconCache.refreshIcon(cacheKey, [customIconUrl])
                : await this._discoverAndCacheIcon(cacheKey, normalizedUrl);

            if (revision !== this._dialogRevision) return;
            if (success) {
                toast(t('iconCacheRefreshed'));
                this._updatePreviewIcon();
            } else {
                toast(t('iconCacheRefreshFailed'));
            }
        } catch (error) {
            console.error('[QuickLinksApp] Refresh icon cache failed:', error);
            if (revision === this._dialogRevision) toast(t('iconCacheRefreshFailed'));
        } finally {
            if (revision === this._dialogRevision) {
                if (refreshIconBtn) refreshIconBtn.disabled = false;
                if (refreshIconLabel) {
                    refreshIconLabel.textContent = originalLabel || t('iconCacheRefreshBtn');
                }
            }
        }
    }

    _releasePreviewIcon() {
        const previewIcon = this.refs.previewIcon;
        const img = previewIcon?.querySelector('img');
        if (img) releaseFaviconImage(img);
        previewIcon?.replaceChildren();
    }

    _updatePreviewIcon() {
        const { urlInput, titleInput, iconInput, previewIcon } = this.refs;
        if (!previewIcon) return;

        const url = urlInput?.value.trim();
        const title = titleInput?.value.trim();
        const customIcon = this.editState.iconMode === 'custom' ? iconInput?.value.trim() : '';

        this._releasePreviewIcon();
        previewIcon.classList.remove('is-empty');

        if (this.editState.iconMode === 'text') {
            const typedText = truncateIconText(this.refs.iconTextInput?.value, 2);
            const inferredText = title || url ? this._getInitial(title || url) : '';
            const isPlaceholder = !typedText && !inferredText;
            const appearance = {
                mode: 'text',
                text: typedText || inferredText || 'Aa',
                color: this.editState.iconColor
            };
            const node = createTextIconContent({ title, url }, 'preview', appearance);
            if (isPlaceholder) {
                node.classList.add('is-placeholder');
            }
            previewIcon.appendChild(node);
            return;
        }

        const normalizedUrl = url ? this._normalizeUrl(url) : '';
        const urls = [customIcon, ...getFaviconUrlCandidates(normalizedUrl, { size: 64 })].filter(
            Boolean
        );

        if (urls.length > 0) {
            const img = document.createElement('img');
            img.alt = '';

            let fallbackNode = null;
            const fallbackToInitial = () => {
                if (fallbackNode) return;
                img.style.display = 'none';
                fallbackNode = document.createElement('span');
                fallbackNode.className = 'preview-fallback';
                fallbackNode.textContent = this._getInitial(title || url || '?');
                previewIcon.appendChild(fallbackNode);
            };

            const cacheKey = buildIconCacheKey(normalizedUrl, customIcon || '');
            setImageSrcWithFallback(img, urls, fallbackToInitial, {
                cacheKey,
                customIconUrl: customIcon || undefined,
                cacheMode: 'read-only',
                pageUrl: customIcon ? undefined : normalizedUrl,
                onPending: customIcon ? undefined : fallbackToInitial,
                onResolved: () => {
                    fallbackNode?.remove();
                    fallbackNode = null;
                    img.style.display = '';
                }
            });
            previewIcon.appendChild(img);
            return;
        }

        const fallback = document.createElement('span');
        fallback.className = 'preview-fallback';
        if (title || url) {
            fallback.textContent = this._getInitial(title || url || '?');
        } else {
            previewIcon.classList.add('is-empty');
            fallback.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 14.5 14.5 9.5"/><path d="m7.25 17.75-1 1a3.536 3.536 0 0 1-5-5l3-3a3.536 3.536 0 0 1 5 0" transform="translate(3)"/><path d="m16.75 6.25 1-1a3.536 3.536 0 0 1 5 5l-3 3a3.536 3.536 0 0 1-5 0" transform="translate(-3)"/></svg>`;
        }
        previewIcon.appendChild(fallback);
    }

    _syncModeSlotVisibility() {
        if (!this.refs.modeSlot) return;
        const hideAutoSlot = this.editState.iconMode === 'auto' && !this.editState.isEditing;
        this.refs.modeSlot.classList.toggle('hidden', hideAutoSlot);
    }

    _setIconMode(mode, updatePreview = true) {
        if (!['auto', 'custom', 'text'].includes(mode)) mode = 'auto';
        this.editState.iconMode = mode;
        if (this.refs.iconMode) {
            this.refs.iconMode.dataset.activeMode = mode;
        }
        for (const button of this.refs.iconMode?.querySelectorAll('[data-mode]') || []) {
            button.setAttribute('aria-checked', String(button.dataset.mode === mode));
        }
        for (const panel of this.dialogOverlay?.querySelectorAll('[data-icon-panel]') || []) {
            panel.classList.toggle('hidden', panel.dataset.iconPanel !== mode);
        }
        this._syncModeSlotVisibility();
        if (updatePreview) this._updatePreviewIcon();
    }

    _syncColorWell() {
        const isPreset = Object.prototype.hasOwnProperty.call(
            ICON_PALETTE,
            this.editState.iconColor
        );
        const color = resolveIconColor(this.editState.iconColor) || ICON_PALETTE.blue;
        this.refs.colorWell?.style.setProperty('--quicklink-color', color);
        this.refs.colorWell?.classList.toggle('is-selected', !isPreset);
        this.refs.colorWell?.setAttribute('aria-checked', String(!isPreset));
        for (const swatch of this.refs.colorSwatches?.querySelectorAll(
            '.quicklink-color-swatch[data-color-key]'
        ) || []) {
            const selected = isPreset && swatch.dataset.colorKey === this.editState.iconColor;
            swatch.classList.toggle('is-selected', selected);
            swatch.setAttribute('aria-checked', String(selected));
        }
        if (this.refs.customColorInput) this.refs.customColorInput.value = color;
    }

    _handleTagKeydown(e) {
        if (e.isComposing || e.keyCode === 229) return;

        if (e.key === 'Enter') {
            e.preventDefault();
            this._addTagFromInput();
        } else if (e.key === 'Backspace' && !e.target.value) {
            if (this.editState.tags.length > 0) {
                this._removeTag(this.editState.tags[this.editState.tags.length - 1]);
            }
        }
    }

    _addTagFromInput() {
        const input = this.refs.tagsInput;
        if (!input) return;

        const value = input.value.trim();
        if (value) {
            if (this._addTag(value)) {
                input.value = '';
                this._renderTagSuggestions(); // Refresh suggestions
            }
        }
    }

    _addTag(tag) {
        if (!tag) return false;

        if (this.editState.tags.length >= store.CONFIG.MAX_TAGS_PER_ITEM) {
            toast(t('toastMaxTagsReached'));
            return false;
        }

        const normalized = String(tag).trim().slice(0, store.CONFIG.MAX_TAG_LENGTH);

        if (!normalized) return false;

        const normalizedLower = normalized.toLowerCase();

        if (this.editState.tags.some((t) => String(t).toLowerCase() === normalizedLower)) {
            return false;
        }

        this.editState.tags.push(normalized);
        this._renderTags();
        return true;
    }

    _removeTag(tagToRemove) {
        const currentLength = this.editState.tags.length;
        this.editState.tags = this.editState.tags.filter((t) => t !== tagToRemove);

        if (this.editState.tags.length < currentLength) {
            this._renderTags();
        }
    }

    _renderTags() {
        const container = this.refs.tagsContainer;
        if (!container) return;

        container.replaceChildren();

        const tagsSnapshot = [...this.editState.tags];

        tagsSnapshot.forEach((tag, index) => {
            const tagEl = document.createElement('span');
            tagEl.className = 'quicklink-tag';
            tagEl.dataset.tagIndex = index;

            const textNode = document.createTextNode(tag);
            tagEl.appendChild(textNode);

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'quicklink-tag-remove';
            removeBtn.setAttribute('aria-label', `Remove tag: ${tag}`);
            removeBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M18 6L6 18M6 6l12 12"></path></svg>`;

            const tagValue = tag;

            removeBtn.onmousedown = (e) => {
                e.preventDefault();
                e.stopPropagation();
            };

            removeBtn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                this._removeTag(tagValue);
            };

            tagEl.appendChild(removeBtn);
            container.appendChild(tagEl);
        });
    }

    _renderTagSuggestions() {
        const container = this.refs.tagsSuggestions;
        const input = this.refs.tagsInput;
        if (!container || !input) return;

        const query = input.value.trim().toLowerCase();

        if (!query) {
            container.replaceChildren();
            container.classList.remove('visible');
            return;
        }

        const availableTags = store.getTags();
        const existingTagsSnapshot = [...this.editState.tags];
        const existingTagsSet = new Set(existingTagsSnapshot);

        const matches = availableTags
            .filter((t) => !existingTagsSet.has(t))
            .filter((t) => t.toLowerCase().includes(query));

        if (matches.length === 0) {
            container.replaceChildren();
            container.classList.remove('visible');
            return;
        }

        container.replaceChildren();
        matches.slice(0, 8).forEach((tagName) => {
            const el = document.createElement('button');
            el.type = 'button'; // Prevent form submission
            el.className = 'quicklink-tag-suggestion';
            el.textContent = tagName;

            el.onmousedown = (e) => {
                e.preventDefault(); // Prevent input blur
                e.stopPropagation();
            };

            el.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();

                this._addTag(tagName);
                input.value = '';

                container.replaceChildren();
                container.classList.remove('visible');

                input.focus();
            };

            container.appendChild(el);
        });
        container.classList.add('visible');
    }

    _handleClickOutsideTags(e) {
        const container = this.refs.tagsSuggestions;
        const input = this.refs.tagsInput;

        if (!container) return;

        const isOutside =
            !container.contains(e.target) &&
            !input?.contains(e.target) &&
            !e.target.closest('.quicklink-tags-wrapper');

        if (isOutside) {
            container.replaceChildren();
            container.classList.remove('visible');
        }
    }

    _normalizeUrl(url) {
        return normalizeUrlForNavigation(url);
    }

    _getTitleFromUrl(url) {
        try {
            const urlObj = new URL(url);
            const hostname = urlObj.hostname.replace(/^www\./i, '');
            return hostname.charAt(0).toUpperCase() + hostname.slice(1);
        } catch {
            return url;
        }
    }

    _getInitial(text) {
        return getInitial(text);
    }

    async _cacheIconAfterSave(url, customIcon) {
        const cacheKey = buildIconCacheKey(url, customIcon || '');
        if (!cacheKey) return;

        try {
            await iconCache.init();

            if (customIcon) {
                const success = await this._fetchAndCacheIcon(cacheKey, customIcon);
                if (success) {
                    iconCache.removeFromNegativeCache(cacheKey);
                }
                return;
            }

            if (await this._discoverAndCacheIcon(cacheKey, url)) {
                iconCache.removeFromNegativeCache(cacheKey);
                return;
            }

            iconCache.addToNegativeCache(cacheKey);
        } catch (error) {
            console.warn('[QuickLinksApp] Icon cache after save failed:', error);
        }
    }

    async _fetchAndCacheIcon(cacheKey, url) {
        if (!cacheKey || !url) return false;
        return iconCache.refreshIcon(cacheKey, [url]);
    }

    async _discoverAndCacheIcon(cacheKey, pageUrl) {
        return browserServices.capabilities.offscreenFavicon
            ? this._discoverAndCacheIconViaWorker(cacheKey, pageUrl)
            : this._discoverAndCacheIconInPage(cacheKey, pageUrl);
    }

    async _discoverAndCacheIconInPage(cacheKey, pageUrl) {
        const discovered = await discoverFaviconUrlCandidates(pageUrl);
        const conventional = getFaviconUrlCandidates(pageUrl, { size: 64 });
        const candidates = [...new Set([...discovered, ...conventional])];
        return iconCache.refreshIcon(cacheKey, candidates);
    }

    async _discoverAndCacheIconViaWorker(cacheKey, pageUrl) {
        const { discoverIconViaBackground } = await import('../../platform/icon-fetch-bridge.js');
        const discovered = await discoverIconViaBackground(pageUrl);
        if (!discovered?.blob) return false;
        return iconCache.set(cacheKey, discovered.blob, discovered.meta?.sourceUrl || '', {
            ...discovered.meta,
            mimeType: discovered.blob.type || discovered.meta?.mimeType || ''
        });
    }

    destroy() {
        if (this.isDestroyed) return;

        this._dialogRevision += 1;
        this._debouncedPreview.cancel();
        this._releasePreviewIcon();

        if (this.dialogOverlay?.classList.contains('active')) {
            this.dialogOverlay.classList.remove('active');
            this.dialogOverlay.setAttribute('aria-hidden', 'true');
            modalLayer.unregister(MODAL_ID);
        }

        this.dialogOverlay = null;
        this.refs = {};

        super.destroy();
    }
}

export async function initQuickLinks() {
    const app = new QuickLinksApp();
    await app.init();
}
