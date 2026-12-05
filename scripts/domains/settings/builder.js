import { t, tOr } from '../../platform/i18n.js';
import { toast } from '../../shared/toast.js';
import { clamp, escapeHtml } from '../../shared/text.js';
import { patchSyncSettings } from '../../platform/settings-repo.js';
import { browserServices } from '../../platform/browser-services.js';
import { enhancePopupSelects, syncPopupSelect } from '../../shared/mac-popup-select.js';

const CONTROL_TYPES = new Set(['toggle', 'select', 'slider']);
const POPUP_CHEVRONS_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6.25L8 3.25L11 6.25"/><path d="M5 9.75L8 12.75L11 9.75"/></svg>`;

function i18n(key, fallback = '') {
    return tOr(key, fallback);
}

function attr(name, value) {
    if (value === null || typeof value === 'undefined' || value === '') return '';
    return ` ${name}="${escapeHtml(value)}"`;
}

function byIdIn(container, id) {
    const el = document.getElementById(id);
    if (!container || !el) return null;
    return container.contains(el) ? el : null;
}

function oneIn(container, selector) {
    const el = document.querySelector(selector);
    if (!container || !el) return null;
    return container.contains(el) ? el : null;
}

export class SettingsBuilder {
    constructor(container, config = {}) {
        this.container = container;
        this.sections = Array.isArray(config.sections) ? config.sections : [];
        this.onAfterLoad = config.onAfterLoad;
        this._disposeFns = [];
        this.state = {
            storage: {
                sync: {},
                local: {}
            },
            values: new Map()
        };
    }

    async init() {
        this.render();
        this.bind();
        await this.load();
        return this;
    }

    render() {
        if (!this.container) return;
        const html = this.sections
            .filter((section) => section?.type === 'section')
            .map((section) => this._renderSection(section))
            .join('');
        this.container.innerHTML = html;
        enhancePopupSelects(this.container);
    }

    bind() {
        this.dispose();

        for (const { section, row } of this._rows()) {
            const context = this._ctx(row, section);

            if (row.type === 'custom') {
                void this._safeCall(row.bind, context, 'bind');
                continue;
            }

            if (!row.id || !CONTROL_TYPES.has(row.type)) continue;

            const control = byIdIn(this.container, row.id);
            if (!control) continue;

            if (row.type === 'slider') {
                const onInput = () => {
                    const raw = this._readInputValue(row, control);
                    this._applySliderUi(row, raw);
                    if (typeof row.onInput === 'function') {
                        void this._safeCall(
                            row.onInput,
                            this._ctx(row, section, { value: raw }),
                            'onInput'
                        );
                    }
                };
                control.addEventListener('input', onInput);
                this._disposeFns.push(() => control.removeEventListener('input', onInput));
            }

            if (row.type === 'select' && row.presentation === 'segmented') {
                this._bindSegmentedEvents(row, control);
            }

            let toggleWrites = Promise.resolve();
            let toggleRevision = 0;
            const onChange = () => {
                const raw = this._readInputValue(row, control);
                if (row.type === 'toggle') {
                    const revision = ++toggleRevision;
                    const save = () =>
                        this._handleChange(
                            row,
                            section,
                            control,
                            raw,
                            () => revision === toggleRevision
                        );
                    toggleWrites = toggleWrites.then(save, save);
                    return;
                }
                if (row.type === 'select') {
                    this._syncSelectPresentation(row, control);
                }
                void this._handleChange(row, section, control, raw);
            };

            control.addEventListener('change', onChange);
            this._disposeFns.push(() => control.removeEventListener('change', onChange));

            void this._safeCall(row.bind, context, 'bind');
        }
    }

