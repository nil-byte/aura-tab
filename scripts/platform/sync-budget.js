import { SYNC_BUDGET } from './storage-model.js';

export class SyncBudgetError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'SyncBudgetError';
        this.code = code;
        this.details = details;
    }
}

export function measureSerializedBytes(value) {
    const json = JSON.stringify(value);
    if (typeof Blob !== 'undefined') {
        try {
            return new Blob([json]).size;
        } catch {
            return json.length * 2;
        }
    }
    return json.length * 2;
}

export function assertPerKeyBudget(updates = {}) {
    for (const [key, value] of Object.entries(updates)) {
        const size = measureSerializedBytes(value);
        if (size > SYNC_BUDGET.maxBytesPerKey) {
            throw new SyncBudgetError(
                'SYNC_KEY_BUDGET_EXCEEDED',
                `Sync item is too large: ${key} (${size} bytes)`,
                { key, size, limit: SYNC_BUDGET.maxBytesPerKey }
            );
        }
    }
}

export async function assertSyncBudget(syncArea, updates = {}, getAllSnapshot) {
    assertPerKeyBudget(updates);

    const existing =
        typeof getAllSnapshot === 'function'
            ? await getAllSnapshot()
            : await syncArea.get(null);
    const next = {
        ...(existing || {}),
        ...(updates || {})
    };
    const totalBytes = measureSerializedBytes(next);
    if (totalBytes > SYNC_BUDGET.maxBytesTotal) {
        throw new SyncBudgetError(
            'SYNC_TOTAL_BUDGET_EXCEEDED',
            `Safari sync quota is full (${totalBytes} bytes projected)`,
            { totalBytes, limit: SYNC_BUDGET.maxBytesTotal }
        );
    }

    if (typeof syncArea.getBytesInUse === 'function') {
        const currentBytes = await syncArea.getBytesInUse(null);
        const deltaBytes =
            measureSerializedBytes(updates) -
            measureSerializedBytes(
                Object.fromEntries(
                    Object.keys(updates).map((key) => [key, existing?.[key]])
                )
            );
        if (currentBytes + Math.max(deltaBytes, 0) > SYNC_BUDGET.maxBytesTotal) {
            throw new SyncBudgetError(
                'SYNC_TOTAL_BUDGET_EXCEEDED',
                `Safari sync quota is full (${currentBytes + Math.max(deltaBytes, 0)} bytes projected)`,
                {
                    currentBytes,
                    deltaBytes,
                    limit: SYNC_BUDGET.maxBytesTotal
                }
            );
        }
    }
}

export function isSyncBudgetError(error) {
    return error instanceof SyncBudgetError;
}
