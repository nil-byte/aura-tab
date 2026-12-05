import { t } from '../platform/i18n.js';
import { getSearchSuggestionProvider } from '../platform/search-settings.js';
import { getOnlineSuggestionQuery, SearchSuggestionError } from '../platform/search-suggestions.js';

const HISTORY_COMMAND = /^@history(?:\s+(.*))?$/isu;
const INPUT_DELAY_MS = 180;
const SVG_NS = 'http://www.w3.org/2000/svg';

const HISTORY_ROW_ICON = [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M3.6 9h16.8M3.6 15h16.8' }],
    ['path', { d: 'M12 3a14.5 14.5 0 0 1 0 18 14.5 14.5 0 0 1 0-18' }]
];
const SUGGESTION_ROW_ICON = [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['path', { d: 'M20 20l-3.5-3.5' }]
];
const OPEN_HINT_ICON = [
    ['path', { d: 'M7 17L17 7' }],
    ['path', { d: 'M8 7h9v9' }]
];
const RETURN_HINT_ICON = [
    ['path', { d: 'M9 14L4 9l5-5' }],
    ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }]
];

function createSvgIcon(paths, { size = 15, strokeWidth = 1.8 } = {}) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const [tag, attrs] of paths) {
        const node = document.createElementNS(SVG_NS, tag);
        for (const [key, value] of Object.entries(attrs)) {
            node.setAttribute(key, value);
        }
        svg.appendChild(node);
    }
    return svg;
}

function appendSuggestionTitle(container, titleText, queryText) {
    const query = queryText.trimStart();
    if (
        query &&
        titleText.length > query.length &&
        titleText.toLowerCase().startsWith(query.toLowerCase())
    ) {
        const match = document.createElement('span');
        match.className = 'search-assist-match';
        match.textContent = titleText.slice(0, query.length);
        const completion = document.createElement('span');
        completion.className = 'search-assist-completion';
        completion.textContent = titleText.slice(query.length);
        container.append(match, completion);
        return;
    }
    container.textContent = titleText;
}

function formatHistoryDetail(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.host.replace(/^www\./i, '');
        const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '');
        const route = /^#(?:\/|!)/.test(parsed.hash) ? parsed.hash : '';
        return host + (path + parsed.search + route).slice(0, 80);
    } catch {
        return rawUrl;
    }
}

function parseHistoryCommand(input) {
    return HISTORY_COMMAND.exec(input.trimStart());
}