    async load() {
        const syncDefaults = {};
        const localDefaults = {};

        for (const { row } of this._rows()) {
            if (!row.storageKey) continue;

            const area = row.storageArea === 'local' ? 'local' : 'sync';
            const defaults = area === 'local' ? localDefaults : syncDefaults;

            if (!Object.hasOwn(defaults, row.storageKey)) {
                defaults[row.storageKey] = row.defaultValue;
            }
        }

        const failedAreas = new Set();
        let loadFailed = false;
        const readArea = async (area, defaults) => {
            if (Object.keys(defaults).length === 0) return {};
            try {
                return (await browserServices.storage[area].get(defaults)) || {};
            } catch (error) {
                failedAreas.add(area);
                loadFailed = true;
                console.error('[settings:builder] storage read failed:', { area, error });
                return {};
            }
        };
        const [sync, local] = await Promise.all([
            readArea('sync', syncDefaults),
            readArea('local', localDefaults)
        ]);
        this.state.storage.sync = sync;
        this.state.storage.local = local;

        for (const { section, row } of this._rows()) {
            const area = row.storageArea === 'local' ? 'local' : 'sync';
            if (row.storageKey && failedAreas.has(area)) continue;
            const context = this._ctx(row, section);

            if (row.type === 'custom') {
                await this._safeCall(row.load, context, 'load');
                continue;
            }

            if (!row.id || !CONTROL_TYPES.has(row.type)) continue;

            const control = byIdIn(this.container, row.id);
            if (!control) continue;

            let value;

            if (typeof row.read === 'function') {
                try {
                    value = await row.read(context);
                } catch (error) {
                    loadFailed = true;
                    console.error('[settings:builder] row read failed:', { rowId: row.id, error });
                    continue;
                }
            } else if (row.storageKey) {
                value = this.state.storage?.[area]?.[row.storageKey];
            } else {
                value = row.defaultValue;
            }

            if (typeof row.toInput === 'function') {
                value = row.toInput(value, context);
            }

            if (typeof value === 'undefined') {
                value = row.defaultValue;
            }

            this._applyInputValue(row, control, value);

            const normalized = await this._normalizeStorageValue(
                row,
                this._readInputValue(row, control),
                section
            );
            this.state.values.set(row.id, normalized);
            if (row.disableUntilLoaded) control.disabled = false;

            await this._safeCall(row.load, context, 'load');
        }

        if (loadFailed) toast(t('macSettingsContentLoadError'));
        if (typeof this.onAfterLoad === 'function') {
            await this.onAfterLoad({
                builder: this,
                container: this.container,
                storage: this.state.storage,
                values: this.state.values
            });
        }
    }

    dispose() {
        for (const off of this._disposeFns) {
            try {
                off();
            } catch {}
        }
        this._disposeFns = [];
    }

    getById(id) {
        return byIdIn(this.container, id);
    }

    query(selector) {
        return oneIn(this.container, selector);
    }

    async _handleChange(row, section, control, raw, isLatest = () => true) {
        const normalized = await this._normalizeStorageValue(row, raw, section);

        try {
            await this._persistValue(row, normalized, section);
        } catch (error) {
            if (row.type === 'toggle' && this.state.values.has(row.id) && isLatest()) {
                const saved = this.state.values.get(row.id);
                const value =
                    typeof row.toInput === 'function'
                        ? row.toInput(saved, this._ctx(row, section))
                        : saved;
                this._applyInputValue(row, control, value);
            }
            console.error('[settings:builder] persist failed:', { rowId: row?.id, error });
            toast(t('settingsSaveFailed'));
            return;
        }
        this.state.values.set(row.id, normalized);

        if (typeof row.onChange === 'function') {
            await this._safeCall(
                row.onChange,
                this._ctx(row, section, { value: normalized }),
                'onChange'
            );
        }
    }

