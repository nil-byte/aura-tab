import { modalLayer, ModalLayerManager } from '../platform/modal-layer.js';
import { blurActiveElementWithin, restoreFocus } from './focus-restoration.js';

const MODAL_ID = 'mac-popup-menu';
const MENU_OFFSET_PX = 6;
const VIEWPORT_MARGIN_PX = 12;

const POPUP_CHEVRONS_SVG = `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 6.25L8 3.25L11 6.25"/><path d="M5 9.75L8 12.75L11 9.75"/></svg>`;
const CHECK_ICON_SVG = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5L6.5 11.5L12.5 4.5"/></svg>`;

/** @type {WeakMap<HTMLSelectElement, { wrapper: HTMLElement, trigger: HTMLButtonElement, label: HTMLElement }>} */
const enhancedSelects = new WeakMap();

/** @type {HTMLDivElement | null} */
let menuEl = null;

/** @type {{ select: HTMLSelectElement, trigger: HTMLButtonElement, previousFocus: Element | null, cleanup: () => void } | null} */
let activeSession = null;

let closeRafId = 0;

function ensureMenuElement() {
    if (menuEl && menuEl.isConnected) {
        return menuEl;
    }
    const el = document.createElement('div');
    el.id = 'macPopupMenu';
    el.className = 'mac-popup-menu';
    el.setAttribute('role', 'listbox');
    el.setAttribute('aria-hidden', 'true');
    el.dataset.modal = 'true';
    document.body.appendChild(el);
    menuEl = el;
    return el;
}

/**
 * @param {HTMLSelectElement} select
 * @returns {string}
 */
function getSelectedOptionText(select) {
    const selected =
        select.selectedOptions?.[0] ||
        Array.from(select.options).find((opt) => opt.value === select.value) ||
        select.options[0];
    return selected?.textContent?.trim() || '';
}

/**
 * Synchronize custom Pop-Up button state with the underlying `<select>`.
 * @param {HTMLSelectElement | null | undefined} select
 */
export function syncPopupSelect(select) {
    if (!(select instanceof HTMLSelectElement)) return;
    const refs = enhancedSelects.get(select);
    if (!refs) return;

    const { wrapper, trigger, label } = refs;
    const text = getSelectedOptionText(select);
    if (label.textContent !== text) {
        label.textContent = text;
    }
    if (trigger.disabled !== select.disabled) {
        trigger.disabled = select.disabled;
    }
    wrapper.classList.toggle('is-disabled', select.disabled);
    if (text && trigger.getAttribute('aria-label') !== text) {
        trigger.setAttribute('aria-label', text);
    }
}

/**
 * Close the currently open custom Pop-Up menu if any.
 * @param {{ restoreFocus?: boolean }} [options]
 */
export function closeActivePopupMenu({ restoreFocus: shouldRestoreFocus = true } = {}) {
    if (!activeSession) return;
    const session = activeSession;
    activeSession = null;

    session.cleanup();
    session.trigger.setAttribute('aria-expanded', 'false');
    session.trigger.classList.remove('is-open');

    if (menuEl) {
        if (shouldRestoreFocus) {
            const fallback =
                session.previousFocus instanceof HTMLElement ? session.previousFocus : null;
            restoreFocus(session.trigger, {
                excludeRoot: menuEl,
                fallbackElement: fallback
            });
        }
        blurActiveElementWithin(menuEl);
        menuEl.classList.remove('is-visible');
        menuEl.setAttribute('aria-hidden', 'true');
    }

    modalLayer.unregister(MODAL_ID);
}

/**
 * @param {HTMLElement} container
 * @returns {HTMLButtonElement[]}
 */
function getEnabledOptionButtons(container) {
    return Array.from(container.querySelectorAll('.mac-popup-option:not(:disabled)')).filter(
        (el) => el instanceof HTMLButtonElement
    );
}

/**
 * @param {HTMLDivElement} menu
 * @param {HTMLButtonElement | null} targetBtn
 */
