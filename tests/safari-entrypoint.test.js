import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    syncGet: vi.fn(),
    syncSet: vi.fn(async () => {}),
    tabsCreate: vi.fn(async () => {})
}));

async function loadWorker() {
    vi.resetModules();

    const listeners = {
        onActionClicked: null
    };

    global.chrome = {
        storage: {
            sync: {
                get: mocks.syncGet,
                set: mocks.syncSet
            },
            onChanged: {
                addListener: vi.fn()
            }
        },
        runtime: {
            onInstalled: {
                addListener: vi.fn()
            },
            onStartup: {
                addListener: vi.fn()
            },
            onMessage: {
                addListener: vi.fn(),
                removeListener: vi.fn()
            },
            getManifest: vi.fn(() => ({ version: '3.0.0' })),
            getURL: vi.fn((path) => `safari-web-extension://mock-extension/${path}`),
            sendMessage: vi.fn(async () => {})
        },
        alarms: {
            clear: vi.fn(async () => true),
            create: vi.fn(),
            onAlarm: {
                addListener: vi.fn()
            }
        },
        tabs: {
            create: mocks.tabsCreate
        },
        action: {
            setIcon: vi.fn(),
            onClicked: {
                addListener: vi.fn((fn) => {
                    listeners.onActionClicked = fn;
                }),
                removeListener: vi.fn()
            }
        },
        i18n: {
            getMessage: vi.fn((key) => key),
            getUILanguage: vi.fn(() => 'en')
        }
    };
    global.browser = global.chrome;

    await import('../background-worker.js');
    return listeners;
}

describe('Safari entrypoint', () => {
    beforeEach(() => {
        mocks.syncGet.mockReset();
        mocks.syncGet.mockResolvedValue({ backgroundSettings: undefined });
        mocks.syncSet.mockReset();
        mocks.syncSet.mockResolvedValue(undefined);
        mocks.tabsCreate.mockReset();
        mocks.tabsCreate.mockResolvedValue(undefined);
    });

    it('opens newtab.html from the toolbar action', async () => {
        const listeners = await loadWorker();

        expect(typeof listeners.onActionClicked).toBe('function');

        await listeners.onActionClicked();

        expect(mocks.tabsCreate).toHaveBeenCalledWith({
            url: 'safari-web-extension://mock-extension/newtab.html',
            active: true
        });
    });

    it('loads the module background worker directly from packaged manifest resources', () => {
        const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
        const packageScript = fs.readFileSync('scripts/build_safari.sh', 'utf8');

        expect(manifest.background).toMatchObject({
            scripts: ['background-worker.js'],
            type: 'module'
        });
        expect(packageScript).not.toContain('background-entry.js');
    });

    it('does not ship temporary Safari cold-start debug markers', () => {
        const backgroundWorker = fs.readFileSync('background-worker.js', 'utf8');
        const appShell = fs.readFileSync('scripts/app-shell.js', 'utf8');
        const viewController = fs.readFileSync(
            'safari/AuraTabSafari/Aura Tab/Aura Tab/ViewController.swift',
            'utf8'
        );
        const extensionHandler = fs.readFileSync(
            'safari/AuraTabSafari/Aura Tab/Aura Tab Extension/SafariWebExtensionHandler.swift',
            'utf8'
        );

        expect(backgroundWorker).not.toContain('AuraTabDebug');
        expect(appShell).not.toContain('AuraTabDebug');
        expect(viewController).not.toContain('AuraTabDebug');
        expect(extensionHandler).not.toContain('AuraTabDebug');
    });
});