export class SearchAssist {
    constructor({
        container,
        input,
        events,
        search,
        onSelect,
        onSheetChange = null,
        awaitingOnlineConsent = false
    }) {
        this.container = container;
        this.input = input;
        this.search = search;
        this.onSelect = onSelect;
        this.onSheetChange = onSheetChange;
        const get = (id) => container?.querySelector(`#${id}`);
        this.panel = get('searchAssistPanel');
        if (!this.panel) return;
        this.historyButton = get('searchHistoryButton');
        this.scopeChip = get('searchHistoryScope');
        this.allow = get('searchHistoryAllow');
        this.title = get('searchAssistTitle');
        this.shortcut = get('searchAssistShortcut');
        this.list = get('searchAssistList');
        this.notice = get('searchAssistNotice');
        this.status = get('searchAssistStatus');
        this.historyButton.hidden = !search.historyAvailable;
        if (!search.historyAvailable && !search.suggestionsAvailable) {
            this.panel = null;
            return;
        }
        this.setHistoryButtonTitle = () => {
            const label = t('searchHistoryTrigger');
            this.historyButton.title = label;
            this.historyButton.setAttribute('aria-label', label);
        };
        this.setHistoryButtonTitle();
        this.rows = [];
        this.activeIndex = -1;
        this.revision = 0;
        this.suggestionProvider = null;
        this.awaitingOnlineConsent = awaitingOnlineConsent;
        this.earlySuggestionDraft = null;
        this.suggestionDraft = null;
        this.suggestionsDismissed = false;
        this.lastSuggestionOutcome = null;
        this.history = false;
        this.webDraft = '';
        this.composing = false;
        this.permissionPending = false;
        this.permissionDenied = false;
        this.historySession = 0;
        this.stopWatchingHistory = null;
        this._pointerInContainer = false;
        this._pointerResetTimer = 0;
        this._panelResizeObserver =
            typeof ResizeObserver === 'function'
                ? new ResizeObserver(() => {
                      if (!this.panel?.hidden) {
                          this.syncSheet(true);
                      }
                  })
                : null;
        this._panelResizeObserver?.observe(this.panel);

        input.setAttribute('role', 'combobox');
        input.setAttribute('aria-autocomplete', 'list');
        input.setAttribute('aria-controls', this.list.id);
        input.setAttribute('aria-expanded', 'false');

        events.add(input, 'input', (event) => {
            if (!this.composing && !event.isComposing) this.handleInput();
        });
        events.add(input, 'click', () => this.reopenSuggestions());
        events.add(input, 'compositionstart', () => {
            this.composing = true;
            this.earlySuggestionDraft = null;
            if (!this.history && !this.panel.hidden) {
                this.cancelPending();
                this.markLoading();
            } else {
                this.closePanel();
            }
        });
        events.add(input, 'compositionend', () => {
            this.composing = false;
            this.handleInput();
        });
        events.add(container, 'search:hidden', () => {
            this.composing = false;
            this.dismiss();
        });
        events.add(container, 'mousedown', (event) => {
            if (event.target === this.input) return;
            this._pointerInContainer = true;
            clearTimeout(this._pointerResetTimer);
            this._pointerResetTimer = setTimeout(() => {
                this._pointerInContainer = false;
            }, 400);
        });
        events.add(window, 'mouseup', () => {
            clearTimeout(this._pointerResetTimer);
            this._pointerInContainer = false;
        });
        events.add(container, 'focusout', (event) => {
            if (
                (this.permissionPending || this._pointerInContainer) &&
                event.relatedTarget === null
            ) {
                return;
            }
            if (
                !container.contains(event.relatedTarget) ||
                (event.target === this.input && !this.history)
            ) {
                this.dismiss();
            }
        });
        events.add(container, 'keydown', (event) => {
            if (
                event.key === 'Escape' &&
                event.target !== this.input &&
                (this.history || !this.panel.hidden)
            ) {
                event.preventDefault();
                event.stopPropagation();
                this.dismiss();
                this.input.focus();
            }
        });
        events.add(this.historyButton, 'mousedown', (event) => event.preventDefault());
        events.add(this.historyButton, 'click', () => {
            if (this.history) this.dismiss();
            else this.enterHistory(input.value);
            input.focus();
        });
        if (this.scopeChip) {
            events.add(this.scopeChip, 'mousedown', (event) => event.preventDefault());
            events.add(this.scopeChip, 'click', () => {
                this.dismiss();
                input.focus();
            });
        }
        events.add(this.allow, 'mousedown', (event) => event.preventDefault());
        events.add(this.allow, 'click', () => void this.requestAccess());
        events.add(this.list, 'mousedown', (event) => event.preventDefault());
        let lastPointerX = -1;
        let lastPointerY = -1;
        events.add(this.list, 'pointermove', (event) => {
            if (this.panel.dataset.loading === 'true') return;
            if (event.clientX === lastPointerX && event.clientY === lastPointerY) return;
            lastPointerX = event.clientX;
            lastPointerY = event.clientY;
            const option = event.target.closest('[data-result-index]');
            if (!option) return;
            const index = Number(option.dataset.resultIndex);
            if (index !== this.activeIndex) {
                this.highlight(index, { scroll: false });
            }
        });
        events.add(this.list, 'click', (event) => {
            const option = event.target.closest('[data-result-index]');
            if (option) this.select(Number(option.dataset.resultIndex));
        });
        events.add(window, 'languageChanged', () => {
            this.setHistoryButtonTitle();
            if (this.history) this.setScope();
            if (!this.panel.hidden) {
                this.render(this.statusKey, this.showAllow, { preserveLoading: true });
            }
        });
    }