function setHighlightedOption(menu, targetBtn) {
    menu.querySelectorAll('.mac-popup-option.is-highlighted').forEach((btn) => {
        if (btn !== targetBtn) btn.classList.remove('is-highlighted');
    });
    if (targetBtn instanceof HTMLButtonElement && !targetBtn.disabled) {
        targetBtn.classList.add('is-highlighted');
    }
}

/**
 * @param {HTMLDivElement} menu
 * @param {HTMLButtonElement} trigger
 */
function positionPopupMenu(menu, trigger) {
    const triggerRect = trigger.getBoundingClientRect();
    const minWidth = Math.max(Math.round(triggerRect.width), 148);
    const maxWidth = Math.min(280, window.innerWidth - VIEWPORT_MARGIN_PX * 2);
    menu.style.minWidth = `${Math.min(minWidth, maxWidth)}px`;
    menu.style.maxWidth = `${maxWidth}px`;

    // Measure intrinsic menu dimensions before committing final coordinates.
    menu.style.left = '0px';
    menu.style.top = '0px';
    menu.style.visibility = 'hidden';
    menu.classList.add('is-measuring');
    const menuRect = menu.getBoundingClientRect();
    menu.classList.remove('is-measuring');
    menu.style.visibility = '';

    const viewportW = window.innerWidth || document.documentElement.clientWidth || 1024;
    const viewportH = window.innerHeight || document.documentElement.clientHeight || 768;

    const spaceBelow = viewportH - triggerRect.bottom - MENU_OFFSET_PX - VIEWPORT_MARGIN_PX;
    const spaceAbove = triggerRect.top - MENU_OFFSET_PX - VIEWPORT_MARGIN_PX;
    const openUpward = menuRect.height > spaceBelow && spaceAbove > spaceBelow;

    let top = openUpward
        ? triggerRect.top - menuRect.height - MENU_OFFSET_PX
        : triggerRect.bottom + MENU_OFFSET_PX;
    top = Math.max(
        VIEWPORT_MARGIN_PX,
        Math.min(top, viewportH - menuRect.height - VIEWPORT_MARGIN_PX)
    );

    let left = triggerRect.right - menuRect.width;
    if (left < VIEWPORT_MARGIN_PX) {
        left = triggerRect.left;
    }
    left = Math.max(
        VIEWPORT_MARGIN_PX,
        Math.min(left, viewportW - menuRect.width - VIEWPORT_MARGIN_PX)
    );

    const originX = Math.max(
        12,
        Math.min(triggerRect.left + triggerRect.width / 2 - left, menuRect.width - 12)
    );
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    menu.style.transformOrigin = `${Math.round(originX)}px ${openUpward ? '100%' : '0%'}`;
}

/**
 * @param {HTMLSelectElement} select
 * @param {HTMLButtonElement} trigger
 */
