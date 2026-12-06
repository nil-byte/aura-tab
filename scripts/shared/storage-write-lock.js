/** @param {string} name */
function createWriteLock(name) {
    let tail = Promise.resolve();
    /**
     * @template T
     * @param {() => Promise<T>} task
     * @returns {Promise<T>}
     */
    return function write(task) {
        const run = async () => {
            const locks = globalThis.navigator?.locks;
            if (!locks?.request) return task();
            let entered = false;
            try {
                return await locks.request(name, { mode: 'exclusive' }, () => {
                    entered = true;
                    return task();
                });
            } catch (error) {
                if (entered) throw error;
                console.warn(`[${name}] Web Locks unavailable, falling back:`, error);
                return task();
            }
        };
        const result = tail.then(run);
        tail = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    };
}

// These domains publish data in multiple steps. Restore must take the same
// writer turn as normal edits so it cannot replace half of a pending update.
export const withLocalMediaWrite = createWriteLock('aura-tab:local-files');
export const withQuicklinksWrite = createWriteLock('aura-tab:store');
