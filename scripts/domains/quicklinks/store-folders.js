import { CONFIG, isConcreteStoreEntry } from './store-schema.js';

function materializePageBreaks(items, pageSize, pageBreak) {
    const safePageSize =
        Number.isFinite(Number(pageSize)) && Number(pageSize) > 0
            ? Number(pageSize)
            : CONFIG.DEFAULT_ITEMS_PER_PAGE;
    const out = [];
    let posInPage = 0;

    for (const entry of Array.isArray(items) ? items : []) {
        if (entry === pageBreak) {
            out.push(entry);
            posInPage = 0;
            continue;
        }
        if (isConcreteStoreEntry(entry, pageBreak)) {
            if (posInPage >= safePageSize) {
                out.push(pageBreak);
                posInPage = 0;
            }
            out.push(entry);
            posInPage++;
        }
    }

    return out;
}

export const STORE_FOLDER_METHODS = {
    async createFolder(title, childIds = [], pageIndex = null, itemIndex = null, options = {}) {
        this._assertNotDestroyed();
        const folderId = this._generateFolderId();
        const safeTitle = String(title || '')
            .trim()
            .slice(0, CONFIG.MAX_FOLDER_TITLE_LENGTH);
        const validChildIds = (Array.isArray(childIds) ? childIds : [])
            .filter(
                (id) =>
                    typeof id === 'string' &&
                    id &&
                    !this._isSystemItemId(id) &&
                    !this._isFolderId(id)
            )
            .slice(0, CONFIG.MAX_FOLDER_CHILDREN);
        const replaceItemId =
            typeof options?.replaceItemId === 'string' && options.replaceItemId
                ? options.replaceItemId
                : null;

        const folderData = {
            _id: folderId,
            type: 'folder',
            title: safeTitle,
            children: validChildIds,
            createdAt: Date.now()
        };

        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemsToSet: { [folderId]: folderData },
                apply: ({ items, dockPins, tags }) => {
                    const childSet = new Set(validChildIds);
                    const pageSize =
                        Number.isFinite(this._pageSizeHint) && this._pageSizeHint > 0
                            ? this._pageSizeHint
                            : CONFIG.DEFAULT_ITEMS_PER_PAGE;
                    const workingItems =
                        replaceItemId || pageIndex !== null
                            ? materializePageBreaks(items, pageSize, CONFIG.PAGE_BREAK)
                            : items.slice();

                    if (replaceItemId && workingItems.includes(replaceItemId)) {
                        const nextItems = [];
                        for (const entry of workingItems) {
                            if (entry === replaceItemId) {
                                nextItems.push(folderId);
                                continue;
                            }
                            if (childSet.has(entry)) continue;
                            nextItems.push(entry);
                        }
                        return { items: nextItems, dockPins, tags };
                    }

                    // Remove children from top-level _items
                    const nextItems = workingItems.filter((entry) => !childSet.has(entry));

                    // Determine insertion position without crossing existing page boundaries
                    let insertPosition = nextItems.length;
                    if (pageIndex !== null) {
                        const targetPageIndex = Number(pageIndex);
                        const hasTargetIndex =
                            itemIndex !== null && Number.isFinite(Number(itemIndex));
                        const targetItemIndex = hasTargetIndex
                            ? Math.max(0, Number(itemIndex))
                            : null;
                        let currentPage = 0;
                        let posInPage = 0;
                        for (let i = 0; i < nextItems.length; i++) {
                            const entry = nextItems[i];
                            if (entry === CONFIG.PAGE_BREAK) {
                                if (currentPage === targetPageIndex) {
                                    insertPosition = i;
                                    break;
                                }
                                currentPage++;
                                posInPage = 0;
                                continue;
                            }
                            if (
                                hasTargetIndex &&
                                currentPage === targetPageIndex &&
                                posInPage === targetItemIndex
                            ) {
                                insertPosition = i;
                                break;
                            }
                            if (currentPage === targetPageIndex) {
                                insertPosition = i + 1;
                            }
                            if (isConcreteStoreEntry(entry, CONFIG.PAGE_BREAK)) {
                                posInPage++;
                            }
                            if (posInPage >= pageSize) {
                                currentPage++;
                                posInPage = 0;
                                if (currentPage > targetPageIndex) break;
                            }
                        }
                    }
                    nextItems.splice(insertPosition, 0, folderId);
                    return { items: nextItems, dockPins, tags };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        this._notify('folderCreated', { folder: this.getItem(folderId) });
        return this.getItem(folderId);
    },

    async addToFolder(folderId, itemId) {
        this._assertNotDestroyed();
        if (!folderId || !itemId) return false;
        const folder = this.getItem(folderId);
        if (!folder || folder.type !== 'folder') return false;
        if (this._isSystemItemId(itemId) || this._isFolderId(itemId)) return false;
        if (folder.children.includes(itemId)) return true; // Already in folder
        if (folder.children.length >= CONFIG.MAX_FOLDER_CHILDREN) return false;

        const updatedFolder = {
            ...folder,
            children: [...folder.children, itemId]
        };

        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemsToSet: { [folderId]: updatedFolder },
                apply: ({ items, dockPins, tags }) => {
                    const pageSize =
                        Number.isFinite(this._pageSizeHint) && this._pageSizeHint > 0
                            ? this._pageSizeHint
                            : CONFIG.DEFAULT_ITEMS_PER_PAGE;
                    // Materialize page boundaries before removing item so full-page items do not pull from later pages.
                    const workingItems = materializePageBreaks(items, pageSize, CONFIG.PAGE_BREAK);
                    // Remove item from top-level
                    const nextItems = workingItems.filter((entry) => entry !== itemId);
                    // Remove item from dock
                    const nextDock = dockPins.filter((x) => x !== itemId);
                    return { items: nextItems, dockPins: nextDock, tags };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        this._notify('folderChanged', { folderId, action: 'addChild', itemId });
        return true;
    },

    async removeFromFolder(folderId, itemId) {
        this._assertNotDestroyed();
        if (!folderId || !itemId) return false;
        const folder = this.getItem(folderId);
        if (!folder || folder.type !== 'folder') return false;
        if (!folder.children.includes(itemId)) return false;

        const newChildren = folder.children.filter((id) => id !== itemId);
        // Auto-dissolve when folder becomes empty (0 children)
        if (newChildren.length === 0) {
            return this._dissolveFolder(folderId, [itemId]);
        }

        const updatedFolder = { ...folder, children: newChildren };

        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemsToSet: { [folderId]: updatedFolder },
                apply: ({ items, dockPins, tags }) => {
                    // Insert released item right after the folder
                    const folderIdx = items.indexOf(folderId);
                    const nextItems = items.slice();
                    if (folderIdx >= 0) {
                        nextItems.splice(folderIdx + 1, 0, itemId);
                    } else {
                        nextItems.push(itemId);
                    }
                    return { items: nextItems, dockPins, tags };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        this._notify('folderChanged', { folderId, action: 'removeChild', itemId });
        return true;
    },

    async mergeItemsIntoFolder(draggedId, targetId) {
        this._assertNotDestroyed();
        if (!draggedId || !targetId || draggedId === targetId) return null;
        if (this._isSystemItemId(draggedId)) return null;

        const targetItem = this.getItem(targetId);
        if (!targetItem) return null;

        // Case 1: Target is already a folder → add dragged item into it
        if (targetItem.type === 'folder') {
            if (this._isFolderId(draggedId)) return null; // No folder-into-folder
            const ok = await this.addToFolder(targetId, draggedId);
            return ok ? this.getItem(targetId) : null;
        }

        // Case 2: Both are regular items → create new folder containing both
        if (this._isFolderId(draggedId) || this._isFolderId(targetId)) return null;
        if (this._isSystemItemId(targetId)) return null;

        // Find target position to place folder at target's location
        const targetPos = this.getItemPosition(targetId);
        const pageIdx = targetPos ? targetPos.pageIndex : null;
        const itemIdx = targetPos ? targetPos.itemIndex : null;

        const folder = await this.createFolder('', [targetId, draggedId], pageIdx, itemIdx, {
            replaceItemId: targetId
        });
        return folder;
    },

    async deleteFolder(folderId, deleteChildren = false) {
        this._assertNotDestroyed();
        if (!folderId) return false;
        const folder = this.getItem(folderId);
        if (!folder || folder.type !== 'folder') return false;

        if (deleteChildren) {
            // Delete folder and all children
            const idsToRemove = [folderId, ...folder.children];
            await this._removeItemsAtomic(idsToRemove, { reason: 'delete-folder' });
            this._notify('folderDeleted', {
                folderId,
                children: folder.children,
                dissolved: false
            });
            return true;
        }

        // Dissolve: release children to top-level, delete folder shell
        return this._dissolveFolder(folderId, folder.children);
    },

    async _dissolveFolder(folderId, childIdsToRelease) {
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemIdsToRemove: [folderId],
                apply: ({ items, dockPins, tags }) => {
                    const folderIdx = items.indexOf(folderId);
                    const nextItems = items.filter((entry) => entry !== folderId);
                    // Insert released children where the folder was
                    const insertAt =
                        folderIdx >= 0 ? Math.min(folderIdx, nextItems.length) : nextItems.length;
                    const childrenToInsert = (
                        Array.isArray(childIdsToRelease) ? childIdsToRelease : []
                    ).filter((id) => id && !nextItems.includes(id));
                    nextItems.splice(insertAt, 0, ...childrenToInsert);
                    return { items: nextItems, dockPins, tags };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        this._notify('folderDeleted', {
            folderId,
            children: childIdsToRelease,
            dissolved: true
        });
        return true;
    },

    async renameFolder(folderId, newTitle) {
        this._assertNotDestroyed();
        if (!folderId) return null;
        const folder = this.getItem(folderId);
        if (!folder || folder.type !== 'folder') return null;

        const safeTitle = String(newTitle || '')
            .trim()
            .slice(0, CONFIG.MAX_FOLDER_TITLE_LENGTH);
        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                includeItemsMap: true,
                apply: ({ items, dockPins, tags, itemsById }) => {
                    const current = itemsById.get(folderId);
                    if (current?.type !== 'folder') return { items, dockPins, tags };
                    return {
                        items,
                        dockPins,
                        tags,
                        itemsToSet: { [folderId]: { ...current, title: safeTitle } }
                    };
                }
            });
        });
        await this._applyCommittedStateToMemory(committed);
        this._notify('folderChanged', {
            folderId,
            action: 'rename',
            title: safeTitle
        });
        return this.getItem(folderId);
    },

    async reorderFolderChildren(folderId, newChildIds) {
        this._assertNotDestroyed();
        if (!folderId || !Array.isArray(newChildIds)) return false;
        const folder = this.getItem(folderId);
        if (!folder || folder.type !== 'folder') return false;

        // Only keep IDs that are actually in the folder
        const currentSet = new Set(folder.children);
        const reordered = newChildIds.filter((id) => currentSet.has(id));
        // Append any children not in the new order (safety net)
        for (const id of folder.children) {
            if (!reordered.includes(id)) reordered.push(id);
        }

        const updatedFolder = { ...folder, children: reordered };

        const committed = await this._enqueueWrite(async () => {
            return this._commit({
                itemsToSet: { [folderId]: updatedFolder },
                apply: ({ items, dockPins, tags }) => ({ items, dockPins, tags })
            });
        });
        await this._applyCommittedStateToMemory(committed);
        this._notify('folderChanged', { folderId, action: 'reorder' });
        return true;
    }
};