function openPopupMenu(select, trigger) {
    if (select.disabled) return;

    if (activeSession?.trigger === trigger) {
        closeActivePopupMenu({ restoreFocus: true });
        return;
    }

    closeActivePopupMenu({ restoreFocus: false });

    const menu = ensureMenuElement();
    const prevFocus = document.activeElement;
    const fragment = document.createDocumentFragment();
    /** @type {HTMLButtonElement | null} */
    let selectedOptionBtn = null;

    Array.from(select.options).forEach((option) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mac-popup-option';
        btn.setAttribute('role', 'option');
        btn.dataset.value = option.value;
        btn.disabled = option.disabled;

        const isSelected = option.value === select.value;
        btn.setAttribute('aria-selected', String(isSelected));
        btn.classList.toggle('is-selected', isSelected);

        const checkSpan = document.createElement('span');
        checkSpan.className = 'mac-popup-option-check';
        checkSpan.setAttribute('aria-hidden', 'true');
        checkSpan.innerHTML = CHECK_ICON_SVG;

        const labelSpan = document.createElement('span');
        labelSpan.className = 'mac-popup-option-label';
        labelSpan.textContent = option.textContent || '';

        btn.appendChild(checkSpan);
        btn.appendChild(labelSpan);

        if (isSelected && !option.disabled) {
            selectedOptionBtn = btn;
        }
        fragment.appendChild(btn);
    });

    menu.replaceChildren(fragment);
    positionPopupMenu(menu, trigger);

    const onMenuClick = (/** @type {MouseEvent} */ event) => {
        const target = event.target instanceof Element ? event.target : null;
        const optionBtn = target?.closest('.mac-popup-option');
        if (!(optionBtn instanceof HTMLButtonElement) || optionBtn.disabled) return;

        const nextValue = optionBtn.dataset.value ?? '';
        const prevValue = select.value;
        closeActivePopupMenu({ restoreFocus: true });

        if (nextValue !== prevValue) {
            select.value = nextValue;
            syncPopupSelect(select);
            select.dispatchEvent(new Event('change', { bubbles: true }));
        }
    };

    const onMenuMouseMove = (/** @type {MouseEvent} */ event) => {
        const target = event.target instanceof Element ? event.target : null;
        const optionBtn = target?.closest('.mac-popup-option');
        if (
            optionBtn instanceof HTMLButtonElement &&
            !optionBtn.disabled &&
            !optionBtn.classList.contains('is-highlighted')
        ) {
            setHighlightedOption(menu, optionBtn);
        }
    };

    const onMenuMouseLeave = () => {
        setHighlightedOption(menu, null);
    };

    const onDocumentKeydown = (/** @type {KeyboardEvent} */ event) => {
        if (!activeSession || activeSession.trigger !== trigger) return;

        if (event.key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            closeActivePopupMenu({ restoreFocus: true });
            return;
        }

        const options = getEnabledOptionButtons(menu);
        if (options.length === 0) return;

        const highlighted = menu.querySelector('.mac-popup-option.is-highlighted');
        const focused =
            document.activeElement instanceof HTMLButtonElement &&
            menu.contains(document.activeElement)
                ? document.activeElement
                : highlighted instanceof HTMLButtonElement
                  ? highlighted
                  : null;
        const currentIdx = focused ? options.indexOf(focused) : -1;

        switch (event.key) {
            case 'ArrowDown': {
                event.preventDefault();
                event.stopPropagation();
                const next = options[(currentIdx + 1) % options.length] || null;
                setHighlightedOption(menu, next);
                next?.focus({ preventScroll: true });
                break;
            }
            case 'ArrowUp': {
                event.preventDefault();
                event.stopPropagation();
                const prev = options[(currentIdx - 1 + options.length) % options.length] || null;
                setHighlightedOption(menu, prev);
                prev?.focus({ preventScroll: true });
                break;
            }
            case 'Home': {
                event.preventDefault();
                event.stopPropagation();
                const first = options[0] || null;
                setHighlightedOption(menu, first);
                first?.focus({ preventScroll: true });
                break;
            }
            case 'End': {
                event.preventDefault();
                event.stopPropagation();
                const last = options[options.length - 1] || null;
                setHighlightedOption(menu, last);
                last?.focus({ preventScroll: true });
                break;
            }
            case 'Enter':
            case ' ': {
                if (focused) {
                    event.preventDefault();
                    event.stopPropagation();
                    focused.click();
                }
                break;
            }
        }
    };

    const onViewportDismiss = (/** @type {Event} */ event) => {
        if (
            event.type === 'scroll' &&
            event.target instanceof Node &&
            menu.contains(event.target)
        ) {
            return;
        }
        closeActivePopupMenu({ restoreFocus: false });
    };

    menu.addEventListener('click', onMenuClick);
    menu.addEventListener('mousemove', onMenuMouseMove);
    menu.addEventListener('mouseleave', onMenuMouseLeave);
    document.addEventListener('keydown', onDocumentKeydown, true);
    window.addEventListener('resize', onViewportDismiss, { passive: true });
    window.addEventListener('scroll', onViewportDismiss, { capture: true, passive: true });
    window.addEventListener('mac-settings:close', onViewportDismiss);
    window.addEventListener('photos:close', onViewportDismiss);
    window.addEventListener('languageChanged', onViewportDismiss);

    activeSession = {
        select,
        trigger,
        previousFocus: prevFocus,
        cleanup: () => {
            if (closeRafId) {
                cancelAnimationFrame(closeRafId);
                closeRafId = 0;
            }
            menu.removeEventListener('click', onMenuClick);
            menu.removeEventListener('mousemove', onMenuMouseMove);
            menu.removeEventListener('mouseleave', onMenuMouseLeave);
            document.removeEventListener('keydown', onDocumentKeydown, true);
            window.removeEventListener('resize', onViewportDismiss);
            window.removeEventListener('scroll', onViewportDismiss, { capture: true });
            window.removeEventListener('mac-settings:close', onViewportDismiss);
            window.removeEventListener('photos:close', onViewportDismiss);
            window.removeEventListener('languageChanged', onViewportDismiss);
        }
    };

    trigger.setAttribute('aria-expanded', 'true');
    trigger.classList.add('is-open');
    menu.setAttribute('aria-hidden', 'false');
    menu.classList.add('is-visible');

    modalLayer.register(
        MODAL_ID,
        ModalLayerManager.LEVEL.CONTEXT_MENU,
        menu,
        () => closeActivePopupMenu({ restoreFocus: true }),
        {
            dismissOnOutsideClick: true,
            hitTestElement: menu,
            zIndexElement: menu
        }
    );

    const initialFocusTarget = selectedOptionBtn || getEnabledOptionButtons(menu)[0] || null;
    setHighlightedOption(menu, initialFocusTarget);
    if (initialFocusTarget) {
        if (typeof requestAnimationFrame === 'function') {
            closeRafId = requestAnimationFrame(() => {
                closeRafId = 0;
                if (activeSession?.trigger === trigger) {
                    initialFocusTarget.focus({ preventScroll: true });
                }
            });
        } else {
            initialFocusTarget.focus({ preventScroll: true });
        }
    }
}

