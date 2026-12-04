import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IS_SAFARI } from '../scripts/platform/target.js';
import { SYNC_DOC_KEYS } from '../scripts/platform/storage-model.js';

const mocks = vi.hoisted(() => ({
    t: vi.fn((key) => `i18n:${key}`),
    patchSyncSettings: vi.fn(async () => ({})),
    syncGet: vi.fn(async () => ({})),
    localGet: vi.fn(async () => ({})),
    localSet: vi.fn(async () => true)
}));

vi.mock('../scripts/platform/i18n.js', () => ({
    t: mocks.t,
    tOr: (key, fallback) => (key ? mocks.t(key) : fallback)
}));

vi.mock('../scripts/platform/settings-repo.js', () => ({
    patchSyncSettings: mocks.patchSyncSettings
}));

import { SettingsBuilder } from '../scripts/domains/settings/builder.js';

function mountContainer() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    return container;
}

async function flushAsync() {
    await Promise.resolve();
    await Promise.resolve();
}

function mockSyncDocs(appSettings, passthrough = {}) {
    if (!IS_SAFARI) {
        mocks.syncGet.mockResolvedValue({ ...appSettings, ...passthrough });
        return;
    }
    mocks.syncGet.mockImplementation(async (keys) => {
        const isManaged =
            keys &&
            typeof keys === 'object' &&
            !Array.isArray(keys) &&
            Reflect.has(keys, SYNC_DOC_KEYS.appSettings);
        if (!isManaged) return passthrough;
        return {
            [SYNC_DOC_KEYS.appSettings]: appSettings,
            [SYNC_DOC_KEYS.cloudConfig]: {},
            [SYNC_DOC_KEYS.quicklinksLayout]: {}
        };
    });
}

