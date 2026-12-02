export const BACKGROUND_REFRESH_REQUEST_KEY = 'backgroundRefreshRequest';

export function createBackgroundRefreshRequest(reason = 'alarm') {
    return {
        id: createRequestId(),
        reason,
        createdAt: Date.now()
    };
}

export function getBackgroundRefreshRequestId(request) {
    return typeof request?.id === 'string' && request.id ? request.id : null;
}

function createRequestId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
