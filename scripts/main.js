import { AppShell } from './app-shell.js';

const appShell = new AppShell();

appShell.init().catch((error) => {
    console.error('[Aura Tab] bootstrap failed:', error);
});