describe('settings-builder', () => {
    beforeEach(() => {
        document.body.innerHTML = '';

        mocks.t.mockReset();
        mocks.t.mockImplementation((key) => `i18n:${key}`);

        mocks.patchSyncSettings.mockReset();
        mocks.patchSyncSettings.mockResolvedValue({});

        mocks.syncGet.mockReset();
        mocks.syncGet.mockResolvedValue({});

        mocks.localGet.mockReset();
        mocks.localGet.mockResolvedValue({});

        mocks.localSet.mockReset();
        mocks.localSet.mockResolvedValue(true);
        chrome.storage.sync.get = mocks.syncGet;
        chrome.storage.local.get = mocks.localGet;
        chrome.storage.local.set = mocks.localSet;
    });

    it('render should output section rows for toggle/select/slider controls', () => {
        const container = mountContainer();
        const builder = new SettingsBuilder(container, {
            sections: [
                {
                    type: 'section',
                    titleKey: 'settingsSectionTitle',
                    rows: [
                        {
                            type: 'toggle',
                            id: 'macToggleControl',
                            labelKey: 'settingsToggle',
                            descKey: 'toggleDescription'
                        },
                        {
                            type: 'select',
                            id: 'macSelectControl',
                            labelKey: 'settingsSelect',
                            options: [
                                { value: 'grid', labelKey: 'settingsOptionGrid' },
                                { value: 'list', labelKey: 'settingsOptionList' }
                            ]
                        },
                        {
                            type: 'slider',
                            id: 'macSliderControl',
                            labelKey: 'settingsSlider',
                            min: 0,
                            max: 100,
                            step: 10,
                            defaultValue: 30,
                            valueId: 'macSliderValue',
                            formatValue: (value) => `${value}%`
                        }
                    ]
                }
            ]
        });

        builder.render();

        expect(container.querySelector('.mac-settings-section-title')?.textContent).toBe('i18n:settingsSectionTitle');
        const toggle = container.querySelector('#macToggleControl');
        expect(Array.from(toggle.labels, label => label.textContent.trim())).toContain('i18n:settingsToggle');
        expect(document.getElementById(toggle.getAttribute('aria-describedby'))?.textContent).toBe('i18n:toggleDescription');

        const select = container.querySelector('#macSelectControl');
        expect(select).toBeTruthy();
        expect(Array.from(select.options).map((option) => option.value)).toEqual(['grid', 'list']);

        const slider = container.querySelector('#macSliderControl');
        expect(slider).toBeTruthy();
        expect(container.querySelector('#macSliderValue')?.textContent).toBe('30%');
    });

    it('load should read values from sync/local storage and apply control state', async () => {
        mockSyncDocs(
            { showSeconds: false },
            {
                layoutMode: 'list',
                magnifyScale: 40
            }
        );
        mocks.localGet.mockResolvedValue({
            dismissOutside: true
        });

        const container = mountContainer();
        const builder = new SettingsBuilder(container, {
            sections: [
                {
                    type: 'section',
                    rows: [
                        {
                            type: 'toggle',
                            id: 'showSeconds',
                            storageKey: 'showSeconds',
                            defaultValue: true
                        },
                        {
                            type: 'toggle',
                            id: 'dismissOutside',
                            storageKey: 'dismissOutside',
                            storageArea: 'local',
                            defaultValue: false
                        },
                        {
                            type: 'select',
                            id: 'layoutMode',
                            storageKey: 'layoutMode',
                            defaultValue: 'grid',
                            options: [
                                { value: 'grid', label: 'Grid' },
                                { value: 'list', label: 'List' }
                            ]
                        },
                        {
                            type: 'slider',
                            id: 'magnifyScale',
                            storageKey: 'magnifyScale',
                            defaultValue: 20,
                            min: 0,
                            max: 100,
                            step: 5,
                            fillId: 'magnifyScaleFill',
                            valueId: 'magnifyScaleValue',
                            formatValue: (value) => `${value}%`
                        }
                    ]
                }
            ]
        });

        await builder.init();

        if (IS_SAFARI) {
            expect(mocks.syncGet).toHaveBeenCalledTimes(2);
        } else {
            expect(mocks.syncGet).toHaveBeenCalledWith({
                showSeconds: true,
                layoutMode: 'grid',
                magnifyScale: 20
            });
        }
        expect(mocks.localGet).toHaveBeenCalledWith({
            dismissOutside: false
        });

        expect(builder.getById('showSeconds')?.checked).toBe(false);
        expect(builder.getById('dismissOutside')?.checked).toBe(true);
        expect(builder.getById('layoutMode')?.value).toBe('list');

        const slider = builder.getById('magnifyScale');
        const sliderValue = builder.getById('magnifyScaleValue');
        const sliderFill = builder.getById('magnifyScaleFill');

        expect(slider?.value).toBe('40');
        expect(slider?.style.getPropertyValue('--mac-slider-percent')).toBe('40%');
        expect(sliderValue?.textContent).toBe('40%');
        expect(sliderFill?.style.width).toBe('40%');
    });

    it('change should persist sync/local values via settings-repo or chrome.storage', async () => {
        mockSyncDocs({ showSeconds: false });
        mocks.localGet.mockResolvedValue({
            localMode: 'grid'
        });

        const container = mountContainer();
        const builder = new SettingsBuilder(container, {
            sections: [
                {
                    type: 'section',
                    rows: [
                        {
                            type: 'toggle',
                            id: 'showSeconds',
                            storageKey: 'showSeconds',
                            defaultValue: false
                        },
                        {
                            type: 'select',
                            id: 'localMode',
                            storageKey: 'localMode',
                            storageArea: 'local',
                            defaultValue: 'grid',
                            options: [
                                { value: 'grid', label: 'Grid' },
                                { value: 'compact', label: 'Compact' }
                            ]
                        }
                    ]
                }
            ]
        });

        await builder.init();

        const showSeconds = builder.getById('showSeconds');
        const localMode = builder.getById('localMode');

        showSeconds.checked = true;
        showSeconds.dispatchEvent(new Event('change'));

        localMode.value = 'compact';
        localMode.dispatchEvent(new Event('change'));

        await flushAsync();

        expect(mocks.patchSyncSettings).toHaveBeenCalledTimes(1);
        expect(mocks.patchSyncSettings).toHaveBeenCalledWith({ showSeconds: true });

        expect(mocks.localSet).toHaveBeenCalledTimes(1);
        expect(mocks.localSet).toHaveBeenCalledWith({ localMode: 'compact' });
    });

    it('restores the enabled toggle when saving an opt-out fails', async () => {
        const key = 'searchOnlineSuggestionsEnabled';
        mocks.localGet.mockResolvedValue({ [key]: true });
        mocks.localSet.mockRejectedValueOnce(new Error('storage write failed'));
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        const builder = new SettingsBuilder(mountContainer(), {
            sections: [{
                type: 'section',
                rows: [{ type: 'toggle', id: 'suggestions', storageArea: 'local', storageKey: key, defaultValue: false }]
            }]
        });
        try {
            await builder.init();
            const toggle = builder.getById('suggestions');
            expect(toggle.checked).toBe(true);
            toggle.click();
            await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
            expect(mocks.localSet).toHaveBeenCalledWith({ [key]: false });
            expect(toggle.checked).toBe(true);
        } finally {
            consoleError.mockRestore();
            builder.dispose();
        }
    });

    it('keeps the latest toggle choice when the first of three writes fails', async () => {
        const builder = new SettingsBuilder(mountContainer(), {
            sections: [{
                type: 'section',
                rows: [{ type: 'toggle', id: 'consent', storageArea: 'local', storageKey: 'consent', defaultValue: false }]
            }]
        });
        let releaseLaterWrites;
        const laterWrites = new Promise(resolve => { releaseLaterWrites = resolve; });
        mocks.localSet.mockImplementation(() => laterWrites);
        let rejectFirst;
        mocks.localSet.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await builder.init();
            const toggle = builder.getById('consent');
            toggle.click();
            await vi.waitFor(() => expect(rejectFirst).toBeTypeOf('function'));
            toggle.click();
            toggle.click();
            await flushAsync();
            rejectFirst(new Error('write failed'));
            await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
            releaseLaterWrites();
            await vi.waitFor(() => expect(builder.state.storage.local.consent).toBe(true));
            expect(mocks.localSet.mock.calls.map(([patch]) => patch.consent)).toEqual([true, false, true]);
            expect(toggle.checked).toBe(true);
        } finally {
            releaseLaterWrites();
            consoleError.mockRestore();
            builder.dispose();
        }
    });

    it('cannot change the protected consent toggle before its saved value loads', async () => {
        let finishRead;
        mocks.localGet.mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
        const builder = new SettingsBuilder(mountContainer(), {
            sections: [{
                type: 'section',
                rows: [{ type: 'toggle', id: 'consent', storageArea: 'local', storageKey: 'consent', disableUntilLoaded: true }]
            }]
        });
        const ready = builder.init();
        const toggle = builder.getById('consent');
        toggle.click();
        finishRead({ consent: false });
        await ready;
        expect(mocks.localSet).not.toHaveBeenCalled();
        expect(toggle.checked).toBe(false);
        expect(toggle.disabled).toBe(false);
    });

    it.each(['sync', 'local', 'row.read'])(
        'keeps unrelated toggles usable after a %s read failure',
        async (failure) => {
            mockSyncDocs({ showSeconds: true });
            mocks.localGet.mockResolvedValue({ consent: true });
            const error = new Error('read failed');
            if (failure === 'sync') mocks.syncGet.mockRejectedValue(error);
            if (failure === 'local') mocks.localGet.mockRejectedValue(error);
            const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
            const builder = new SettingsBuilder(mountContainer(), {
                sections: [{
                    type: 'section',
                    rows: [
                        { type: 'toggle', id: 'custom', read: () => {
                            if (failure === 'row.read') throw error;
                            return false;
                        } },
                        { type: 'toggle', id: 'clock', storageKey: 'showSeconds' },
                        { type: 'toggle', id: 'consent', storageArea: 'local', storageKey: 'consent', disableUntilLoaded: true }
                    ]
                }]
            });
            try {
                const ready = builder.init();
                const clock = builder.getById('clock');
                const consent = builder.getById('consent');
                const clockInitiallyDisabled = clock.disabled;
                await ready;
                expect(clockInitiallyDisabled).toBe(false);
                expect(clock.disabled).toBe(false);
                expect(consent.disabled).toBe(failure === 'local');
                if (failure !== 'sync') {
                    expect(clock.checked).toBe(true);
                    clock.click();
                    await vi.waitFor(() => expect(mocks.patchSyncSettings).toHaveBeenCalledWith({ showSeconds: false }));
                }
                if (failure !== 'local') {
                    expect(consent.checked).toBe(true);
                    consent.click();
                    await vi.waitFor(() => expect(mocks.localSet).toHaveBeenCalledWith({ consent: false }));
                } else {
                    consent.click();
                    expect(mocks.localSet).not.toHaveBeenCalled();
                }
            } finally {
                consoleError.mockRestore();
                builder.dispose();
            }
        }
    );

    it('slider input should update percent/value UI and change should persist value', async () => {
        mocks.syncGet.mockResolvedValue({
            zoomScale: 100
        });

        const container = mountContainer();
        const builder = new SettingsBuilder(container, {
            sections: [
                {
                    type: 'section',
                    rows: [
                        {
                            type: 'slider',
                            id: 'zoomScale',
                            storageKey: 'zoomScale',
                            defaultValue: 75,
                            min: 50,
                            max: 150,
                            step: 5,
                            fillId: 'zoomScaleFill',
                            valueId: 'zoomScaleValue',
                            formatValue: (value) => `${value}px`
                        }
                    ]
                }
            ]
        });

        await builder.init();

        const slider = builder.getById('zoomScale');
        const sliderValue = builder.getById('zoomScaleValue');
        const sliderFill = builder.getById('zoomScaleFill');

        expect(slider?.style.getPropertyValue('--mac-slider-percent')).toBe('50%');
        expect(sliderValue?.textContent).toBe('100px');
        expect(sliderFill?.style.width).toBe('50%');

        slider.value = '140';
        slider.dispatchEvent(new Event('input'));

        expect(slider?.style.getPropertyValue('--mac-slider-percent')).toBe('90%');
        expect(sliderValue?.textContent).toBe('140px');
        expect(sliderFill?.style.width).toBe('90%');

        slider.dispatchEvent(new Event('change'));
        await flushAsync();

        expect(mocks.patchSyncSettings).toHaveBeenCalledTimes(1);
        expect(mocks.patchSyncSettings).toHaveBeenCalledWith({ zoomScale: 140 });
    });
});