    _renderSection(section) {
        const sectionClass = section.className ? ` ${section.className}` : '';
        const sectionStyle = section.style ? ` style="${escapeHtml(section.style)}"` : '';
        const title = i18n(section.titleKey, section.title || '');
        const titleHtml = title
            ? `<h3 class="mac-settings-section-title">${escapeHtml(title)}</h3>`
            : '';
        const rows = Array.isArray(section.rows) ? section.rows : [];

        return `
            <div class="mac-settings-section${sectionClass}"${sectionStyle}>
                ${titleHtml}
                <div class="mac-settings-section-content">
                    ${rows.map((row) => this._renderRow(row)).join('')}
                </div>
            </div>
        `;
    }

    _renderRow(row) {
        if (!row?.type) return '';

        if (row.type === 'custom') {
            if (typeof row.html === 'string') return row.html;
            return this._renderRowShell(
                row,
                typeof row.controlHtml === 'string' ? row.controlHtml : ''
            );
        }

        if (row.type === 'toggle') {
            const descriptionId =
                row.id && (row.descKey || row.desc) && !row.descHtml
                    ? `${row.id}-description`
                    : null;
            const control = `
                <label class="mac-toggle">
                    <input type="checkbox" class="mac-toggle-input"${row.disableUntilLoaded ? ' disabled' : ''}${attr('id', row.id)}${attr('aria-describedby', descriptionId)}>
                    <span class="mac-toggle-track"></span>
                    <span class="mac-toggle-thumb"></span>
                </label>
            `;
            return this._renderRowShell(row, control);
        }

        if (row.type === 'select') {
            const descriptionId =
                row.id && (row.descKey || row.desc) && !row.descHtml
                    ? `${row.id}-description`
                    : null;
            const optionList = Array.isArray(row.options) ? row.options : [];
            const options = optionList
                .map((option) => {
                    const optionText = i18n(option.labelKey, option.label || '');
                    return `<option value="${escapeHtml(option.value)}">${escapeHtml(optionText)}</option>`;
                })
                .join('');

            if (row.presentation === 'segmented') {
                const segmentButtons = optionList
                    .map((option, idx) => {
                        const optionText = i18n(option.labelKey, option.label || '');
                        const i18nAttr = option.labelKey
                            ? ` data-i18n="${escapeHtml(option.labelKey)}"`
                            : '';
                        const isSelected =
                            typeof row.defaultValue !== 'undefined'
                                ? String(option.value) === String(row.defaultValue)
                                : idx === 0;
                        return `<button type="button" class="mac-segmented-btn${isSelected ? ' is-active' : ''}" role="radio" aria-checked="${String(isSelected)}" data-segmented-for="${escapeHtml(row.id)}" data-value="${escapeHtml(option.value)}"${i18nAttr}>${escapeHtml(optionText)}</button>`;
                    })
                    .join('');

                const control = `
                    <div class="mac-select mac-select--segmented">
                        <select class="mac-select-input mac-select-native"${attr('id', row.id)} tabindex="-1" aria-hidden="true">${options}</select>
                        <div class="mac-segmented" role="radiogroup">${segmentButtons}</div>
                    </div>
                `;
                return this._renderRowShell(row, control);
            }

            const control = `
                <div class="mac-select">
                    <select class="mac-select-input"${row.disableUntilLoaded ? ' disabled' : ''}${attr('id', row.id)}${attr('aria-describedby', descriptionId)}>${options}</select>
                    <span class="mac-select-arrow" aria-hidden="true">
                        ${POPUP_CHEVRONS_SVG}
                    </span>
                </div>
            `;
            return this._renderRowShell(row, control);
        }

        if (row.type === 'slider') {
            const min = Number.isFinite(Number(row.min)) ? Number(row.min) : 0;
            const max = Number.isFinite(Number(row.max)) ? Number(row.max) : 100;
            const step = Number.isFinite(Number(row.step)) ? Number(row.step) : 1;
            const defaultValue = Number.isFinite(Number(row.defaultValue))
                ? Number(row.defaultValue)
                : min;
            const valueId = row.valueId || `${row.id}Value`;
            const fillHtml = row.fillId
                ? `<div class="mac-slider-fill" id="${escapeHtml(row.fillId)}"></div>`
                : '';

            const control = `
                <div class="mac-slider">
                    <div class="mac-slider-track-container">
                        ${fillHtml}
                        <input type="range" class="mac-slider-input"${attr('id', row.id)} min="${min}" max="${max}" step="${step}" value="${defaultValue}">
                    </div>
                    <span class="mac-slider-value" id="${escapeHtml(valueId)}">${escapeHtml(this._sliderLabel(row, defaultValue))}</span>
                </div>
            `;
            return this._renderRowShell(row, control);
        }

        return '';
    }

