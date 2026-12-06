import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStorageData, setStorageData } from './setup.js';

vi.mock('../scripts/domains/changelog/view.js', () => ({
    mount: vi.fn(),
    hide: vi.fn(),
    isVisible: vi.fn(() => false),
    updateContent: vi.fn()
}));

vi.mock('../scripts/domains/settings/window.js', () => ({
    // The settings window is created lazily through initMacSettings().
    initMacSettings: vi.fn(() => ({
        open: vi.fn()
    }))
}));

const DATA = {
    '3.0': {
        en: ['A', 'B'],
        zh_CN: ['A', 'B'],
        moreUrl: ''
    }
};

async function initChangelog({ version = '3.0', locale = 'en', payload = DATA } = {}) {
    global.chrome.runtime.getManifest = vi.fn(() => ({ version }));
    global.chrome.i18n.getUILanguage = vi.fn(() => locale);
    global.fetch = vi.fn(async () => ({
        ok: true,
        json: async () => payload
    }));

    const changelog = await import('../scripts/domains/changelog/index.js');
    const view = await import('../scripts/domains/changelog/view.js');
    await changelog.initChangelog();
    return { changelog, view };
}

describe('changelog', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        document.documentElement.removeAttribute('lang');
    });

    it('selects zh_CN items when ui language is zh-CN', async () => {
        const { view } = await initChangelog({ locale: 'zh-CN' });
        const args = view.mount.mock.calls[0][0];
        expect(args.items).toEqual(['A', 'B']);
        expect(args.title).toBeUndefined();
        expect(global.chrome.i18n.getMessage).not.toHaveBeenCalledWith('changelog_title');
    });

    it('falls back to en when locale unavailable', async () => {
        const { view } = await initChangelog({ locale: 'fr' });
        const args = view.mount.mock.calls[0][0];
        expect(args.items).toEqual(['A', 'B']);
    });

    it('mounts when showChangelog message is received', async () => {
        const listeners = [];
        global.chrome.runtime.onMessage.addListener = vi.fn((fn) => listeners.push(fn));

        const { view } = await initChangelog({ version: '3.1' });
        expect(view.mount).not.toHaveBeenCalled();
        expect(listeners[0]({ type: 'showChangelog', version: '3.0' })).toBe(false);

        await vi.waitFor(() => expect(view.mount).toHaveBeenCalledTimes(1));
        const args = view.mount.mock.calls[0][0];
        expect(args.version).toBe('3.0');
        expect(args.title).toBeUndefined();
        expect(global.chrome.i18n.getMessage).not.toHaveBeenCalledWith('changelog_title');
    });

    it('close should persist lastSeenVersion', async () => {
        const { view } = await initChangelog({
            payload: { '3.0': { en: ['a'] } }
        });
        const args = view.mount.mock.calls[0][0];
        await args.onClose();
        expect(getStorageData('local')['changelog:lastSeenVersion']).toBe('3.0');
    });

    it('should not mount when current version is already seen', async () => {
        setStorageData({ 'changelog:lastSeenVersion': '3.0' }, 'local');
        const view = await import('../scripts/domains/changelog/view.js');
        await initChangelog({ payload: { '3.0': { en: ['a'] } } });
        expect(view.mount).not.toHaveBeenCalled();
    });

    it('runtime message should not remount seen version', async () => {
        const listeners = [];
        global.chrome.runtime.onMessage.addListener = vi.fn((fn) => listeners.push(fn));
        setStorageData({ 'changelog:lastSeenVersion': '3.0' }, 'local');

        const { view } = await initChangelog({ payload: {} });
        await listeners[0]({ type: 'showChangelog', version: '3.0' });
        expect(view.mount).not.toHaveBeenCalled();
    });

    it('retries loading release notes after a transient failed response', async () => {
        global.chrome.runtime.getManifest = vi.fn(() => ({ version: '3.0' }));
        const listeners = [];
        global.chrome.runtime.onMessage.addListener = vi.fn((fn) => listeners.push(fn));
        const fetch = vi
            .fn()
            .mockResolvedValueOnce({ ok: false, status: 503 })
            .mockResolvedValueOnce({ ok: true, json: async () => DATA });
        global.fetch = fetch;
        const { initChangelog } = await import('../scripts/domains/changelog/index.js');
        const view = await import('../scripts/domains/changelog/view.js');

        await initChangelog();
        expect(view.mount).not.toHaveBeenCalled();
        listeners[0]({ type: 'showChangelog', version: '3.0' });
        await vi.waitFor(() => expect(view.mount).toHaveBeenCalledTimes(1));
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(view.mount).toHaveBeenLastCalledWith(expect.objectContaining({ items: ['A', 'B'] }));
    });

    it('picks the current language when a delayed changelog becomes ready', async () => {
        global.chrome.runtime.getManifest = vi.fn(() => ({ version: '3.0' }));
        document.documentElement.lang = 'en';
        let respond;
        global.fetch = vi.fn(
            () =>
                new Promise((resolve) => {
                    respond = resolve;
                })
        );
        const { initChangelog } = await import('../scripts/domains/changelog/index.js');
        const view = await import('../scripts/domains/changelog/view.js');
        const startup = initChangelog();
        await vi.waitFor(() => expect(respond).toBeTypeOf('function'));
        document.documentElement.lang = 'zh-CN';
        respond({ ok: true, json: async () => ({ '3.0': { en: ['English'], zh_CN: ['中文'] } }) });
        await startup;
        expect(view.mount).toHaveBeenLastCalledWith(expect.objectContaining({ items: ['中文'] }));
    });

    it('mounts only once when startup and the worker request the same release notes', async () => {
        global.chrome.runtime.getManifest = vi.fn(() => ({ version: '3.0' }));
        const listeners = [];
        global.chrome.runtime.onMessage.addListener = vi.fn((fn) => listeners.push(fn));
        let respond;
        global.fetch = vi.fn(
            () =>
                new Promise((resolve) => {
                    respond = resolve;
                })
        );
        const { initChangelog } = await import('../scripts/domains/changelog/index.js');
        const view = await import('../scripts/domains/changelog/view.js');
        const startup = initChangelog();
        await vi.waitFor(() => expect(respond).toBeTypeOf('function'));
        listeners[0]({ type: 'showChangelog', version: '3.0' });
        respond({ ok: true, json: async () => DATA });
        await startup;
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(view.mount).toHaveBeenCalledTimes(1);
    });

    it('learn more opens mac settings', async () => {
        const { view } = await initChangelog({
            payload: { '3.0': { en: ['a'] } }
        });
        const settings = await import('../scripts/domains/settings/window.js');
        const args = view.mount.mock.calls[0][0];
        await args.onMore();
        expect(settings.initMacSettings).toHaveBeenCalledTimes(1);
        expect(settings.initMacSettings.mock.results[0].value.open).toHaveBeenCalled();
    });
});
