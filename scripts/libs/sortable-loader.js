/** @type {Promise<any> | null} */
let sortablePromise = null;

export function getSortable() {
    if (sortablePromise) return sortablePromise;

    sortablePromise = import('../../node_modules/sortablejs/modular/sortable.esm.js')
        .then((mod) => {
            const Sortable = mod?.default ?? mod;
            if (!Sortable) {
                sortablePromise = null;
                throw new Error('SortableJS module did not export Sortable');
            }
            return Sortable;
        })
        .catch((error) => {
            sortablePromise = null;
            throw error;
        });

    return sortablePromise;
}
