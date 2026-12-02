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
            if (!item) continue;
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
            const pinsToPersist = nextPins;
            void this._enqueueWrite(async () => {
                const committed = await this._commit({
                    apply: ({ items }) => ({ items, dockPins: pinsToPersist })
                });
                this.dockPins = committed.dockPins;
                this._notify('dockChanged', {
                    dockPins: this.dockPins,
                    reason: 'clean'
                });
            }).catch((error) => {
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
    _collectDockPinCandidatesFromSnapshot(items, itemsById) {
        const topLevelIds = [];
        for (const entry of this._normalizeItems(items)) {
            if (typeof entry === 'string' && entry !== CONFIG.PAGE_BREAK) {
                topLevelIds.push(entry);
            }
        }
        const candidates = new Set();
        const hasItemsMap = itemsById instanceof Map;
        for (const id of topLevelIds) {
            if (this._isSystemItemId(id)) {
                candidates.add(id);
                continue;
            }
            if (!hasItemsMap || this._isFolderId(id)) continue;
            const item = this._normalizeItemData(itemsById.get(id));
            if (item && item.type !== 'folder') {
                candidates.add(id);
            }
        }
        if (!hasItemsMap) return candidates;
        for (const folderId of topLevelIds) {
            if (!this._isFolderId(folderId)) continue;
            const folder = this._normalizeItemData(itemsById.get(folderId));
            if (!folder || folder.type !== 'folder') continue;
            for (const childId of folder.children) {
                if (!childId || this._isSystemItemId(childId) || this._isFolderId(childId))
                    continue;
                const child = this._normalizeItemData(itemsById.get(childId));
                if (child && child.type !== 'folder') {
                    candidates.add(childId);
                }
            }
        }
        return candidates;
    },
    async pinToDock(id) {
        this._assertNotDestroyed();
        if (!id) return { ok: false, reason: 'invalid' };
        if (this.isPinned(id)) return { ok: true, reason: 'already' };
        const dockLimit = this._getDockLimit();
        if (dockLimit <= 0) return { ok: false, reason: 'disabled' };
        const validPinsNow = this._getValidUniqueDockPinIds(this.dockPins);
        if (validPinsNow.length >= dockLimit) return { ok: false, reason: 'full' };
        const targetItem = this.getItem(id);
        if (!targetItem || targetItem.type === 'folder') return { ok: false, reason: 'missing' };
        await this._enqueueWrite(async () => {
            const committed = await this._commit({
                includeItemsMap: true,
                apply: ({ items, dockPins, tags, itemsById }) => {
                    const dockPinCandidates = this._collectDockPinCandidatesFromSnapshot(
                        items,
                        itemsById
                    );
                    const isDockPinCandidate = (candidateId) => {
                        return Boolean(candidateId) && dockPinCandidates.has(candidateId);
                    };
                    const cleaned = [];
                    const seen = new Set();
                    for (const pid of this._normalizeDockPins(dockPins)) {
                        if (!pid || seen.has(pid)) continue;
                        if (isDockPinCandidate(pid)) {
                            seen.add(pid);
                            cleaned.push(pid);
                        }
                    }
                    if (!seen.has(id) && isDockPinCandidate(id)) {
                        cleaned.push(id);
                    }
                    return { items, dockPins: cleaned, tags };
                }
            });
            this.dockPins = committed.dockPins;
        });
        this._notify('dockChanged', { dockPins: this.dockPins, reason: 'pin', id });
        return { ok: true };
    },
    async unpinFromDock(id) {
        this._assertNotDestroyed();
        if (!id) return { ok: false, reason: 'invalid' };
        const before = this.dockPins.length;
        await this._enqueueWrite(async () => {
            const committed = await this._commit({
                apply: ({ items, dockPins }) => ({
                    items,
                    dockPins: dockPins.filter((x) => x !== id)
                })
            });
            this.dockPins = committed.dockPins;
        });
        if (this.dockPins.length === before) return { ok: true, reason: 'noop' };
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
            if (!id || seen.has(id)) continue;
            if (!this.getItem(id)) continue;
            seen.add(id);
            nextPins.push(id);
            if (nextPins.length >= dockLimit) break;
        }
        await this._enqueueWrite(async () => {
            const committed = await this._commit({
                apply: ({ items, dockPins: basePins }) => {
                    const localSeen = new Set(nextPins);
                    const hiddenPins = basePins.filter((id) => !localSeen.has(id));
                    return {
                        items,
                        dockPins: [...nextPins, ...hiddenPins]
                    };
                }
            });
            this.dockPins = committed.dockPins;
        });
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