    _renderRowShell(row, controlHtml) {
        const rowClass = row.rowClassName ? ` ${row.rowClassName}` : '';
        const rowId = row.rowId ? ` id="${escapeHtml(row.rowId)}"` : '';
        const rowStyle = row.rowStyle ? ` style="${escapeHtml(row.rowStyle)}"` : '';
        const labelStyle = row.labelStyle ? ` style="${escapeHtml(row.labelStyle)}"` : '';
        const controlStyle = row.controlStyle ? ` style="${escapeHtml(row.controlStyle)}"` : '';

        const label = i18n(row.labelKey, row.label || '');
        const hasNativeLabel =
            row.id &&
            (row.type === 'toggle' || (row.type === 'select' && row.presentation !== 'segmented'));
        const titleTag = hasNativeLabel ? 'label' : 'span';
        const labelHtml = label
            ? `<${titleTag} class="mac-settings-row-title"${hasNativeLabel ? attr('for', row.id) : ''}>${escapeHtml(label)}</${titleTag}>`
            : '';

        const descText = row.descKey || row.desc ? i18n(row.descKey, row.desc || '') : '';
        const descTextHtml = descText
            ? `<span class="mac-settings-row-desc"${hasNativeLabel ? attr('id', `${row.id}-description`) : ''}>${escapeHtml(descText)}</span>`
            : '';
        const descHtml = typeof row.descHtml === 'string' ? row.descHtml : descTextHtml;

        return `
            <div class="mac-settings-row${rowClass}"${rowId}${rowStyle}>
                <div class="mac-settings-row-label"${labelStyle}>
                    ${labelHtml}
                    ${descHtml}
                </div>
                <div class="mac-settings-row-control"${controlStyle}>
                    ${controlHtml}
                </div>
            </div>
        `;
    }

    _readInputValue(row, control) {
        if (row.type === 'toggle') {
            return Boolean(control.checked);
        }

        if (row.type === 'slider') {
            const value = Number(control.value);
            if (!Number.isFinite(value)) return Number(row.defaultValue) || 0;
            return value;
        }

        return control.value;
    }

    _applyInputValue(row, control, value) {
        if (row.type === 'toggle') {
            control.checked = Boolean(value);
            return;
        }

        if (row.type === 'slider') {
            const min = Number.isFinite(Number(row.min)) ? Number(row.min) : 0;
            const max = Number.isFinite(Number(row.max)) ? Number(row.max) : 100;
            const fallback = Number.isFinite(Number(row.defaultValue))
                ? Number(row.defaultValue)
                : min;
            const numeric = Number.isFinite(Number(value)) ? Number(value) : fallback;
            const next = clamp(numeric, min, max);
            control.value = String(next);
            this._applySliderUi(row, next);
            return;
        }

        control.value = String(value ?? '');
        if (row.type === 'select') {
            this._syncSelectPresentation(row, control);
        }
    }

    _syncSelectPresentation(row, control) {
        if (row.presentation === 'segmented') {
            const currentVal = String(control.value ?? '');
            const buttons = this.container?.querySelectorAll(
                `.mac-segmented-btn[data-segmented-for="${row.id}"]`
            );
            buttons?.forEach((btn) => {
                if (!(btn instanceof HTMLButtonElement)) return;
                const isSelected = btn.dataset.value === currentVal;
                btn.classList.toggle('is-active', isSelected);
                btn.setAttribute('aria-checked', String(isSelected));
            });
            return;
        }
        syncPopupSelect(control);
    }