    setOnline(value) {
        if (!this.panel) return;
        this.awaitingOnlineConsent = false;
        this.earlySuggestionDraft = null;
        const next = this.search.suggestionsAvailable ? getSearchSuggestionProvider(value) : null;
        if (next === this.suggestionProvider) return;
        this.suggestionProvider = next;
        // A new provider must not receive a draft typed before it was selected.
        this.suggestionDraft = null;
        this.lastSuggestionOutcome = null;
        if (!this.history) this.closePanel();
    }

    finishOnlineInitialization(value) {
        if (!this.awaitingOnlineConsent) return;
        const draft = this.earlySuggestionDraft;
        this.setOnline(value);
        if (
            this.suggestionProvider &&
            draft !== null &&
            draft === this.input.value &&
            this.input.ownerDocument.activeElement === this.input &&
            !this.history &&
            !this.composing
        ) {
            this.handleInput();
        }
    }

    handleInput() {
        if (!this.isVisible()) return;
        if (!this.history && this.search.historyAvailable) {
            const match = parseHistoryCommand(this.input.value);
            if (match?.[1] !== undefined) {
                this.enterHistory(match[1], '');
                return;
            }
        }
        if (!this.history) {
            const draft = this.input.value;
            const eligible = Boolean(draft.trim());
            this.suggestionsDismissed = false;
            this.suggestionDraft = this.suggestionProvider && eligible ? draft : null;
            this.earlySuggestionDraft = this.awaitingOnlineConsent && eligible ? draft : null;
        }
        this.refresh();
    }

    reopenSuggestions({ explicit = false } = {}) {
        if (
            !this.suggestionProvider ||
            this.history ||
            this.composing ||
            !this.isVisible() ||
            !this.panel.hidden ||
            this.timer != null ||
            this.controller ||
            this.suggestionDraft !== this.input.value ||
            (this.suggestionsDismissed && !explicit)
        ) {
            return false;
        }
        this.suggestionsDismissed = false;
        this.refresh();
        return true;
    }

    enterHistory(query, draft = this.input.value) {
        if (!this.isVisible()) return;
        this.earlySuggestionDraft = null;
        this.historySession++;
        this.history = true;
        this.permissionDenied = false;
        this.webDraft = draft;
        this.setScope();
        this.input.value = query;
        this.refresh();
    }

    setScope() {
        this.historyButton.setAttribute('aria-pressed', String(this.history));
        if (this.history) {
            this.container.dataset.assistMode = 'history';
        } else {
            delete this.container.dataset.assistMode;
        }
        if (this.scopeChip) {
            this.scopeChip.hidden = !this.history;
        }
        this.input.dataset.i18n = this.history ? 'searchHistoryPlaceholder' : 'searchPlaceholder';
        this.input.placeholder = t(this.input.dataset.i18n);
    }

    cancelPending() {
        clearTimeout(this.timer);
        this.timer = null;
        this.controller?.abort();
        this.controller = null;
        return ++this.revision;
    }

    syncSheet(open) {
        if (!this.panel) return;
        if (open) {
            const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
            const available = Math.max(
                0,
                Math.floor(viewportHeight - this.container.getBoundingClientRect().bottom - 12)
            );
            this.panel.style.setProperty('--search-assist-available-height', `${available}px`);
        } else {
            this.panel.style.removeProperty('--search-assist-available-height');
        }
        const height = open
            ? Math.ceil(this.panel.offsetHeight || this.panel.scrollHeight || 0)
            : 0;
        if (this.onSheetChange) {
            this.onSheetChange(Boolean(open), height);
            return;
        }
        if (open) {
            this.container.classList.add('is-sheet-open');
            this.container.style.setProperty('--search-sheet-ext', `${height}px`);
            this.container.closest('.layout-container')?.classList.add('has-assist-open');
        } else {
            this.container.classList.remove('is-sheet-open');
            this.container.style.removeProperty('--search-sheet-ext');
            this.container.closest('.layout-container')?.classList.remove('has-assist-open');
        }
    }

