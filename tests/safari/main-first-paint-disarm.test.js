import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../scripts/domains/backgrounds/controller.js', () => ({
    backgroundSystem: {},
    initBackgroundSystem: vi.fn(async () => {})
}));

vi.mock('../../scripts/domains/layout.js', () => ({
    initLayout: vi.fn()
}));

vi.mock('../../scripts/domains/clock.js', () => ({
    initClock: vi.fn()
}));

vi.mock('../../scripts/domains/search.js', () => ({
    initSearch: vi.fn()
}));

vi.mock('../../scripts/domains/quicklinks/index.js', () => ({
    initQuickLinks: vi.fn(async () => {})
}));

vi.mock('../../scripts/platform/i18n.js', () => ({
    initHtmlI18n: vi.fn(),
    initLanguage: vi.fn(async () => {})
}));

vi.mock('../../scripts/domains/settings/window.js', () => ({
    initMacSettings: vi.fn(() => ({ toggle: vi.fn() }))
}));

vi.mock('../../scripts/domains/backgrounds/library-store.js', () => ({
    libraryStore: {
        init: vi.fn(async () => {})
    }
}));

vi.mock('../../scripts/domains/changelog/index.js', () => ({
    initChangelog: vi.fn(async () => {})
}));

describe('main first paint disarm timing', () => {
    let originalRaf;
    let rafQueue;

    const flushRafFrame = () => {
        const frameQueue = [...rafQueue];
        rafQueue.length = 0;
        frameQueue.forEach((cb) => cb(0));
    };

    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        rafQueue = [];
        originalRaf = globalThis.requestAnimationFrame;
        globalThis.requestAnimationFrame = vi.fn((cb) => {
            rafQueue.push(cb);
            return rafQueue.length;
        });

        globalThis.__AURA_FIRST_PAINT__ = {
            armFirstPaint: vi.fn(),
            disarmFirstPaint: vi.fn()
        };
    });

    afterEach(() => {
        delete globalThis.__AURA_FIRST_PAINT__;
        if (originalRaf) {
            globalThis.requestAnimationFrame = originalRaf;
        } else {
            delete globalThis.requestAnimationFrame;
        }
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    it('should disarm only after one rendered frame following background apply', async () => {
        await import('../../scripts/main.js');
        await Promise.resolve();

        const api = globalThis.__AURA_FIRST_PAINT__;
        expect(api.armFirstPaint).toHaveBeenCalledTimes(1);

        window.dispatchEvent(new CustomEvent('background:applied'));
        expect(api.disarmFirstPaint).not.toHaveBeenCalled();

        flushRafFrame();
        expect(api.disarmFirstPaint).not.toHaveBeenCalled();

        flushRafFrame();
        expect(api.disarmFirstPaint).toHaveBeenCalledTimes(1);
    });

    it('keeps the settings entry available when quicklinks init fails', async () => {
        document.body.innerHTML = '<button id="settingsBtn" type="button"></button>';
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
            const { initQuickLinks } = await import('../../scripts/domains/quicklinks/index.js');
            initQuickLinks.mockRejectedValueOnce(new Error('quicklinks failed'));

            const { AppShell } = await import('../../scripts/app-shell.js');
            const appShell = new AppShell();
            await appShell.init();

            await vi.advanceTimersByTimeAsync(0);
            await Promise.resolve();

            const { initMacSettings } = await import('../../scripts/domains/settings/window.js');
            // The settings window is loaded on first use, not at startup.
            expect(initMacSettings).not.toHaveBeenCalled();

            document.getElementById('settingsBtn').click();
            await vi.advanceTimersByTimeAsync(0);
            await Promise.resolve();

            expect(initMacSettings).toHaveBeenCalledTimes(1);
            const macWindow = initMacSettings.mock.results[0].value;
            expect(macWindow.toggle).toHaveBeenCalledTimes(1);
            expect(consoleError).toHaveBeenCalledWith(
                '[Aura Tab] quicklinks init failed:',
                expect.any(Error)
            );
        } finally {
            consoleError.mockRestore();
        }
    });
});
