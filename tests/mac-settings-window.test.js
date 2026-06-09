import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MacSettingsWindow } from '../scripts/domains/settings/window.js';
import { modalLayer } from '../scripts/platform/modal-layer.js';

function mountSettingsDom() {
    document.body.insertAdjacentHTML('beforeend', `
        <div class="mac-window-overlay" id="macSettingsOverlay" aria-hidden="true">
            <div class="mac-window mac-settings-window" id="macSettingsWindow"></div>
        </div>
    `);
}

function createDeferred() {
    let resolve;
    const promise = new Promise((resolver) => {
        resolve = resolver;
    });
    return { promise, resolve };
}

async function flushAsync() {
    await Promise.resolve();
    await Promise.resolve();
}

describe('MacSettingsWindow', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        modalLayer.destroy();
    });

    afterEach(() => {
        modalLayer.destroy();
    });

    it('does not let a stale async tab render overwrite the current tab', async () => {
        mountSettingsDom();
        const staleRender = createDeferred();
        const settingsWindow = new MacSettingsWindow();

        settingsWindow.registerContentRenderer('general', (container) => {
            container.innerHTML = '<div id="general-pane">General</div>';
        });
        settingsWindow.registerContentRenderer('data', async (container) => {
            await staleRender.promise;
            container.innerHTML = '<div id="stale-data-pane">Stale data</div>';
        });

        settingsWindow.open();
        settingsWindow._selectMenu('data');
        settingsWindow._selectMenu('general');

        staleRender.resolve();
        await flushAsync();

        expect(document.getElementById('general-pane')).toBeTruthy();
        expect(document.getElementById('stale-data-pane')).toBeNull();

        settingsWindow.destroy();
    });

    it('allows the current async tab render to commit', async () => {
        mountSettingsDom();
        const currentRender = createDeferred();
        const settingsWindow = new MacSettingsWindow();

        settingsWindow.registerContentRenderer('changelog', async (container) => {
            await currentRender.promise;
            container.innerHTML = '<div id="current-changelog-pane">Changelog</div>';
        });

        settingsWindow.open();
        settingsWindow._selectMenu('changelog');

        currentRender.resolve();
        await flushAsync();

        expect(document.getElementById('current-changelog-pane')).toBeTruthy();

        settingsWindow.destroy();
    });
});