    closePanel() {
        if (!this.panel) return;
        this.cancelPending();
        this.panel.hidden = true;
        delete this.panel.dataset.loading;
        delete this.panel.dataset.assistKind;
        this.rows = [];
        this.activeIndex = -1;
        this.list.replaceChildren();
        this.list.hidden = true;
        this.list.removeAttribute('aria-busy');
        if (this.notice) {
            this.notice.hidden = true;
            this.notice.classList.remove('has-action');
        }
        this.status.hidden = true;
        this.status.textContent = '';
        this.allow.hidden = true;
        this.input.setAttribute('aria-expanded', 'false');
        this.input.removeAttribute('aria-activedescendant');
        this.syncSheet(false);
    }

    dismiss() {
        if (!this.panel) return;
        this.earlySuggestionDraft = null;
        this.closePanel();
        if (!this.history) return;
        this.historySession++;
        this.history = false;
        this.stopWatchingHistory?.();
        this.stopWatchingHistory = null;
        this.input.value = this.webDraft;
        this.webDraft = '';
        this.setScope();
    }

    markLoading() {
        this.highlight(-1, { scroll: false });
        this.panel.dataset.loading = 'true';
        this.list.setAttribute('aria-busy', 'true');
    }

    renderTypedQuery(statusKey = '') {
        this.rows = [{ kind: 'query', title: this.input.value.trim() }];
        this.render(statusKey);
    }

    refresh({ immediate = false } = {}) {
        if (!this.panel) return;
        if (!this.isVisible()) {
            this.closePanel();
            return;
        }
        const history = this.history;
        const query = history
            ? this.input.value.trim()
            : getOnlineSuggestionQuery(this.input.value);
        if (!history) {
            if (!this.suggestionProvider || !this.input.value.trim()) {
                this.closePanel();
                return;
            }
            if (!query) {
                this.cancelPending();
                this.highlight(-1, { scroll: false });
                this.lastSuggestionOutcome = 'local-only';
                this.renderTypedQuery();
                return;
            }
        }
        const kind = history ? 'history' : 'suggestion';
        const keepOpen =
            !this.panel.hidden &&
            this.panel.dataset.assistKind === kind &&
            (!history || this.rows.length > 0 || this.showAllow);

        const scheduleLoad = (revision) => {
            if (immediate) {
                void this.loadResults(query, history, revision);
                return;
            }
            this.timer = setTimeout(() => {
                this.timer = null;
                void this.loadResults(query, history, revision);
            }, INPUT_DELAY_MS);
        };

        if (keepOpen) {
            const revision = this.cancelPending();
            if (!history && this.rows[0]?.kind === 'query') this.renderTypedQuery();
            this.markLoading();
            scheduleLoad(revision);
            return;
        }

        this.closePanel();
        const revision = this.revision;
        if (history) this.render('searchHistoryChecking');
        else {
            this.render('searchAssistLoading');
            this.markLoading();
        }
        scheduleLoad(revision);
    }

    async loadResults(query, history, revision) {
        if (revision !== this.revision || !this.isVisible()) return;
        const controller = new AbortController();
        this.controller = controller;
        let rows;
        try {
            if (history) {
                const allowed = await this.search.hasHistoryAccess();
                if (revision !== this.revision) return;
                if (!allowed) {
                    this.rows = [];
                    this.render(
                        this.permissionDenied
                            ? 'searchHistoryPermissionDenied'
                            : 'searchHistoryPermission',
                        true
                    );
                    return;
                }
                this.stopWatchingHistory ??= this.search.onHistoryVisitsRemoved?.(() => {
                    if (this.history) {
                        this.closePanel();
                        this.refresh({ immediate: true });
                    }
                });
                rows = (await this.search.findHistory(query)).map((item) => ({
                    kind: 'history',
                    title: item.title || item.url,
                    detail: formatHistoryDetail(item.url),
                    url: item.url
                }));
            } else {
                rows = (
                    await this.search.suggest(query, controller.signal, this.suggestionProvider)
                ).map((title) => ({ kind: 'suggestion', title }));
            }
        } catch (error) {
            if (revision !== this.revision) return;
            if (history) {
                console.warn('[SearchAssist] History lookup failed:', error);
                this.rows = [];
                this.render('searchHistoryUnavailable');
            } else {
                this.lastSuggestionOutcome =
                    error instanceof SearchSuggestionError ? error.code : 'unexpected-error';
                this.renderTypedQuery('searchAssistUnavailable');
            }
            return;
        } finally {
            if (this.controller === controller) this.controller = null;
        }
        if (revision !== this.revision || !this.isVisible()) return;
        this.rows = rows;
        if (history) {
            const emptyKey = query ? 'searchHistoryEmpty' : 'searchHistoryPrompt';
            this.render(rows.length ? '' : emptyKey);
        } else {
            this.lastSuggestionOutcome = rows.length ? 'results' : 'empty';
            if (rows.length) this.render('');
            else this.renderTypedQuery();
        }
    }

