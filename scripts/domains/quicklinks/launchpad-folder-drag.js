import { store } from './store.js';

/** Folder drag, auto-paging, ghost-page, and Sortable methods mixed into Launchpad.prototype. */
export const LAUNCHPAD_FOLDER_DRAG_METHODS = {
    _getFolderSortableManager() {
        return this._folderSortableManager || this._gridSortableManager;
    },

    _isFolderDragActive(folderId = null) {
        const session = this._folderDragSession;
        if (!session?.isDragging) return false;
        if (!folderId) return true;
        return session.folderId === folderId;
    },

    _deferFolderStoreEffects(folderId, { overlayRefresh = false, gridRerender = false } = {}) {
        const session = this._folderDragSession;
        if (!session?.isDragging || session.folderId !== folderId) return false;
        session.pendingOverlayRefresh = Boolean(session.pendingOverlayRefresh || overlayRefresh);
        session.pendingGridRerender = Boolean(session.pendingGridRerender || gridRerender);
        return true;
    },

    _markFolderGridDirty({ fullRerender = false } = {}) {
        this._folderGridDirty = true;
        if (fullRerender) {
            this._folderGridNeedsFullRerender = true;
        }
    },

    _flushDeferredFolderGridUpdates(folderId) {
        const shouldUpdate = Boolean(this._folderGridDirty);
        const shouldRerender = Boolean(this._folderGridNeedsFullRerender);
        this._folderGridDirty = false;
        this._folderGridNeedsFullRerender = false;
        if (!folderId || !shouldUpdate) return;
        if (shouldRerender) {
            this._rerenderPages();
            return;
        }
        this._updateFolderElementInGrid(folderId);
    },

    _startFolderAutoPaging(overlay, folderId) {
        if (this._state.isDestroyed || !overlay) return;
        this._stopFolderAutoPaging();
        this._folderDragSession = {
            overlay,
            folderId,
            isDragging: true,
            pendingOverlayRefresh: false,
            pendingGridRerender: false
        };
        this._folderGhostPageState = { created: false, pending: false };
        this._folderAutoPageRemover = this._events.add(
            window,
            'pointermove',
            this._boundHandlers.pointerMoveFolder,
            { passive: true }
        );
    },

    _stopFolderAutoPaging() {
        if (this._folderAutoPageRemover) {
            this._folderAutoPageRemover();
            this._folderAutoPageRemover = null;
        }
        this._timers.clearTimeout('folderAutoPage');
        this._folderAutoPageDirection = null;
    },

    _handleFolderPointerMove(e) {
        const session = this._folderDragSession;
        if (this._state.isDestroyed || !session?.isDragging) {
            this._timers.clearTimeout('folderAutoPage');
            return;
        }

        const overlay = session.overlay;
        if (!overlay?.isConnected) {
            this._resetFolderDragSession();
            return;
        }

        const { clientX, clientY } = e;
        this._folderLastPointerPosition = { x: clientX, y: clientY };

        const rect = overlay.getBoundingClientRect();
        const edge = this._config.AUTO_PAGE_EDGE;
        let direction = null;

        if (clientX <= rect.left + edge) {
            direction = -1;
        } else if (clientX >= rect.right - edge) {
            direction = 1;
        }

        if (direction === null) {
            this._timers.clearTimeout('folderAutoPage');
            this._folderAutoPageDirection = null;
            return;
        }

        if (direction !== this._folderAutoPageDirection) {
            this._timers.clearTimeout('folderAutoPage');
            this._folderAutoPageDirection = direction;

            this._timers.setTimeout(
                'folderAutoPage',
                () => {
                    this._folderAutoPageDirection = null;
                    if (!this._isFolderDragActive(session.folderId)) return;

                    const pageCount = overlay.querySelectorAll('.launchpad-folder-content').length;
                    const targetPage = (this._state.folderCurrentPage || 0) + direction;

                    if (direction === 1 && targetPage >= pageCount) {
                        this._requestFolderGhostPage(overlay, session.folderId);
                        return;
                    }

                    this._goToFolderPage(overlay, targetPage);
                },
                this._config.AUTO_PAGE_DELAY
            );
        }
    },

    _checkFolderGhostPageTrigger(overlay, folderId) {
        if (!overlay || this._state.isDestroyed || this._folderGhostPageState.created) return;

        const pages = overlay.querySelectorAll('.launchpad-folder-content');
        if (pages.length === 0) return;

        const rect = overlay.getBoundingClientRect();
        const isLastPage = (this._state.folderCurrentPage || 0) === pages.length - 1;
        const clientX = this._folderLastPointerPosition?.x;

        if (
            !isLastPage ||
            !Number.isFinite(clientX) ||
            clientX < rect.right - this._config.AUTO_PAGE_EDGE
        ) {
            this._timers.clearTimeout('folderGhostPage');
            this._folderGhostPageState.pending = false;
            return;
        }

        this._requestFolderGhostPage(overlay, folderId);
    },

    _requestFolderGhostPage(overlay, folderId) {
        if (
            this._state.isDestroyed ||
            !overlay?.isConnected ||
            !this._isFolderDragActive(folderId) ||
            this._folderGhostPageState.created ||
            this._folderGhostPageState.pending
        ) {
            return;
        }

        this._folderGhostPageState.pending = true;
        if (!this._timers.hasTimeout('folderGhostPage')) {
            this._timers.setTimeout(
                'folderGhostPage',
                () => {
                    this._createFolderGhostPage(overlay, folderId);
                },
                this._config.GHOST_PAGE_DELAY
            );
        }
    },

    _createFolderGhostPage(overlay, folderId) {
        if (
            this._state.isDestroyed ||
            !overlay?.isConnected ||
            !this._isFolderDragActive(folderId)
        ) {
            this._folderGhostPageState.pending = false;
            return;
        }

        const sortableManager = this._getFolderSortableManager();
        if (!sortableManager.isReady) {
            this._timers.setTimeout(
                'folderGhostPageRetry',
                () => {
                    if (sortableManager.isReady) {
                        this._createFolderGhostPage(overlay, folderId);
                    } else {
                        this._folderGhostPageState.pending = false;
                    }
                },
                this._config.GHOST_PAGE_RETRY_DELAY
            );
            return;
        }

        const pagesContainer = overlay.querySelector('.launchpad-folder-pages');
        const pages = Array.from(overlay.querySelectorAll('.launchpad-folder-content'));
        if (!pagesContainer || pages.length === 0) {
            this._folderGhostPageState.pending = false;
            return;
        }

        const lastPage = pages[pages.length - 1];
        const lastCount = lastPage.querySelectorAll('.launchpad-item').length;
        const pageSize = this._getFolderPageSizeFromOverlay(overlay);

        if (lastCount === 0) {
            this._folderGhostPageState.created = true;
            this._folderGhostPageState.pending = false;
            this._goToFolderPage(overlay, pages.length - 1);
            return;
        }

        if (lastCount < pageSize) {
            this._folderGhostPageState.pending = false;
            return;
        }

        const cols =
            Number.parseInt(String(overlay.dataset.folderCols || ''), 10) ||
            this._getFolderGridCols();
        const newPageIndex = pages.length;
        const newPage = this._buildFolderPageContent(folderId, [], newPageIndex, cols);
        pagesContainer.appendChild(newPage);
        this._initFolderPageSortable(newPage, folderId);

        this._updateFolderPageDataAttributes(overlay);
        const totalPages = overlay.querySelectorAll('.launchpad-folder-content').length;
        this._renderFolderIndicator(overlay, totalPages, this._state.folderCurrentPage || 0);

        this._folderGhostPageState.created = true;
        this._folderGhostPageState.pending = false;
        this._goToFolderPage(overlay, totalPages - 1);
    },

    _cleanupFolderGhostPage(overlay) {
        if (!overlay?.isConnected) return;

        const sortableManager = this._getFolderSortableManager();
        const pages = Array.from(overlay.querySelectorAll('.launchpad-folder-content'));
        let pagesRemoved = false;

        for (let i = pages.length - 1; i > 0; i--) {
            const page = pages[i];
            const count = page.querySelectorAll('.launchpad-item').length;
            if (count > 0) break;
            sortableManager.destroyForPage(page);
            page.remove();
            pagesRemoved = true;
        }

        if (!pagesRemoved) return;

        this._updateFolderPageDataAttributes(overlay);

        const remainingPages = overlay.querySelectorAll('.launchpad-folder-content').length;
        this._state.folderCurrentPage = Math.max(
            0,
            Math.min(this._state.folderCurrentPage || 0, remainingPages - 1)
        );

        const pagesContainer = overlay.querySelector('.launchpad-folder-pages');
        if (pagesContainer) {
            pagesContainer.style.transform = `translateX(-${(this._state.folderCurrentPage || 0) * 100}%)`;
        }

        this._renderFolderIndicator(overlay, remainingPages, this._state.folderCurrentPage || 0);
    },

    _clearFolderDragClasses(overlay) {
        const targetOverlay = overlay || document.querySelector('.launchpad-folder-overlay');
        if (!targetOverlay) return;

        for (const page of targetOverlay.querySelectorAll('.launchpad-folder-content.in-drag')) {
            page.classList.remove('in-drag');
        }

        for (const item of targetOverlay.querySelectorAll('.launchpad-item')) {
            item.style.willChange = '';
        }
    },

    _resetFolderDragSession() {
        const overlay =
            this._folderDragSession?.overlay || document.querySelector('.launchpad-folder-overlay');
        this._stopFolderAutoPaging();
        this._timers.clearTimeout('folderGhostPage');
        this._timers.clearTimeout('folderGhostPageRetry');
        this._folderGhostPageState = { created: false, pending: false };
        this._folderDragSession = null;
        this._folderLastPointerPosition = { x: 0, y: 0 };
        this._clearFolderDragClasses(overlay);
        this._restoreFallbackDragStyles(null);
        this._cleanupLingeringFallback();

        document.body.classList.remove('launchpad-folder-dragging');
        this._dom.container?.classList.remove('launchpad-folder-dragging');
        if (!this._dragState?.isDragging) {
            document.body.classList.remove('app-dragging');
        }
    },

    _handleFolderDragStart(evt, folderId) {
        if (this._state.isDestroyed) return;

        const overlay =
            evt.from?.closest('.launchpad-folder-overlay') ||
            document.querySelector(`.launchpad-folder-overlay[data-folder-id="${folderId}"]`);
        if (!overlay) return;

        this._prepareFallbackDragStyles(evt);
        this._startFolderAutoPaging(overlay, folderId);

        this._timers.requestAnimationFrame('folderDragStart', () => {
            if (this._state.isDestroyed) return;
            document.body.classList.add('launchpad-folder-dragging');
            document.body.classList.add('app-dragging');
            this._dom.container?.classList.add('launchpad-folder-dragging');

            const pageEl = evt.item?.closest('.launchpad-folder-content');
            pageEl?.classList.add('in-drag');
            if (evt.item) {
                evt.item.style.willChange = 'transform';
            }
        });
    },

    _handleFolderDragMove() {
        if (this._state.isDestroyed) return true;
        const session = this._folderDragSession;
        if (!session?.isDragging) return true;
        this._checkFolderGhostPageTrigger(session.overlay, session.folderId);
        return true;
    },

    async _handleFolderDragEnd(evt, folderId) {
        const session = this._folderDragSession;
        let hasError = false;

        try {
            await this._handleFolderSortableEnd(evt, folderId);
        } catch (error) {
            hasError = true;
            console.warn('[Launchpad] Folder sortable end failed:', error);
        } finally {
            const overlay = session?.overlay?.isConnected
                ? session.overlay
                : document.querySelector(`.launchpad-folder-overlay[data-folder-id="${folderId}"]`);
            const pendingOverlayRefresh = Boolean(session?.pendingOverlayRefresh);
            const pendingGridRerender = Boolean(session?.pendingGridRerender);

            this._stopFolderAutoPaging();
            this._timers.clearTimeout('folderGhostPage');
            this._timers.clearTimeout('folderGhostPageRetry');

            if (overlay && !pendingOverlayRefresh && !hasError) {
                this._cleanupFolderGhostPage(overlay);
            }

            this._folderGhostPageState = { created: false, pending: false };
            this._folderDragSession = null;
            this._folderLastPointerPosition = { x: 0, y: 0 };
            this._restoreFallbackDragStyles(evt);

            this._timers.requestAnimationFrame('folderDragFinalize', () => {
                document.body.classList.remove('launchpad-folder-dragging');
                this._dom.container?.classList.remove('launchpad-folder-dragging');
                if (!this._dragState?.isDragging) {
                    document.body.classList.remove('app-dragging');
                }
                this._clearFolderDragClasses(overlay);
                this._cleanupLingeringFallback();
            });

            const isOverlayOpenForFolder = this._state.openFolderId === folderId;
            if (isOverlayOpenForFolder && folderId) {
                this._markFolderGridDirty({ fullRerender: pendingGridRerender || hasError });
            } else if (pendingGridRerender || hasError) {
                this._rerenderPages();
            } else if (folderId) {
                this._updateFolderElementInGrid(folderId);
            }

            if ((pendingOverlayRefresh || hasError) && this._state.openFolderId === folderId) {
                this._refreshFolderOverlay(folderId);
            }
        }
    },

    /**
     * Initialize Sortable on all folder pages
     */
    _initFolderOverlaySortable(overlay, folderId) {
        const sortableManager = this._getFolderSortableManager();
        if (!sortableManager.isReady || this._state.isDestroyed) return;

        const pages = overlay.querySelectorAll('.launchpad-folder-content');
        for (const page of pages) {
            this._initFolderPageSortable(page, folderId);
        }
    },

    _initFolderPageSortable(pageEl, folderId) {
        const sortableManager = this._getFolderSortableManager();
        if (!sortableManager.isReady || this._state.isDestroyed || !pageEl) return;

        const config = {
            group: {
                name: 'launchpad',
                pull: true,
                put: (to, from, dragEl) => {
                    const toOverlay = to.el.closest('.launchpad-folder-overlay');
                    const fromOverlay = from?.el?.closest?.('.launchpad-folder-overlay');
                    if (toOverlay && fromOverlay && toOverlay === fromOverlay) {
                        return true;
                    }

                    const folder = store.getItem(folderId);
                    if (!folder || folder.type !== 'folder') return false;
                    if (
                        Array.isArray(folder.children) &&
                        folder.children.includes(dragEl?.dataset?.id)
                    ) {
                        return true;
                    }
                    return (
                        Array.isArray(folder.children) &&
                        folder.children.length < store.CONFIG.MAX_FOLDER_CHILDREN
                    );
                }
            },
            animation: this._config.SORTABLE.animationMs,
            easing: this._config.SORTABLE.easing,
            draggable: '.launchpad-item',
            ghostClass: 'sortable-ghost',
            chosenClass: 'sortable-chosen',
            forceFallback: true,
            fallbackOnBody: true,
            fallbackClass: 'sortable-fallback',
            onChoose: (evt) => this._prepareFallbackDragStyles(evt),
            onStart: (evt) => this._handleFolderDragStart(evt, folderId),
            onMove: () => this._handleFolderDragMove(),
            onEnd: (evt) => {
                void this._handleFolderDragEnd(evt, folderId);
            }
        };

        sortableManager.createForPage(pageEl, config);
    },

    _destroyFolderOverlaySortable(overlay) {
        const sortableManager = this._getFolderSortableManager();
        const pages = overlay?.querySelectorAll('.launchpad-folder-content');
        if (pages) {
            for (const page of pages) {
                sortableManager.destroyForPage(page);
            }
        }
    },

    async _handleFolderSortableEnd(evt, folderId) {
        if (this._state.isDestroyed) return;

        const itemId = evt.item?.dataset?.id;
        if (!itemId) return;

        const fromFolder = evt.from?.closest('.launchpad-folder-content');
        const toFolder = evt.to?.closest('.launchpad-folder-content');
        const toPage = evt.to?.closest('.launchpad-page');

        if (fromFolder && !toFolder && toPage) {
            await store.removeFromFolder(folderId, itemId);
            return;
        }

        if (fromFolder && toFolder) {
            const overlay = fromFolder.closest('.launchpad-folder-overlay');
            const allPages = overlay
                ? Array.from(overlay.querySelectorAll('.launchpad-folder-content'))
                : [fromFolder];
            const newChildIds = [];
            for (const page of allPages) {
                const ids = Array.from(page.querySelectorAll('.launchpad-item'))
                    .map((el) => el.dataset.id)
                    .filter(Boolean);
                newChildIds.push(...ids);
            }
            await store.reorderFolderChildren(folderId, newChildIds);
            return;
        }

        if (!fromFolder && toFolder) {
            await store.addToFolder(folderId, itemId);
        }
    }
};
