import { store } from './store.js';
import { t } from '../../platform/i18n.js';
import { createTrackpadPager } from './trackpad-pager.js';
import {
    createItemElement as createLaunchpadItem,
    createIconElement,
    getIconInitial
} from './icon-renderer.js';

const FOLDER_ROWS_PER_PAGE = 3;
const FOLDER_COL_MIN = 3;
const FOLDER_COL_MAX = 5;

/**
 * Compute folder grid columns proportionally from the main launchpad grid.
 *
 * The folder column count is derived as ~60 % of the main grid columns,
 * clamped to [FOLDER_COL_MIN, FOLDER_COL_MAX].  This keeps the folder
 * grid visually proportional to the parent grid across all density
 * settings while avoiding jarring layout jumps when items are added or
 * removed — only extremely small folders (≤ 2 items) get a reduced
 * column count for visual balance.
 *
 * Mapping (main → folder): 4→3, 5→3, 6→4, 7→4, 8→5, 9→5, 10→5
 */
function computeFolderCols(childCount, launchpadCols) {
    const derived = Math.round((launchpadCols || 6) * 0.6);
    const maxCols = Math.max(FOLDER_COL_MIN, Math.min(derived, FOLDER_COL_MAX));
    if (childCount <= 2) return FOLDER_COL_MIN;
    return maxCols;
}

/**
 * Create a 2×2 thumbnail grid icon for a folder
 */
function createFolderGridIcon(folder, classPrefix) {
    const iconDiv = document.createElement('div');
    iconDiv.className = `${classPrefix}-icon ${classPrefix}-folder-icon`;

    const grid = document.createElement('div');
    grid.className = `${classPrefix}-folder-grid`;

    const children = Array.isArray(folder.children) ? folder.children : [];
    const maxCells = 4;

    for (let i = 0; i < maxCells; i++) {
        const cell = document.createElement('div');
        cell.className = `${classPrefix}-folder-grid-cell`;

        const childId = children[i];
        if (childId) {
            const childItem = store.getItem(childId);
            if (childItem && childItem.type !== 'folder') {
                const miniIcon = createIconElement(childItem, classPrefix);
                miniIcon.className = `${classPrefix}-folder-mini-icon`;
                cell.appendChild(miniIcon);
            } else if (childItem) {
                const fallback = document.createElement('span');
                fallback.className = `${classPrefix}-folder-cell-fallback`;
                fallback.textContent = getIconInitial(childItem.title || '?');
                cell.appendChild(fallback);
            }
        }
        grid.appendChild(cell);
    }

    iconDiv.appendChild(grid);
    return iconDiv;
}

/**
 * Create a folder element for the Launchpad grid
 */
function createFolderElement(folder) {
    const el = document.createElement('div');
    el.className = 'launchpad-item launchpad-folder';
    el.dataset.id = folder._id;
    el.dataset.type = 'folder';
    el.tabIndex = 0;

    el.appendChild(createFolderGridIcon(folder, 'launchpad'));

    const title = document.createElement('span');
    title.className = 'launchpad-title';
    title.textContent = folder.title || t('folderDefaultName');
    el.appendChild(title);

    return el;
}

/**
 * Update a folder element's grid icon
 */
function updateFolderElement(el, folder) {
    if (!el) return;

    const oldIcon = el.querySelector('.launchpad-folder-icon');
    if (oldIcon) {
        const newIcon = createFolderGridIcon(folder, 'launchpad');
        oldIcon.replaceWith(newIcon);
    }

    const titleEl = el.querySelector('.launchpad-title');
    if (titleEl) {
        titleEl.textContent = folder.title || t('folderDefaultName');
    }
}