    handleHistoryAccessGranted() {
        if (!this.panel || this.permissionPending) return;
        this.permissionDenied = false;
        if (this.history && this.isVisible()) {
            this.refresh({ immediate: true });
        }
    }

    async requestAccess() {
        if (!this.history || !this.isVisible() || this.permissionPending) return;
        const session = this.historySession;
        this.permissionPending = true;
        let granted = false;
        try {
            granted = Boolean(await this.search.requestHistoryAccess());
        } catch (error) {
            console.warn('[SearchAssist] History permission request failed:', error);
        }
        if (!granted) {
            try {
                granted = Boolean(await this.search.hasHistoryAccess());
            } catch {}
        }
        if (this.history && this.isVisible() && session === this.historySession) {
            this.permissionDenied = !granted;
            this.input.focus();
            this.permissionPending = false;
            this.refresh({ immediate: granted });
        } else {
            this.permissionPending = false;
            if (granted && this.history && this.isVisible()) {
                this.permissionDenied = false;
                this.refresh({ immediate: true });
            }
        }
    }

    isVisible() {
        return !this.container.hasAttribute('inert') && this.container.classList.contains('show');
    }

    render(statusKey = '', showAllow = false, { preserveLoading = false } = {}) {
        this.statusKey = statusKey;
        this.showAllow = showAllow;
        this.panel.hidden = false;
        this.panel.dataset.assistKind = this.history ? 'history' : 'suggestion';
        if (!preserveLoading) {
            delete this.panel.dataset.loading;
            this.list.removeAttribute('aria-busy');
        }
        this.title.textContent = t(
            this.history
                ? 'searchHistoryTitle'
                : this.rows[0]?.kind === 'suggestion'
                  ? this.suggestionProvider === 'google'
                      ? 'searchSuggestionsSourceGoogle'
                      : 'searchSuggestionsSource'
                  : 'searchAssistSearchCurrent'
        );
        this.shortcut.hidden = !this.history;
        this.status.hidden = !statusKey;
        this.status.textContent = statusKey ? t(statusKey) : '';
        this.allow.hidden = !showAllow;
        if (this.notice) {
            this.notice.hidden = !statusKey && !showAllow;
            this.notice.classList.toggle('has-action', Boolean(showAllow));
        }
        const query = this.input.value;
        this.list.replaceChildren(
            ...this.rows.map((row, index) => {
                const option = document.createElement('li');
                option.id = `search-assist-option-${index}`;
                option.setAttribute('role', 'option');
                option.dataset.resultIndex = String(index);

                const iconWrap = document.createElement('span');
                iconWrap.className = 'search-assist-row-icon';
                iconWrap.setAttribute('aria-hidden', 'true');
                iconWrap.append(
                    createSvgIcon(row.kind === 'history' ? HISTORY_ROW_ICON : SUGGESTION_ROW_ICON, {
                        size: row.kind === 'history' ? 15 : 14,
                        strokeWidth: 1.8
                    })
                );

                const body = document.createElement('span');
                body.className = 'search-assist-row-body';

                const title = document.createElement('span');
                title.className = 'search-assist-row-title';
                if (row.kind === 'suggestion') {
                    appendSuggestionTitle(title, row.title, query);
                } else {
                    title.textContent = row.title;
                }
                body.append(title);

                if (row.detail) {
                    const detail = document.createElement('span');
                    detail.className = 'search-assist-row-detail';
                    detail.textContent = row.detail;
                    body.append(detail);
                }

                const hint = document.createElement('span');
                hint.className = 'search-assist-row-hint';
                hint.setAttribute('aria-hidden', 'true');
                hint.append(
                    createSvgIcon(row.kind === 'history' ? OPEN_HINT_ICON : RETURN_HINT_ICON, {
                        size: 13,
                        strokeWidth: 1.8
                    })
                );

                option.append(iconWrap, body, hint);
                return option;
            })
        );
        this.list.hidden = this.rows.length === 0;
        this.input.setAttribute('aria-expanded', String(!this.list.hidden));
        this.highlight(this.activeIndex, { scroll: false });
        this.syncSheet(true);
    }

