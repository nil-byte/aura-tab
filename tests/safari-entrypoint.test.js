import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_REFRESH_REQUEST_KEY } from '../scripts/domains/backgrounds/refresh-request.js';
import { SYNC_DOC_KEYS, getDefaultSyncDocs } from '../scripts/platform/storage-model.js';

const mocks = vi.hoisted(() => ({
    syncGet: vi.fn(),
    syncSet: vi.fn(async () => {}),
    localSet: vi.fn(async () => {}),
    tabsCreate: vi.fn(async () => {})
}));

async function loadWorker() {
    vi.resetModules();

    const listeners = {
        onActionClicked: null,
        onAlarm: null
    };

    global.chrome = {
        storage: {
            sync: {
                get: mocks.syncGet,
                set: mocks.syncSet
            },
            local: {
                get: vi.fn(async () => ({})),
                set: mocks.localSet,
                remove: vi.fn(async () => {})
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
                addListener: vi.fn((fn) => {
                    listeners.onAlarm = fn;
                })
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
        mocks.localSet.mockReset();
        mocks.localSet.mockResolvedValue(undefined);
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

    it('does not request tabs permission when only creating the extension new tab', () => {
        const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));

        expect(manifest.permissions).toEqual([
            'storage',
            'unlimitedStorage',
            'alarms'
        ]);
        expect(manifest.permissions).not.toContain('tabs');
        expect(manifest.permissions).not.toContain('nativeMessaging');
        expect(manifest.content_scripts).toBeUndefined();
        expect(manifest.web_accessible_resources).toBeUndefined();
        expect(manifest.host_permissions).toEqual(['https://*/*', 'http://*/*']);
        expect(manifest.content_security_policy.extension_pages).toContain('http:');
    });

    it('keeps network client entitlement only on the WKWebView container app', () => {
        const appEntitlements = fs.readFileSync(
            'safari/AuraTabSafari/Aura Tab/Aura Tab/Aura Tab.entitlements',
            'utf8'
        );
        const extensionEntitlements = fs.readFileSync(
            'safari/AuraTabSafari/Aura Tab/Aura Tab Extension/Aura Tab Extension.entitlements',
            'utf8'
        );
        const project = fs.readFileSync(
            'safari/AuraTabSafari/Aura Tab/Aura Tab.xcodeproj/project.pbxproj',
            'utf8'
        );

        expect(appEntitlements).toContain('com.apple.security.network.client');
        expect(extensionEntitlements).not.toContain('com.apple.security.network.client');
        expect(extensionEntitlements).not.toContain('com.apple.security.files.user-selected.read-only');
        const extensionBuildSettings = project.match(
            /CODE_SIGN_ENTITLEMENTS = "Aura Tab Extension\/Aura Tab Extension\.entitlements";[\s\S]*?SWIFT_VERSION = 5\.0;/g
        );
        const appBuildSettings = project.match(
            /CODE_SIGN_ENTITLEMENTS = "Aura Tab\/Aura Tab\.entitlements";[\s\S]*?SWIFT_VERSION = 5\.0;/g
        );

        expect(extensionBuildSettings).toHaveLength(2);
        expect(appBuildSettings).toHaveLength(2);
        expect(extensionBuildSettings.every((block) =>
            !block.includes('ENABLE_OUTGOING_NETWORK_CONNECTIONS = YES;')
        )).toBe(true);
        expect(appBuildSettings.every((block) =>
            block.includes('ENABLE_OUTGOING_NETWORK_CONNECTIONS = YES;')
        )).toBe(true);
        expect(project).not.toContain('ENABLE_USER_SELECTED_FILES = readonly;');
    });

    it('persists alarm refresh requests instead of broadcasting to live tabs', async () => {
        const defaults = getDefaultSyncDocs();
        mocks.syncGet.mockImplementation(async (request) => ({
            ...request,
            [SYNC_DOC_KEYS.appSettings]: {
                ...defaults[SYNC_DOC_KEYS.appSettings],
                backgroundSettings: {
                    type: 'unsplash',
                    frequency: 'hour',
                    texture: { type: 'none' }
                }
            },
            [SYNC_DOC_KEYS.cloudConfig]: defaults[SYNC_DOC_KEYS.cloudConfig]
        }));
        const listeners = await loadWorker();

        expect(typeof listeners.onAlarm).toBe('function');

        await listeners.onAlarm({ name: 'refreshBackground' });

        expect(mocks.localSet).toHaveBeenCalledWith({
            [BACKGROUND_REFRESH_REQUEST_KEY]: expect.objectContaining({
                id: expect.any(String),
                reason: 'alarm',
                createdAt: expect.any(Number)
            })
        });
        expect(global.chrome.runtime.sendMessage).not.toHaveBeenCalled();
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
