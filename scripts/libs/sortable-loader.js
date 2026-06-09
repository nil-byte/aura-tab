import { browserServices } from '../platform/browser-services.js';
let sortablePromise = null;

function captureAndCleanupGlobalSortable() {
    const Sortable = globalThis.Sortable;
    if (Sortable) {
        try {
            delete globalThis.Sortable;
        } catch {
            // Non-critical; best-effort cleanup.
        }
    }
    return Sortable || null;
}

export function getSortable() {
    if (sortablePromise) return sortablePromise;

    const clearFailedLoad = (script) => {
        script?.remove?.();
        sortablePromise = null;
    };

    sortablePromise = new Promise((resolve, reject) => {
        const existing = captureAndCleanupGlobalSortable();
        if (existing) {
            resolve(existing);
            return;
        }

        const script = document.createElement('script');
        script.src = browserServices.runtime.getUrl('scripts/libs/sortable.min.js');
        script.async = true;

        script.onload = () => {
            const Sortable = captureAndCleanupGlobalSortable();
            if (!Sortable) {
                clearFailedLoad(script);
                reject(new Error('SortableJS loaded but global Sortable was not found'));
                return;
            }
            resolve(Sortable);
        };

        script.onerror = () => {
            clearFailedLoad(script);
            reject(new Error('Failed to load SortableJS'));
        };

        document.head.appendChild(script);
    });

    return sortablePromise;
}
