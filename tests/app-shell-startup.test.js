import { expect, it, vi } from 'vitest';

const boot = vi.hoisted(() => ({
    theme: vi.fn(async () => ({})),
    language: vi.fn(),
    translate: vi.fn(),
    background: vi.fn(async () => {}),
    layout: vi.fn(),
    clock: vi.fn(),
    search: vi.fn()
}));

vi.mock('../scripts/platform/i18n.js', () => ({
    initLanguage: boot.language,
    initHtmlI18n: boot.translate
}));
vi.mock('../scripts/platform/settings-contract.js', () => ({ getSyncSettings: boot.theme }));
vi.mock('../scripts/domains/backgrounds/controller.js', () => ({
    initBackgroundSystem: boot.background,
    backgroundSystem: {}
}));
vi.mock('../scripts/domains/layout.js', () => ({ initLayout: boot.layout }));
vi.mock('../scripts/domains/clock.js', () => ({ initClock: boot.clock }));
vi.mock('../scripts/domains/search.js', () => ({ initSearch: boot.search }));
vi.mock('../scripts/domains/quicklinks/index.js', () => ({ initQuickLinks: vi.fn() }));
vi.mock('../scripts/domains/backgrounds/library-store.js', () => ({
    libraryStore: { init: vi.fn(async () => {}) }
}));
vi.mock('../scripts/domains/changelog/index.js', () => ({ initChangelog: vi.fn() }));

import { AppShell } from '../scripts/app-shell.js';

it('waits for localization before background startup can show user-facing errors', async () => {
    let finishLanguage;
    boot.language.mockImplementation(
        () =>
            new Promise((resolve) => {
                finishLanguage = resolve;
            })
    );
    const startup = new AppShell().init();
    await vi.waitFor(() => expect(boot.language).toHaveBeenCalled());
    const startedBeforeLanguage = boot.background.mock.calls.length;
    finishLanguage();
    await startup;

    expect(startedBeforeLanguage).toBe(0);
    expect(boot.background).toHaveBeenCalledTimes(1);
});

it('applies translated labels before the background can uncover the page with theme storage pending', async () => {
    vi.clearAllMocks();
    let finishTheme;
    boot.theme.mockImplementationOnce(() => new Promise(resolve => { finishTheme = resolve; }));
    boot.language.mockResolvedValueOnce(undefined);
    const startup = new AppShell().init();
    try {
        await vi.waitFor(() => expect(boot.background).toHaveBeenCalledTimes(1));
        expect(boot.translate).toHaveBeenCalledBefore(boot.background);
    } finally {
        finishTheme({});
        await startup;
    }
});
