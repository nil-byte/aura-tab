import('./background-worker.js').catch((error) => {
    console.error('[Aura Tab] failed to bootstrap background worker:', error);
});
