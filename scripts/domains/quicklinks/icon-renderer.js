/**
 * Shared Icon Renderer for Quicklinks (Dock & Launchpad)
 *
 * Extracts common icon/item rendering logic from dock.js and launchpad.js
 * to eliminate code duplication while maintaining component-specific styling.
 */

import {
    buildIconCacheKey,
    getFaviconUrlCandidates,
    setImageSrcWithFallback
} from '../../shared/favicon.js';
import { getInitial } from '../../shared/text.js';
import {
    createTextIconContent,
    getAutomaticIconText,
    normalizeIconAppearance
} from './icon-appearance.js';

const DEFAULT_ICON_SIZE = 64;
const imageIconStates = new WeakMap();

export function getTitleFromUrl(url) {
    try {
        const urlObj = new URL(url);
        const hostname = urlObj.hostname.replace(/^www\./i, '');
        return hostname.charAt(0).toUpperCase() + hostname.slice(1);
    } catch {
        return url || '';
    }
}

export function getIconInitial(text) {
    return getInitial(text);
}

function createImageIconContent(item, classPrefix, iconContainer) {
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;

    const customIconUrl = item.icon || '';
    const itemUrl = item.url || '';
    const urls = [
        customIconUrl,
        ...getFaviconUrlCandidates(itemUrl, { size: DEFAULT_ICON_SIZE })
    ].filter(Boolean);

    const state = { item };
    imageIconStates.set(iconContainer, state);
    let fallbackNode = null;
    const showFallback = () => {
        if (fallbackNode || imageIconStates.get(iconContainer) !== state) return;
        img.style.display = 'none';
        fallbackNode = createTextIconContent(state.item, classPrefix);
        iconContainer.appendChild(fallbackNode);
    };
    setImageSrcWithFallback(img, urls, showFallback, {
        cacheKey: buildIconCacheKey(itemUrl, customIconUrl),
        customIconUrl: customIconUrl || undefined,
        pageUrl: customIconUrl ? undefined : itemUrl,
        onPending: customIconUrl ? undefined : showFallback,
        onResolved: () => {
            fallbackNode?.remove();
            fallbackNode = null;
            img.style.display = '';
        }
    });

    return img;
}

/**
 * Create an icon container with image and fallback support
 *
 * @param {object} item - The quicklink item
 * @param {string} item.url - Item URL
 * @param {string} [item.title] - Item title
 * @param {string} [item.icon] - Custom icon URL
 * @param {string} classPrefix - CSS class prefix ('quicklink' | 'launchpad')
 * @returns {HTMLElement} The icon container element
 */
export function createIconElement(item, classPrefix) {
    const iconDiv = document.createElement('div');
    iconDiv.className = `${classPrefix}-icon`;

    const textAppearance = !item.icon ? normalizeIconAppearance(item.iconAppearance) : null;
    if (textAppearance) {
        iconDiv.appendChild(createTextIconContent(item, classPrefix, textAppearance));
        return iconDiv;
    }

    iconDiv.appendChild(createImageIconContent(item, classPrefix, iconDiv));

    return iconDiv;
}

/**
 * Create a title element
 *
 * @param {object} item - The quicklink item
 * @param {string} item.url - Item URL
 * @param {string} [item.title] - Item title
 * @param {string} classPrefix - CSS class prefix ('quicklink' | 'launchpad')
 * @returns {HTMLElement} The title element
 */
function createTitleElement(item, classPrefix) {
    const title = document.createElement('span');
    title.className = `${classPrefix}-title`;
    title.textContent = item.title || getTitleFromUrl(item.url);
    return title;
}

/**
 * Create a complete quicklink item element
 *
 * @param {object} item - The quicklink item
 * @param {string} item._id - Item ID
 * @param {string} item.url - Item URL
 * @param {string} [item.title] - Item title
 * @param {string} [item.icon] - Custom icon URL
 * @param {object} options - Rendering options
 * @param {string} options.classPrefix - CSS class prefix ('quicklink' | 'launchpad')
 * @param {string} [options.tagName='div'] - Element tag name ('li' | 'div')
 * @param {boolean} [options.tabIndex=false] - Whether to add tabIndex
 * @returns {HTMLElement} The complete item element
 */
export function createItemElement(item, options) {
    const { classPrefix, tagName = 'div', tabIndex = false } = options;

    const el = document.createElement(tagName);
    el.className = `${classPrefix}-item`;
    el.dataset.id = item._id;

    if (tabIndex) {
        el.tabIndex = 0;
    }

    el.appendChild(createIconElement(item, classPrefix));
    el.appendChild(createTitleElement(item, classPrefix));

    return el;
}

/**
 * Update the icon of an existing item element
 *
 * @param {HTMLElement} el - The item element
 * @param {object} item - The quicklink item
 * @param {string} classPrefix - CSS class prefix ('quicklink' | 'launchpad')
 */
export function updateItemIcon(el, item, classPrefix) {
    const iconDiv = el.querySelector(`.${classPrefix}-icon`);
    if (!iconDiv) return;

    imageIconStates.delete(iconDiv);
    iconDiv.innerHTML = '';

    const textAppearance = !item.icon ? normalizeIconAppearance(item.iconAppearance) : null;
    if (textAppearance) {
        iconDiv.appendChild(createTextIconContent(item, classPrefix, textAppearance));
        return;
    }

    iconDiv.appendChild(createImageIconContent(item, classPrefix, iconDiv));
}

/**
 * Update the title of an existing item element
 *
 * @param {HTMLElement} el - The item element
 * @param {object} item - The quicklink item
 * @param {string} classPrefix - CSS class prefix ('quicklink' | 'launchpad')
 */
export function updateItemTitle(el, item, classPrefix) {
    const iconDiv = el.querySelector(`.${classPrefix}-icon`);
    const imageState = imageIconStates.get(iconDiv);
    if (imageState) {
        imageState.item = item;
        const fallback = iconDiv.querySelector('.icon-auto-fallback');
        if (fallback) fallback.textContent = getAutomaticIconText(item);
    }
    const titleEl = el.querySelector(`.${classPrefix}-title`);
    if (!titleEl) return;
    const nextTitle = item.title || getTitleFromUrl(item.url || '');
    const textEl = titleEl.querySelector(`.${classPrefix}-title-text`);
    if (textEl) {
        textEl.textContent = nextTitle;
        delete titleEl.dataset.bubbleKey;
        return;
    }
    titleEl.textContent = nextTitle;
}
