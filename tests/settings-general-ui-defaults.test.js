import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    SYNC_SETTINGS_DEFAULTS,
    createBackgroundSettingsDefaults
} from '../scripts/platform/settings-contract.js';

const mocks = vi.hoisted(() => ({
    createSettingsBuilder: vi.fn()
}));

vi.mock('../scripts/domains/settings/builder.js', () => ({
    createSettingsBuilder: mocks.createSettingsBuilder
}));

import { registerGeneralContent } from '../scripts/domains/settings/content-core.js';

function createWindowStub() {
    const renderers = new Map();
    return {
        registerContentRenderer: vi.fn((key, renderer) => {
            renderers.set(key, renderer);
        }),
        getRenderer(key) {
            return renderers.get(key);
        }
    };
}

function getRowById(rows, id) {
    return rows.find((row) => row?.id === id);
}

describe('settings-general-ui-defaults', () => {
    beforeEach(() => {
        mocks.createSettingsBuilder.mockReset();
        mocks.createSettingsBuilder.mockImplementation(() => ({
            init: vi.fn(async () => {}),
            getById: vi.fn(() => null)
        }));
    });

    it('propagates unexpected initialization failures to the window renderer', async () => {
        const win = createWindowStub();
        mocks.createSettingsBuilder.mockReturnValueOnce({
            init: vi.fn().mockRejectedValue(new Error('initialization failed'))
        });
        registerGeneralContent(win);
        await expect(win.getRenderer('general')(document.createElement('div')))
            .rejects.toThrow('initialization failed');
    });

    it('general page controls should declare contract defaults explicitly', async () => {
        const win = createWindowStub();
        const container = document.createElement('div');
        const bgDefaults = createBackgroundSettingsDefaults();

        registerGeneralContent(win);
        const renderer = win.getRenderer('general');
        expect(typeof renderer).toBe('function');

        await renderer(container);

        expect(mocks.createSettingsBuilder).toHaveBeenCalledTimes(1);

        const [, config] = mocks.createSettingsBuilder.mock.calls[0];
        const sectionTitles = config.sections.map((section) => section.titleKey);
        const rows = config.sections.flatMap((section) => section.rows || []);

        expect(sectionTitles).toEqual([
            'settingsLanguageSection',
            'settingsUiSection',
            'settingsBehaviorSection',
            'settingsLaunchpadDensity'
        ]);
        expect(getRowById(rows, 'macShowSeconds')?.defaultValue).toBe(
            SYNC_SETTINGS_DEFAULTS.showSeconds
        );
        expect(getRowById(rows, 'macSearchOpenNewTab')?.defaultValue).toBe(
            SYNC_SETTINGS_DEFAULTS.searchOpenInNewTab
        );
        const consent = getRowById(rows, 'macSearchOnlineSuggestions');
        expect(consent.storageArea).toBe('local');
        expect(consent.defaultValue).toBe('off');
        expect(consent.options.map(option => option.value)).toEqual(['off', 'duckduckgo', 'google']);
        expect(rows.filter(row => row.disableUntilLoaded)).toEqual([consent]);
        for (const stored of [false, 'false', 'true', 1, null]) expect(consent.toInput(stored)).toBe('off');
        expect(consent.toInput(true)).toBe('duckduckgo');
        expect(consent.toInput('google')).toBe('google');
        expect(consent.fromInput('duckduckgo')).toBe(true);
        expect(consent.fromInput('google')).toBe('google');
        expect(consent.fromInput('off')).toBe(false);
        expect(getRowById(rows, 'macShowRefreshBtn')?.defaultValue).toBe(
            bgDefaults.showRefreshButton
        );
        expect(getRowById(rows, 'macShowSettingsBtn')?.defaultValue).toBe(
            SYNC_SETTINGS_DEFAULTS.showSettingsBtn
        );
        expect(getRowById(rows, 'macShowSearchBtn')?.defaultValue).toBe(
            SYNC_SETTINGS_DEFAULTS.showSearchBtn
        );
        expect(getRowById(rows, 'macShowPhotoInfo')?.defaultValue).toBe(bgDefaults.showPhotoInfo);
        expect(getRowById(rows, 'macLaunchpadShowNames')?.defaultValue).toBe(
            SYNC_SETTINGS_DEFAULTS.launchpadShowNames
        );
        expect(getRowById(rows, 'macCloseSettingsOnOutsideClick')?.defaultValue).toBe(
            SYNC_SETTINGS_DEFAULTS.macSettingsDismissOnOutsideClick
        );
        expect(rows.some((row) => row.controlHtml?.includes('macGridCols'))).toBe(true);
        expect(rows.some((row) => row.controlHtml?.includes('macGridRows'))).toBe(true);

        const launchpadDensitySection = config.sections.find(
            (section) => section.titleKey === 'settingsLaunchpadDensity'
        );
        const launchpadDensityRows = launchpadDensitySection?.rows || [];
        expect(launchpadDensityRows).toHaveLength(2);
        expect(launchpadDensityRows.some((row) => row.controlHtml?.includes('macGridCols'))).toBe(
            true
        );
        expect(launchpadDensityRows.some((row) => row.controlHtml?.includes('macGridRows'))).toBe(
            true
        );
    });
});
