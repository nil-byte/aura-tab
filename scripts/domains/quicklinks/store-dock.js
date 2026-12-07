import { CONFIG } from './store-schema.js';

export const STORE_DOCK_METHODS = {
    isPinned(id) {
        return Array.isArray(this.dockPins) && this.dockPins.includes(id);
    },
    getDockPinIndex(id) {
        if (!id || !Array.isArray(this.dockPins)) return null;
        const index = this.dockPins.indexOf(id);
        return index >= 0 ? index : null;
    },
    getDockItems() {
        if (!Array.isArray(this.dockPins) || this.dockPins.length === 0) return [];
        const dockLimit = this._getDockLimit();
        const displayItems = [];
        for (const id of this.dockPins) {
            if (!id) continue;
            const item = this.getItem(id);
            if (!item || item.type === 'folder') continue;
            if (displayItems.length < dockLimit) {
                displayItems.push(item);
            }
        }
        return displayItems;
    },
    _reconcileDockPins() {
        const validPins = this._getValidUniqueDockPinIds(this.dockPins);
        if (!this._arraysEqual(this.dockPins, validPins)) {
            this._scheduleDockCleanup(validPins);
        }
    },
    _scheduleDockCleanup(validPins) {
        if (this._destroyed) return;
        this._pendingDockCleanup = validPins;
        if (this._dockCleanupScheduled) return;
        this._dockCleanupScheduled = true;
        queueMicrotask(() => {
            if (this._destroyed) {
                this._dockCleanupScheduled = false;
                this._pendingDockCleanup = null;
                return;
            }
            const nextPins = this._pendingDockCleanup;
            this._pendingDockCleanup = null;
            this._dockCleanupScheduled = false;
            if (!nextPins || !Array.isArray(nextPins)) return;
            if (this._arraysEqual(this.dockPins, nextPins)) return;
            void this._enqueueWrite(() =>
                this._commit({
                    includeItemsMap: true,
                    apply: ({ items, dockPins, itemsById, unresolvedLayoutIds = [] }) => {
                        // Pins, layout and folder membership can arrive in separate sync events.
                        if (unresolvedLayoutIds.length) return null;
                        const candidates = this._collectDockPinCandidatesFromSnapshot(
                            [...items, ...unresolvedLayoutIds],
                            itemsById,
                            { allowMissing: true }
                        );
                        return { items, dockPins: dockPins.filter((id) => candidates.has(id)) };
                    }
                })
            )
                .then(async (committed) => {
                    if (this._destroyed) return;
                    await this._applyCommittedStateToMemory(committed);
                    this._notify('dockChanged', { dockPins: this.dockPins, reason: 'clean' });
                })
                .catch((error) => {
                    console.warn('[Store] Dock cleanup commit failed:', error);
                    this._reloadDataFromStorage();
                });
        });
    },
    _getDockLimit() {
        const n = Number(this.settings?.dockCount);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.min(CONFIG.MAX_DOCK_COUNT, Math.max(0, Math.floor(n)));
    },
    hasDockCapacity() {
        const dockLimit = this._getDockLimit();
        if (dockLimit <= 0) return false;
        const validPins = this._getValidUniqueDockPinIds(this.dockPins);
        return validPins.length < dockLimit;
    },
    _getValidUniqueDockPinIds(pins) {
        const out = [];
        const seen = new Set();
        for (const id of this._normalizeDockPins(pins)) {
            if (!id || seen.has(id)) {
                continue;
            }
            const item = this.getItem(id);
            // Exclude folders from dock — they cannot be pinned
            if (!item || item.type === 'folder') {
                continue;
            }
            seen.add(id);
            out.push(id);
        }
        return out;
    },
    _collectDockPinCandidatesFromSnapshot(items, itemsById, { allowMissing = false } = {}) {
        const topLevelIds = [];
        for (const entry of this._normalizeItems(items)) {
            if (typeof entry === 'string' && entry !== CONFIG.PAGE_BREAK) {
                topLevelIds.push(entry);
            }
        }
        const candidates = new Set();
        const hasItemsMap = itemsById instanceof Map;
        const isCandidate = (id) => {
            if (allowMissing && !itemsById.has(id)) return true;
            const item = this._normalizeItemData(itemsById.get(id));
            return item && item.type !== 'folder';
        };
        for (const id of topLevelIds) {
            if (this._isSystemItemId(id)) {
                candidates.add(id);
                continue;
            }
            if (!hasItemsMap || this._isFolderId(id)) continue;
            if (isCandidate(id)) candidates.add(id);
        }
        if (!hasItemsMap) return candidates;
        for (const folderId of topLevelIds) {
            if (!this._isFolderId(folderId)) continue;
            const folder = this._normalizeItemData(itemsById.get(folderId));
            if (!folder || folder.type !== 'folder') continue;
            for (const childId of folder.children) {
                if (!childId || this._isSystemItemId(childId) || this._isFolderId(childId))
                    continue;
                if (isCandidate(childId)) candidates.add(childId);
            }
        }
        return candidates;
    },
    async pinToDock(id) {
        this._assertNotDestroyed();
        if (!id) return { ok: false, reason: 'invalid' };
        const targetItem = this.getItem(id);
        if (!targetItem || targetItem.type === 'folder') return { ok: false, reason: 'missing' };
        let result = { ok: false, reason: 'missing' };
        const committed = await this._enqueueWrite(() =>
            this._commit({
                includeItemsMap: true,
                apply: ({ items, dockPins, tags, itemsById, unresolvedLayoutIds = [] }) => {
                    // Keep pins referenced by a layout even if an entity shard is still in flight.
                    const candidates = this._collectDockPinCandidatesFromSnapshot(
                        [...items, ...unresolvedLayoutIds],
                        itemsById,
                        {
                            allowMissing: true
                        }
                    );
                    const visibleOrPending = this._dedupeIdsPreserveOrder(
                        unresolvedLayoutIds.length
                            ? dockPins
                            : dockPins.filter((pid) => candidates.has(pid))
                    );
                    const visiblePins = visibleOrPending.filter(
                        (pid) =>
                            candidates.has(pid) && (this._isSystemItemId(pid) || itemsById.has(pid))
                    );
                    const limit = this._getDockLimit();
                    if (visibleOrPending.includes(id)) {
                        result = { ok: true, reason: 'already' };
                    } else if (!limit) {
                        result = { ok: false, reason: 'disabled' };
                    } else if (visiblePins.length >= limit) {
                        result = { ok: false, reason: 'full' };
                    } else if (
                        candidates.has(id) &&
                        (this._isSystemItemId(id) || itemsById.has(id))
                    ) {
                        result = { ok: true };
                        // An explicit pin takes a visible slot; retain unknown pins after it
                        // rather than deleting them or letting them hide this successful action.
                        const nextPins =
                            visibleOrPending.length < limit
                                ? [...visibleOrPending, id]
                                : [
                                      ...visiblePins,
                                      id,
                                      ...visibleOrPending.filter(
                                          (pid) => !visiblePins.includes(pid)
                                      )
                                  ];
                        return { items, dockPins: nextPins, tags };
                    } else {
                        // This was a valid request in the visible view, but the item was removed.
                        result = { ok: true, reason: 'noop' };
                    }
                    return { items, dockPins, tags };
                }
            })
        );
        await this._applyCommittedStateToMemory(committed);
        if (result.ok && !result.reason) {
            this._notify('dockChanged', { dockPins: this.dockPins, reason: 'pin', id });
        }
        return result;
    },
    async unpinFromDock(id) {
        this._assertNotDestroyed();
        if (!id) return { ok: false, reason: 'invalid' };
        const before = this.dockPins;
        const committed = await this._enqueueWrite(() =>
            this._commit({
                apply: ({ items, dockPins }) => ({
                    items,
                    dockPins: dockPins.filter((x) => x !== id)
                })
            })
        );
        await this._applyCommittedStateToMemory(committed);
        if (this._arraysEqual(this.dockPins, before)) return { ok: true, reason: 'noop' };
        this._notify('dockChanged', {
            dockPins: this.dockPins,
            reason: 'unpin',
            id
        });
        return { ok: true };
    },
    async reorderDock(newIdList, options = {}) {
        this._assertNotDestroyed();
        if (!Array.isArray(newIdList)) return false;
        const silent = Boolean(options?.silent);
        const dockLimit = this._getDockLimit();
        const seen = new Set();
        const nextPins = [];
        for (const id of newIdList) {
            if (nextPins.length >= dockLimit) break;
            if (!id || seen.has(id)) continue;
            seen.add(id);
            nextPins.push(id);
        }
        const committed = await this._enqueueWrite(() =>
            this._commit({
                apply: ({ items, dockPins: basePins }) => {
                    const latestPins = new Set(basePins);
                    const surviving = nextPins.filter((id) => latestPins.has(id));
                    const moved = new Set(surviving);
                    let index = 0;
                    return {
                        items,
                        dockPins: basePins.map((id) => (moved.has(id) ? surviving[index++] : id))
                    };
                }
            })
        );
        await this._applyCommittedStateToMemory(committed);
        if (!silent) {
            this._notify('dockChanged', {
                dockPins: this.dockPins,
                reason: 'reorder',
                source: options.source || null,
                token: options.token || null
            });
        }
        return true;
    }
};