/**
 * Progressively enhance `.mac-select` controls inside `root` into macOS 27 frosted Pop-Up buttons.
 * @param {ParentNode | null | undefined} root
 */
export function enhancePopupSelects(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;

    const wrappers = root.querySelectorAll('.mac-select');
    wrappers.forEach((wrapper) => {
        if (!(wrapper instanceof HTMLElement)) return;
        if (wrapper.classList.contains('mac-select--segmented')) return;

        const select = wrapper.querySelector('select.mac-select-input');
        if (!(select instanceof HTMLSelectElement)) return;

        if (enhancedSelects.has(select)) {
            syncPopupSelect(select);
            return;
        }

        wrapper.classList.add('mac-select--enhanced');
        select.classList.add('mac-select-native');
        select.tabIndex = -1;
        select.setAttribute('aria-hidden', 'true');

        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'mac-popup-trigger';
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');

        const label = document.createElement('span');
        label.className = 'mac-popup-trigger-label';

        const arrows = document.createElement('span');
        arrows.className = 'mac-popup-trigger-arrows';
        arrows.setAttribute('aria-hidden', 'true');
        arrows.innerHTML = POPUP_CHEVRONS_SVG;

        trigger.appendChild(label);
        trigger.appendChild(arrows);

        trigger.addEventListener('click', (event) => {
            event.preventDefault();
            openPopupMenu(select, trigger);
        });

        trigger.addEventListener('keydown', (event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                openPopupMenu(select, trigger);
            }
        });

        select.addEventListener('change', () => {
            syncPopupSelect(select);
        });

        wrapper.appendChild(trigger);
        enhancedSelects.set(select, { wrapper, trigger, label });
        syncPopupSelect(select);
    });
}
