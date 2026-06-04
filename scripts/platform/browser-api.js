const extensionApi = globalThis.browser || null;

export function getExtensionApi() {
    return extensionApi;
}

export function requireExtensionApi() {
    if (!extensionApi) {
        throw new Error('Aura Tab requires a browser extension runtime');
    }
    return extensionApi;
}

export function hasExtensionMethod(path) {
    const api = extensionApi;
    if (!api) return false;

    return path.split('.').reduce((value, segment) => {
        if (!value || typeof value !== 'object') return null;
        return value[segment];
    }, api) instanceof Function;
}