    highlight(index, { scroll = true } = {}) {
        this.activeIndex = index;
        for (const [i, option] of Array.from(this.list.children).entries()) {
            option.setAttribute('aria-selected', String(i === index));
        }
        const option = this.list.children[index];
        if (option) {
            this.input.setAttribute('aria-activedescendant', option.id);
            if (scroll) option.scrollIntoView?.({ block: 'nearest' });
        } else {
            this.input.removeAttribute('aria-activedescendant');
        }
    }

    select(index) {
        if (!this.isVisible() || this.panel.dataset.loading === 'true') return;
        const row = this.rows[index];
        if (!row) return;
        this.dismiss();
        if (row.kind !== 'history') {
            this.suggestionDraft = null;
            this.input.value = row.title;
        }
        this.onSelect(row);
    }

    handleKey(event) {
        if (!this.panel) return false;
        if (!this.isVisible()) return true;
        const { key } = event;
        if (this.composing || event.isComposing || event.keyCode === 229) return true;
        if (
            (key === 'ArrowDown' || key === 'ArrowUp') &&
            (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
        )
            return false;

        if (
            key === 'Escape' &&
            (this.history ||
                !this.panel.hidden ||
                this.suggestionProvider ||
                this.awaitingOnlineConsent)
        ) {
            const visible = this.history || !this.panel.hidden;
            if (!this.history) this.suggestionsDismissed = true;
            this.dismiss();
            if (!visible) return false;
        } else if (
            (key === 'ArrowDown' || key === 'ArrowUp') &&
            this.rows.length &&
            this.panel.dataset.loading !== 'true'
        ) {
            const direction = key === 'ArrowDown' ? 1 : -1;
            const next = this.activeIndex + direction;
            this.highlight(next < -1 ? this.rows.length - 1 : next >= this.rows.length ? -1 : next);
        } else if (key === 'ArrowDown' && this.reopenSuggestions({ explicit: true })) {
            // An explicit request can reopen suggestions even after Escape.
        } else if (key === 'Enter' && this.activeIndex >= 0) {
            this.select(this.activeIndex);
        } else if (key === 'Enter' && this.history) {
            // An unselected history query never becomes a web search or a permission prompt.
        } else if (key === 'Enter' && this.search.historyAvailable && this.openHistoryCommand()) {
            // History commands are never passed to the web search handler.
        } else {
            if (key === 'Enter') {
                this.suggestionDraft = null;
                this.earlySuggestionDraft = null;
                this.closePanel();
            }
            return false;
        }

        event.preventDefault();
        event.stopPropagation();
        return true;
    }

    openHistoryCommand() {
        const match = parseHistoryCommand(this.input.value);
        if (!match) return false;
        this.enterHistory(match[1] ?? '', '');
        return true;
    }

    destroy() {
        this._panelResizeObserver?.disconnect();
        this._panelResizeObserver = null;
        clearTimeout(this._pointerResetTimer);
        this.dismiss();
    }
}
