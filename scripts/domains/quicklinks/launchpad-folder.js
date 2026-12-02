import { store } from './store.js';
import { modalLayer } from '../../platform/modal-layer.js';
import { blurActiveElementWithin, restoreFocus } from '../../shared/focus-restoration.js';
import { LAUNCHPAD_FOLDER_DOM_METHODS } from './launchpad-folder-dom.js';
import { LAUNCHPAD_FOLDER_DRAG_METHODS } from './launchpad-folder-drag.js';

const FOLDER_OVERLAY_MODAL_ID = 'launchpad-folder-overlay';

const launchpadFolderLifecycleMethods = {
    _applyFolderPanelOrigin(overlay, folderId) {
        if (!overlay || !folderId) return;
        const folderEl = this._dom.pagesContainer?.querySelector(
            `.launchpad-folder[data-id="${folderId}"]`
        );
        const iconEl = folderEl?.querySelector('.launchpad-folder-icon');
        const panel = overlay.querySelector('.launchpad-folder-panel');
        if (!iconEl || !panel) return;
        const iconRect = iconEl.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        const panelW = panel.offsetWidth || panelRect.width;
        const panelH = panel.offsetHeight || panelRect.height;
        if (!iconRect.width || !iconRect.height || !panelW || !panelH) return;
        const panelLeft = panelRect.left + panelRect.width / 2 - panelW / 2;
        const panelTop = panelRect.top + panelRect.height / 2 - panelH / 2;
        const iconCx = iconRect.left + iconRect.width / 2;
        const iconCy = iconRect.top + iconRect.height / 2;
        const rawX = iconCx - panelLeft;
        const rawY = iconCy - panelTop;
        const clampedX = Math.max(-panelW * 0.35, Math.min(panelW * 1.35, rawX));
        const clampedY = Math.max(-panelH * 0.35, Math.min(panelH * 1.35, rawY));
        panel.style.transformOrigin = `${clampedX.toFixed(1)}px ${clampedY.toFixed(1)}px`;
    },

    /**
     * Open the folder overlay
     */
    _openFolderOverlay(folderId) {
        if (this._state.isDestroyed || !this._state.isOpen) return;

        this._folderGridDirty = false;
        this._folderGridNeedsFullRerender = false;
        const folder = store.getItem(folderId);
        if (!folder || folder.type !== 'folder') return;

        this._state.openFolderId = folderId;
        this._state.folderCurrentPage = 0;
        this._resetFolderDragSession();

        const overlay = this._createFolderOverlayDom(folder);
        document.body.appendChild(overlay);
        this._ensureFolderWheelPager(overlay);

        this._folderOverlayPreviousActive = document.activeElement;
        overlay.setAttribute('aria-hidden', 'false');

        // Set local transform-origin to folder icon center
        this._applyFolderPanelOrigin(overlay, folderId);

        modalLayer.register(
            FOLDER_OVERLAY_MODAL_ID,
            modalLayer.constructor.LEVEL.DIALOG,
            overlay,
            () => this._closeFolderOverlay(),
            {
                hitTestElement: overlay.querySelector('.launchpad-folder-panel'),
                zIndexElement: overlay
            }
        );
        modalLayer.bringToFront(FOLDER_OVERLAY_MODAL_ID);

        requestAnimationFrame(() => {
            overlay.classList.add('active');
            this._dom.overlay?.classList.add('folder-open');
            const titleInput = overlay.querySelector('.launchpad-folder-title-input');
            requestAnimationFrame(() => {
                titleInput?.focus?.({ preventScroll: true });
            });
        });

        this._initFolderOverlaySortable(overlay, folderId);
        this._getFolderSortableManager()
            .preload()
            .then((isReady) => {
                if (!isReady || this._state.isDestroyed || !this._state.isOpen) return;
                const currentOverlay = document.querySelector(
                    `.launchpad-folder-overlay[data-folder-id="${folderId}"]`
                );
                if (currentOverlay !== overlay) return;
                this._initFolderOverlaySortable(overlay, folderId);
            })
            .catch(() => {});
    },

    _buildFolderChildContextCallbacks(folderId, itemId, item) {
        return {
            onAddToDock: async () => {
                await store.pinToDock(itemId);
            },
            onRemoveFromDock: async () => {
                await store.unpinFromDock(itemId);
            },
            onEdit: () => {
                this._closeFolderOverlay();
                this._handleEditItem(item);
            },
            onDelete: async () => {
                await store.deleteItem(itemId);
                this._refreshFolderOverlay(folderId);
            },
            onRemoveFromFolder: async () => {
                await store.removeFromFolder(folderId, itemId);
            }
        };
    },

    _getFolderContextMenuDeps() {
        return { contextMenu: _contextMenuRef };
    },

    /**
     * Refresh the folder overlay content
     */
    _refreshFolderOverlay(folderId) {
        const overlay = document.querySelector(
            `.launchpad-folder-overlay[data-folder-id="${folderId}"]`
        );
        if (!overlay) return;

        const folder = store.getItem(folderId);
        if (!folder || folder.type !== 'folder') {
            this._closeFolderOverlay();
            this._rerenderPages();
            return;
        }

        this._destroyFolderOverlaySortable(overlay);
        this._folderWheelPager?.destroy?.();
        this._folderWheelPager = null;
        this._folderWheelPagerOverlay = null;

        const children = Array.isArray(folder.children) ? folder.children : [];
        const { cols, pageSize, totalPages } = this._buildFolderPaginationMeta(children.length);
        overlay.dataset.folderCols = String(cols);
        overlay.dataset.pageSize = String(pageSize);
        overlay.style.setProperty('--folder-cols', String(cols));

        // Rebuild pages
        const pagesContainer = overlay.querySelector('.launchpad-folder-pages');
        if (!pagesContainer) return;

        pagesContainer.replaceChildren();
        pagesContainer.style.removeProperty('transform');

        for (let p = 0; p < totalPages; p++) {
            const pageChildren = children.slice(p * pageSize, (p + 1) * pageSize);
            const content = this._buildFolderPageContent(folderId, pageChildren, p, cols);
            pagesContainer.appendChild(content);
        }

        const currentPage = Math.min(this._state.folderCurrentPage || 0, totalPages - 1);
        this._state.folderCurrentPage = currentPage;
        this._renderFolderIndicator(overlay, totalPages, currentPage);
        this._updateFolderPageDataAttributes(overlay);
        this._ensureFolderWheelPager(overlay);
        this._goToFolderPage(overlay, currentPage, { force: true, animate: false });

        this._initFolderOverlaySortable(overlay, folderId);
        this._getFolderSortableManager()
            .preload()
            .then((isReady) => {
                if (!isReady || this._state.isDestroyed) return;
                if (!overlay.isConnected) return;
                if (this._state.openFolderId !== folderId) return;
                this._initFolderOverlaySortable(overlay, folderId);
            })
            .catch(() => {});
    },

    /**
     * Close the folder overlay with scale-back animation
     */
    _closeFolderOverlay() {
        const overlay = document.querySelector('.launchpad-folder-overlay');
        if (!overlay) return;

        const prevFocus = this._folderOverlayPreviousActive;
        this._folderOverlayPreviousActive = null;

        if (overlay.contains(document.activeElement)) {
            restoreFocus(prevFocus, { excludeRoot: overlay });
            blurActiveElementWithin(overlay);
        }
        overlay.setAttribute('aria-hidden', 'true');

        this._resetFolderDragSession();
        this._destroyFolderOverlaySortable(overlay);
        this._folderWheelPager?.destroy?.();
        this._folderWheelPager = null;
        this._folderWheelPagerOverlay = null;
        this._timers.cancelAnimationFrame('folderPageTransitionRestore');

        // Recalculate local transform-origin for close animation
        const folderId = this._state.openFolderId;
        this._applyFolderPanelOrigin(overlay, folderId);

        overlay.classList.remove('active');
        this._dom.overlay?.classList.remove('folder-open');
        modalLayer.unregister(FOLDER_OVERLAY_MODAL_ID);

        this._timers.setTimeout(
            'folderOverlayRemove',
            () => {
                overlay.remove();
            },
            220
        );

        this._state.openFolderId = null;
        this._state.folderCurrentPage = 0;

        if (folderId) {
            this._flushDeferredFolderGridUpdates(folderId);
        }
    },

    _handleFolderStoreEvent(event, data) {
        if (this._suppressFolderStoreRerender) return;
        if (event === 'folderCreated' || event === 'folderDeleted') {
            if (this._isFolderDragActive(this._state.openFolderId)) {
                this._deferFolderStoreEffects(this._state.openFolderId, { gridRerender: true });
                return;
            }
            if (this._state.openFolderId) {
                this._markFolderGridDirty({ fullRerender: true });
                return;
            }
            this._rerenderPages();
            return;
        }
        if (event === 'folderChanged') {
            const folderId = data?.folderId;
            const action = data?.action;
            const isOpenFolder = this._state.openFolderId === folderId;
            const needsGridRerender = action === 'addChild' || action === 'removeChild' || !action;
            const needsOverlayRefresh = isOpenFolder && action !== 'reorder';

            if (
                this._deferFolderStoreEffects(folderId, {
                    overlayRefresh: needsOverlayRefresh,
                    gridRerender: needsGridRerender
                })
            ) {
                return;
            }

            if (this._state.openFolderId) {
                const shouldRerender = needsGridRerender || this._state.openFolderId !== folderId;
                this._markFolderGridDirty({ fullRerender: shouldRerender });
                if (needsOverlayRefresh) {
                    this._refreshFolderOverlay(folderId);
                }
                return;
            }

            if (needsGridRerender) {
                this._rerenderPages();
            } else if (folderId) {
                this._updateFolderElementInGrid(folderId);
            }

            if (needsOverlayRefresh) {
                this._refreshFolderOverlay(folderId);
            }
        }
    }
};

let _contextMenuRef = null;

export function setFolderContextMenuRef(ref) {
    _contextMenuRef = ref;
}

export function installLaunchpadFolderMethods(Launchpad) {
    Object.assign(
        Launchpad.prototype,
        LAUNCHPAD_FOLDER_DOM_METHODS,
        LAUNCHPAD_FOLDER_DRAG_METHODS,
        launchpadFolderLifecycleMethods
    );
}