    _bindSegmentedEvents(row, control) {
        const buttons = Array.from(
            this.container?.querySelectorAll(
                `.mac-segmented-btn[data-segmented-for="${row.id}"]`
            ) || []
        ).filter((btn) => btn instanceof HTMLButtonElement);
        if (buttons.length === 0) return;

        const activate = (btn) => {
            const nextValue = btn.dataset.value ?? '';
            if (control.value === nextValue) return;
            control.value = nextValue;
            this._syncSelectPresentation(row, control);
            control.dispatchEvent(new Event('change', { bubbles: true }));
        };

        for (const btn of buttons) {
            const onClick = () => activate(btn);
            const onKeydown = (e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                const idx = buttons.indexOf(btn);
                const dir = e.key === 'ArrowRight' ? 1 : -1;
                const nextBtn = buttons[(idx + dir + buttons.length) % buttons.length];
                if (nextBtn) {
                    nextBtn.focus();
                    activate(nextBtn);
                }
            };
            btn.addEventListener('click', onClick);
            btn.addEventListener('keydown', onKeydown);
            this._disposeFns.push(() => {
                btn.removeEventListener('click', onClick);
                btn.removeEventListener('keydown', onKeydown);
            });
        }
    }

    _applySliderUi(row, value) {
        const slider = byIdIn(this.container, row.id);
        if (!slider) return;

        const min = Number.isFinite(Number(row.min)) ? Number(row.min) : 0;
        const max = Number.isFinite(Number(row.max)) ? Number(row.max) : 100;
        const safe = clamp(Number(value) || 0, min, max);
        const percent = max > min ? ((safe - min) / (max - min)) * 100 : 0;
        const percentText = `${percent}%`;

        slider.style.setProperty('--mac-slider-percent', percentText);

        const valueId = row.valueId || `${row.id}Value`;
        const valueEl = byIdIn(this.container, valueId);
        if (valueEl) {
            valueEl.textContent = this._sliderLabel(row, safe);
        }

        if (row.fillId) {
            const fill = byIdIn(this.container, row.fillId);
            if (fill) {
                fill.style.width = percentText;
            }
        }
    }

    _sliderLabel(row, value) {
        if (typeof row.formatValue === 'function') {
            return String(row.formatValue(value));
        }
        return `${value}`;
    }

    async _normalizeStorageValue(row, raw, section) {
        if (typeof row.fromInput === 'function') {
            return row.fromInput(raw, this._ctx(row, section));
        }
        return raw;
    }

    async _persistValue(row, value, section) {
        if (typeof row.write === 'function') {
            await row.write(value, this._ctx(row, section));
            return;
        }

        if (!row.storageKey) return;

        const area = row.storageArea === 'local' ? 'local' : 'sync';
        if (area === 'local') {
            await browserServices.storage.local.set({ [row.storageKey]: value });
        } else {
            await patchSyncSettings({ [row.storageKey]: value });
        }

        this.state.storage[area][row.storageKey] = value;
    }

    _ctx(row, section, extra = {}) {
        return {
            builder: this,
            container: this.container,
            section,
            row,
            storage: this.state.storage,
            values: this.state.values,
            ...extra
        };
    }

    async _safeCall(fn, context, phase) {
        if (typeof fn !== 'function') return;
        try {
            await fn(context);
        } catch (error) {
            console.error(`[MacSettings] settings builder ${phase} failed:`, error);
        }
    }

    *_rows() {
        for (const section of this.sections) {
            if (section?.type !== 'section') continue;
            const rows = Array.isArray(section.rows) ? section.rows : [];
            for (const row of rows) {
                yield { section, row };
            }
        }
    }
}

export function createSettingsBuilder(container, config) {
    return new SettingsBuilder(container, config);
}