/** Folder DOM, pagination, and grid-element methods mixed into Launchpad.prototype. */
export const LAUNCHPAD_FOLDER_DOM_METHODS = {
    _createFolderElement(item) {
        return createFolderElement(item);
    },

    /**
     * Get the current launchpad grid columns setting
     */
    _getFolderGridCols() {
        return this._gridColumns || store?.settings?.launchpadGridColumns || 6;
    },

    _buildFolderPaginationMeta(childrenLength) {
        const launchpadCols = this._getFolderGridCols();
        const cols = computeFolderCols(childrenLength, launchpadCols);
        const pageSize = Math.max(1, cols * FOLDER_ROWS_PER_PAGE);
        const totalPages = Math.max(1, Math.ceil(childrenLength / pageSize));
        return { cols, pageSize, totalPages };
    },

    _renderFolderIndicator(overlay, totalPages, currentPage = 0) {
        if (!overlay) return;

        const panel = overlay.querySelector('.launchpad-folder-panel');
        if (!panel) return;

        const oldIndicator = overlay.querySelector('.launchpad-folder-indicator');
        if (oldIndicator) oldIndicator.remove();

        if (totalPages <= 1) return;

        const indicator = document.createElement('div');
        indicator.className = 'launchpad-folder-indicator';

        const activePage = Math.max(0, Math.min(currentPage, totalPages - 1));
        for (let i = 0; i < totalPages; i++) {
            const dot = document.createElement('div');
            dot.className = 'launchpad-folder-dot' + (i === activePage ? ' active' : '');
            dot.dataset.page = String(i);
            dot.addEventListener('click', (e) => {
                e.stopPropagation();
                this._goToFolderPage(overlay, Number(dot.dataset.page));
            });
            indicator.appendChild(dot);
        }

        panel.appendChild(indicator);
    },

    _updateFolderPageDataAttributes(overlay) {
        if (!overlay) return;
        const pages = overlay.querySelectorAll('.launchpad-folder-content');
        pages.forEach((page, index) => {
            page.dataset.page = String(index);
        });
    },

    _getFolderPageSizeFromOverlay(overlay) {
        const n = Number.parseInt(String(overlay?.dataset?.pageSize || ''), 10);
        return Number.isFinite(n) && n > 0 ? n : store.CONFIG.MAX_FOLDER_CHILDREN;
    },

    /**
     * Build folder overlay DOM with pagination, wheel support, and launchpad-consistent settings
     */
    _createFolderOverlayDom(folder) {
        const overlay = document.createElement('div');
        overlay.className = 'launchpad-folder-overlay';
        overlay.dataset.folderId = folder._id;

        const panel = document.createElement('div');
        panel.className = 'launchpad-folder-panel';

        const titleInput = document.createElement('input');
        titleInput.type = 'text';
        titleInput.className = 'launchpad-folder-title-input';
        titleInput.value = folder.title || '';
        titleInput.placeholder = t('folderDefaultName');
        titleInput.maxLength = store.CONFIG.MAX_FOLDER_TITLE_LENGTH;
        titleInput.id = 'launchpad-folder-title-input';

        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', t('folders'));
        titleInput.setAttribute('aria-label', t('folderTitleField'));

        titleInput.addEventListener('blur', () => {
            const newTitle = titleInput.value.trim();
            if (newTitle !== folder.title) {
                store.renameFolder(folder._id, newTitle).catch((err) => {
                    console.warn('[Launchpad] Folder rename failed:', err);
                });
            }
        });
        titleInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                titleInput.blur();
            }
        });

        // Resolve children and grid params from launchpad settings
        const children = Array.isArray(folder.children) ? folder.children : [];
        const { cols, pageSize, totalPages } = this._buildFolderPaginationMeta(children.length);
        overlay.dataset.folderCols = String(cols);
        overlay.dataset.pageSize = String(pageSize);
        overlay.style.setProperty('--folder-cols', String(cols));

        const pagesWrapper = document.createElement('div');
        pagesWrapper.className = 'launchpad-folder-pages-wrapper';

        const pagesContainer = document.createElement('div');
        pagesContainer.className = 'launchpad-folder-pages';

        for (let p = 0; p < totalPages; p++) {
            const pageChildren = children.slice(p * pageSize, (p + 1) * pageSize);
            const content = this._buildFolderPageContent(folder._id, pageChildren, p, cols);
            pagesContainer.appendChild(content);
        }

        pagesWrapper.appendChild(pagesContainer);

        panel.appendChild(titleInput);
        panel.appendChild(pagesWrapper);
        overlay.appendChild(panel);
        this._renderFolderIndicator(overlay, totalPages, 0);

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) {
                this._closeFolderOverlay();
            }
        });

        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowLeft') {
                e.preventDefault();
                this._goToFolderPage(overlay, (this._state.folderCurrentPage || 0) - 1);
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                this._goToFolderPage(overlay, (this._state.folderCurrentPage || 0) + 1);
            }
        });

        // Wheel/trackpad pagination (same logic as launchpad _handleWheel)
        overlay.addEventListener(
            'wheel',
            (e) => {
                this._handleFolderWheel(e, overlay);
            },
            { passive: false }
        );

        return overlay;
    },

    /**
     * Build a single folder page content grid
     */
    _buildFolderPageContent(folderId, pageChildren, pageIndex, cols) {
        const content = document.createElement('div');
        content.className = 'launchpad-folder-content';
        content.dataset.page = String(pageIndex);
        content.style.setProperty('--folder-cols', String(cols));

        for (const childId of pageChildren) {
            const child = store.getItem(childId);
            if (!child || child.type === 'folder') continue;
            const itemEl = createLaunchpadItem(child, {
                classPrefix: 'launchpad',
                tagName: 'div',
                tabIndex: true
            });
            content.appendChild(itemEl);
        }

        content.addEventListener('click', (e) => {
            const itemEl = e.target.closest('.launchpad-item');
            if (!itemEl) return;
            e.preventDefault();
            e.stopPropagation();

            const id = itemEl.dataset.id;
            const item = store.getItem(id);
            if (item) {
                this._closeFolderOverlay();
                this._handleItemClick(item);
            }
        });

        content.addEventListener('contextmenu', (e) => {
            const itemEl = e.target.closest('.launchpad-item');
            if (!itemEl) return;
            e.preventDefault();
            e.stopPropagation();

            const id = itemEl.dataset.id;
            const item = store.getItem(id);
            if (!item) return;

            const { contextMenu } = this._getFolderContextMenuDeps();
            const callbacks = this._buildFolderChildContextCallbacks(folderId, id, item);
            contextMenu.show(e, item, callbacks, 'launchpad');
        });

        return content;
    },

    _ensureFolderTrackpadPager(overlay) {
        if (this._folderTrackpadPager && this._folderTrackpadPagerOverlay === overlay) {
            return this._folderTrackpadPager;
        }
        this._folderTrackpadPager?.destroy?.();
        this._folderTrackpadPagerOverlay = overlay;
        this._folderTrackpadPager = createTrackpadPager({
            getPageCount: () => overlay.querySelectorAll('.launchpad-folder-content').length,
            getCurrentPage: () => this._state.folderCurrentPage || 0,
            getPageWidth: () =>
                overlay.querySelector('.launchpad-folder-pages-wrapper')?.clientWidth || 420,
            isEnabled: () =>
                !this._state.isDestroyed &&
                Boolean(overlay?.isConnected) &&
                this._state.openFolderId === overlay.dataset.folderId &&
                !(this._isFolderDragActive && this._isFolderDragActive(overlay.dataset.folderId)),
            stopPropagation: true,
            onTrackStart: () => {
                const pagesContainer = overlay.querySelector('.launchpad-folder-pages');
                pagesContainer?.classList.add('swiping');
            },
            onRenderOffset: (offsetPx, pageWidth, { activeIndex }) => {
                const pagesContainer = overlay.querySelector('.launchpad-folder-pages');
                if (!(pagesContainer instanceof HTMLElement)) return;
                pagesContainer.classList.add('swiping');
                const safeWidth = Math.max(1, pageWidth);
                pagesContainer.style.transform = `translate3d(${-(offsetPx / safeWidth) * 100}%, 0, 0)`;
                const dots = overlay.querySelectorAll('.launchpad-folder-dot');
                for (const dot of dots) {
                    if (dot instanceof HTMLElement) {
                        dot.classList.toggle('active', Number(dot.dataset.page) === activeIndex);
                    }
                }
            },
            onCommitPage: (targetPage) => {
                this._state.folderCurrentPage = targetPage;
                const dots = overlay.querySelectorAll('.launchpad-folder-dot');
                for (const dot of dots) {
                    if (dot instanceof HTMLElement) {
                        dot.classList.toggle('active', Number(dot.dataset.page) === targetPage);
                    }
                }
            },
            onSettleComplete: (page) => {
                const pagesContainer = overlay.querySelector('.launchpad-folder-pages');
                if (!(pagesContainer instanceof HTMLElement)) return;
                this._state.folderCurrentPage = page;
                pagesContainer.style.transform = `translate3d(${-page * 100}%, 0, 0)`;
                void pagesContainer.offsetWidth;
                pagesContainer.classList.remove('swiping');
                const dots = overlay.querySelectorAll('.launchpad-folder-dot');
                for (const dot of dots) {
                    if (dot instanceof HTMLElement) {
                        dot.classList.toggle('active', Number(dot.dataset.page) === page);
                    }
                }
            }
        });
        return this._folderTrackpadPager;
    },

    /**
     * Handle wheel/trackpad events for folder page navigation
     */
    _handleFolderWheel(e, overlay) {
        if (this._state.isDestroyed || !overlay) return;
        this._ensureFolderTrackpadPager(overlay).handleWheel(e);
    },

    /**
     * Navigate to a specific folder page
     */
    _goToFolderPage(overlay, pageIndex) {
        if (!overlay) return;

        const pages = overlay.querySelectorAll('.launchpad-folder-content');
        const totalPages = pages.length;
        if (totalPages <= 1) return;

        const clamped = Math.max(0, Math.min(pageIndex, totalPages - 1));
        this._folderTrackpadPager?.syncToPage?.(clamped);
        if (clamped === this._state.folderCurrentPage) return;

        this._state.folderCurrentPage = clamped;

        const pagesContainer = overlay.querySelector('.launchpad-folder-pages');
        if (pagesContainer instanceof HTMLElement) {
            pagesContainer.classList.remove('swiping');
            pagesContainer.style.transform = `translate3d(-${clamped * 100}%, 0, 0)`;
        }

        const dots = overlay.querySelectorAll('.launchpad-folder-dot');
        for (const dot of dots) {
            if (dot instanceof HTMLElement) {
                dot.classList.toggle('active', Number(dot.dataset.page) === clamped);
            }
        }
    },

    _updateFolderElementInGrid(folderId) {
        if (!this._dom.pagesContainer) return;
        const el = this._dom.pagesContainer.querySelector(
            `.launchpad-folder[data-id="${folderId}"]`
        );
        const folder = store.getItem(folderId);
        if (el && folder) {
            updateFolderElement(el, folder);
        }
    }
};
