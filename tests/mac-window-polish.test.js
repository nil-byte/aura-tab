import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modalLayer, ModalLayerManager } from '../scripts/platform/modal-layer.js';
import {
    closeActivePopupMenu,
    enhancePopupSelects,
    syncPopupSelect
} from '../scripts/shared/mac-popup-select.js';

const settingsRepoMocks = vi.hoisted(() => ({
    patchBackgroundSettings: vi.fn(async () => ({})),
    patchSyncSettings: vi.fn(async () => ({}))
}));

vi.mock('../scripts/platform/settings-repo.js', () => settingsRepoMocks);

vi.mock('../scripts/domains/backgrounds/controller.js', () => ({
    backgroundSystem: {
        whenReady: vi.fn(async () => {}),
        getLocalFiles: vi.fn(async () => []),
        getSystemBackgrounds: vi.fn(() => []),
        getCurrentBackground: vi.fn(() => null)
    }
}));

function mountSettingsDom() {
    document.body.innerHTML = `
        <div class="mac-window-overlay" id="macSettingsOverlay" aria-hidden="true">
            <div class="mac-window" id="macSettingsWindow"></div>
        </div>
    `;
}

function mountPhotosDom() {
    document.body.innerHTML = `
        <div class="mac-window-overlay" id="photosOverlay" data-modal="true" role="dialog" aria-modal="true" aria-hidden="true">
            <div class="mac-window photos-window" id="photosWindow"></div>
        </div>
    `;
}

describe('macOS 27 window & control polish', () => {
    let originalRequestIdleCallback;
    let originalCancelIdleCallback;

    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        document.body.innerHTML = '';
        modalLayer.destroy();

        originalRequestIdleCallback = global.requestIdleCallback;
        originalCancelIdleCallback = global.cancelIdleCallback;

        global.IntersectionObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        global.requestIdleCallback = (cb) =>
            setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0);
        global.cancelIdleCallback = (id) => clearTimeout(id);

        chrome.runtime.getManifest = vi.fn(() => ({
            name: 'Aura Tab',
            version: '3.5.3'
        }));
    });

    afterEach(() => {
        closeActivePopupMenu({ restoreFocus: false });
        modalLayer.destroy();
        vi.useRealTimers();
        global.requestIdleCallback = originalRequestIdleCallback;
        global.cancelIdleCallback = originalCancelIdleCallback;
        document.getElementById('macPopupMenu')?.remove();
    });

    describe('mac-popup-select', () => {
        function mountSelects() {
            document.body.innerHTML = `
                <div id="selectRoot">
                    <div class="mac-select">
                        <select class="mac-select-input" id="sampleSelect">
                            <option value="alpha" selected>Alpha</option>
                            <option value="beta">Beta</option>
                            <option value="gamma">Gamma</option>
                        </select>
                    </div>
                    <div class="mac-select mac-select--segmented">
                        <select class="mac-select-input" id="segmentedSelect">
                            <option value="left" selected>Left</option>
                            <option value="right">Right</option>
                        </select>
                    </div>
                </div>
            `;
            enhancePopupSelects(document.getElementById('selectRoot'));
            return {
                select: /** @type {HTMLSelectElement} */ (document.getElementById('sampleSelect')),
                segmented: /** @type {HTMLSelectElement} */ (
                    document.getElementById('segmentedSelect')
                )
            };
        }

        it('enhances standard .mac-select and skips .mac-select--segmented', () => {
            const { select, segmented } = mountSelects();
            const wrapper = select.closest('.mac-select');
            const trigger = wrapper?.querySelector('.mac-popup-trigger');

            expect(wrapper?.classList.contains('mac-select--enhanced')).toBe(true);
            expect(trigger?.querySelector('.mac-popup-trigger-label')?.textContent).toBe('Alpha');
            expect(select.tabIndex).toBe(-1);
            expect(select.getAttribute('aria-hidden')).toBe('true');

            const segWrapper = segmented.closest('.mac-select');
            expect(segWrapper?.classList.contains('mac-select--enhanced')).toBe(false);
            expect(segWrapper?.querySelector('.mac-popup-trigger')).toBeNull();
        });

        it('opens floating menu, selects option, dispatches change, and restores focus', () => {
            const { select } = mountSelects();
            const trigger = /** @type {HTMLButtonElement} */ (
                select.closest('.mac-select')?.querySelector('.mac-popup-trigger')
            );
            const onChange = vi.fn();
            select.addEventListener('change', onChange);

            trigger.click();

            const menu = document.getElementById('macPopupMenu');
            expect(menu?.classList.contains('is-visible')).toBe(true);
            expect(trigger.getAttribute('aria-expanded')).toBe('true');

            const options = Array.from(menu?.querySelectorAll('.mac-popup-option') || []);
            expect(options).toHaveLength(3);
            expect(options[0].getAttribute('aria-selected')).toBe('true');

            /** @type {HTMLButtonElement} */ (options[1]).click();

            expect(select.value).toBe('beta');
            expect(trigger.querySelector('.mac-popup-trigger-label')?.textContent).toBe('Beta');
            expect(onChange).toHaveBeenCalledTimes(1);
            expect(menu?.classList.contains('is-visible')).toBe(false);
            expect(document.activeElement).toBe(trigger);
        });

        it('dismisses only popup menu on Escape without closing underlying overlay window', () => {
            const { select } = mountSelects();
            const overlayEl = document.createElement('div');
            const overlayDismiss = vi.fn();
            modalLayer.register(
                'underlying-window',
                ModalLayerManager.LEVEL.OVERLAY,
                overlayEl,
                overlayDismiss
            );

            const trigger = /** @type {HTMLButtonElement} */ (
                select.closest('.mac-select')?.querySelector('.mac-popup-trigger')
            );
            trigger.click();
            expect(modalLayer.has('mac-popup-menu')).toBe(true);

            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

            expect(modalLayer.has('mac-popup-menu')).toBe(false);
            expect(modalLayer.has('underlying-window')).toBe(true);
            expect(overlayDismiss).not.toHaveBeenCalled();
            expect(document.activeElement).toBe(trigger);
        });

        it('respects disabled state when synced and clicked', () => {
            const { select } = mountSelects();
            select.disabled = true;
            syncPopupSelect(select);

            const wrapper = select.closest('.mac-select');
            const trigger = /** @type {HTMLButtonElement} */ (
                wrapper?.querySelector('.mac-popup-trigger')
            );

            expect(trigger.disabled).toBe(true);
            expect(wrapper?.classList.contains('is-disabled')).toBe(true);

            trigger.click();
            expect(document.getElementById('macPopupMenu')).toBeNull();
        });
    });

    describe('modalLayer multi-window active state', () => {
        it('tracks data-window-active across OVERLAY windows on register, bringToFront, and unregister', () => {
            const overlayA = document.createElement('div');
            const winA = document.createElement('div');
            const overlayB = document.createElement('div');
            const winB = document.createElement('div');

            modalLayer.register('win-a', ModalLayerManager.LEVEL.OVERLAY, overlayA, vi.fn(), {
                hitTestElement: winA,
                zIndexElement: overlayA
            });
            modalLayer.register('win-b', ModalLayerManager.LEVEL.OVERLAY, overlayB, vi.fn(), {
                hitTestElement: winB,
                zIndexElement: overlayB
            });

            expect(winA.dataset.windowActive).toBe('false');
            expect(winB.dataset.windowActive).toBe('true');

            modalLayer.bringToFront('win-a');
            expect(winA.dataset.windowActive).toBe('true');
            expect(winB.dataset.windowActive).toBe('false');

            modalLayer.unregister('win-a');
            expect(winA.dataset.windowActive).toBeUndefined();
            expect(winB.dataset.windowActive).toBe('true');
        });

        it('does not increment zIndex on repeated bringToFront calls for an already-topmost window', () => {
            const overlayA = document.createElement('div');
            const winA = document.createElement('div');
            const overlayB = document.createElement('div');
            const winB = document.createElement('div');

            modalLayer.register('win-a', ModalLayerManager.LEVEL.OVERLAY, overlayA, vi.fn(), {
                hitTestElement: winA,
                zIndexElement: overlayA
            });
            modalLayer.register('win-b', ModalLayerManager.LEVEL.OVERLAY, overlayB, vi.fn(), {
                hitTestElement: winB,
                zIndexElement: overlayB
            });

            const initialTopZ = overlayB.style.zIndex;
            modalLayer.bringToFront('win-b');
            modalLayer.bringToFront('win-b');
            modalLayer.bringToFront('win-b');
            expect(overlayB.style.zIndex).toBe(initialTopZ);

            modalLayer.bringToFront('win-a');
            const promotedAZ = overlayA.style.zIndex;
            expect(Number(promotedAZ)).toBeGreaterThan(Number(initialTopZ));
            modalLayer.bringToFront('win-a');
            modalLayer.bringToFront('win-a');
            expect(overlayA.style.zIndex).toBe(promotedAZ);
        });
    });

    describe('MacSettingsWindow resize configuration', () => {
        it('renders resize handles and exposes macOS 27 resize bounds', async () => {
            vi.resetModules();
            mountSettingsDom();
            const { getMacSettingsWindow } = await import('../scripts/domains/settings/window.js');
            const settingsWindow = getMacSettingsWindow();

            expect(settingsWindow._getResizeHandlesSelector()).toBe('.mac-resize-handle');
            expect(settingsWindow._getResizeOptions()).toEqual({
                minWidth: 680,
                minHeight: 480,
                maxWidth: 1160,
                maxHeight: 860
            });
            expect(document.querySelectorAll('#macSettingsWindow .mac-resize-handle')).toHaveLength(
                3
            );

            settingsWindow.destroy();
        });
    });

    describe('Appearance visual theme cards', () => {
        it('toggles #macThemeDark and persists uiTheme when clicking dark theme card', async () => {
            vi.resetModules();
            const { registerAppearanceContent } =
                await import('../scripts/domains/settings/content-appearance.js');

            const renderers = new Map();
            const winStub = {
                registerContentRenderer: (key, fn) => renderers.set(key, fn),
                close: vi.fn()
            };
            const container = document.createElement('div');
            document.body.appendChild(container);

            registerAppearanceContent(winStub);
            const renderer = renderers.get('appearance');
            renderer(container);

            await Promise.resolve();
            await Promise.resolve();

            const darkCard = /** @type {HTMLButtonElement} */ (
                container.querySelector('.mac-theme-card[data-theme-choice="dark"]')
            );
            const lightCard = /** @type {HTMLButtonElement} */ (
                container.querySelector('.mac-theme-card[data-theme-choice="light"]')
            );
            const checkbox = /** @type {HTMLInputElement} */ (
                container.querySelector('#macThemeDark')
            );

            expect(darkCard).toBeTruthy();
            expect(checkbox.checked).toBe(false);

            darkCard.click();

            expect(checkbox.checked).toBe(true);
            expect(darkCard.classList.contains('is-selected')).toBe(true);
            expect(darkCard.getAttribute('aria-checked')).toBe('true');
            expect(lightCard.getAttribute('aria-checked')).toBe('false');
            expect(settingsRepoMocks.patchSyncSettings).toHaveBeenCalledWith({ uiTheme: 'dark' });

            const uploadTile = /** @type {HTMLButtonElement | null} */ (
                container.querySelector('#macLocalFilesGrid .mac-local-file-add#macLocalUpload')
            );
            const fileInput = /** @type {HTMLInputElement | null} */ (
                container.querySelector('#macLocalFileInput')
            );
            expect(uploadTile).toBeTruthy();
            expect(container.querySelector('.mac-local-upload')).toBeNull();
            expect(
                container.querySelector('.mac-settings-section-title[data-i18n="macSettingsTheme"]')
            ).toBeNull();
            const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {});
            uploadTile?.click();
            expect(clickSpy).toHaveBeenCalledTimes(1);
            clickSpy.mockRestore();
        });
    });

    describe('Photos density slider, quick-apply, and ImmersiveViewer inspector lock', () => {
        async function createPhotosWithStubbedStores(items = []) {
            vi.resetModules();
            mountPhotosDom();
            const { libraryStore } =
                await import('../scripts/domains/backgrounds/library-store.js');
            const { localFilesManager } =
                await import('../scripts/domains/backgrounds/source-local.js');
            const { PhotosWindow } = await import('../scripts/domains/photos/window.js');

            vi.spyOn(libraryStore, 'init').mockResolvedValue();
            vi.spyOn(libraryStore, 'getAll').mockImplementation(({ provider } = {}) => {
                if (provider) return items.filter((item) => item.provider === provider);
                return [...items];
            });
            vi.spyOn(localFilesManager, 'init').mockResolvedValue();
            vi.spyOn(localFilesManager, 'getAllFiles').mockResolvedValue([]);
            vi.spyOn(localFilesManager, 'getAllFileIds').mockResolvedValue([]);
            vi.spyOn(localFilesManager, 'getFile').mockResolvedValue(null);
            vi.spyOn(localFilesManager, 'selectFile').mockResolvedValue();
            vi.spyOn(localFilesManager, 'getSelectedFile').mockResolvedValue(null);

            return new PhotosWindow();
        }

        it('updates --photos-card-min-width on density slider input and triggers _applyWallpaper from card button', async () => {
            const photosWindow = await createPhotosWithStubbedStores([
                {
                    id: 'u-apply-1',
                    kind: 'remote',
                    provider: 'unsplash',
                    remote: {
                        rawUrl: 'https://images.unsplash.com/photo-apply-1',
                        downloadUrl: 'https://images.unsplash.com/photo-apply-1',
                        smallUrl: 'https://images.unsplash.com/photo-apply-1?w=360'
                    },
                    favoritedAt: '2026-03-01T10:00:00.000Z'
                }
            ]);

            const applySpy = vi.spyOn(photosWindow, '_applyWallpaper').mockResolvedValue();

            const densitySlider = /** @type {HTMLInputElement} */ (
                document.getElementById('photosDensitySlider')
            );
            densitySlider.value = '260';
            densitySlider.dispatchEvent(new Event('input', { bubbles: true }));

            expect(photosWindow._cardMinWidth).toBe(260);
            expect(
                document
                    .getElementById('photosBody')
                    ?.style.getPropertyValue('--photos-card-min-width')
            ).toBe('260px');

            photosWindow._currentBackgroundId = 'u-apply-1';
            await photosWindow._renderCategory('all');
            const selectedCard = document.querySelector(
                '.photos-card[data-wallpaper-id="u-apply-1"]'
            );
            expect(selectedCard?.classList.contains('is-current-wallpaper')).toBe(true);
            expect(document.querySelector('.photos-card-current-pill')).toBeNull();
            expect(document.getElementById('photosHeaderCount')).toBeNull();

            const applyBtn = /** @type {HTMLButtonElement | null} */ (
                document.querySelector('.photos-card button[data-action="apply"]')
            );
            expect(applyBtn).toBeTruthy();

            applyBtn?.click();
            expect(applySpy).toHaveBeenCalledWith('u-apply-1', 'favorite');

            photosWindow.destroy();
        });

        it('upgrades legacy v1 cached thumbnails seamlessly from cached full image', async () => {
            const photosWindow = await createPhotosWithStubbedStores();
            const { assetsStore } = await import('../scripts/domains/backgrounds/assets-store.js');
            expect(assetsStore.getThumbnailVersion()).toBeGreaterThanOrEqual(2);
            const v1Blob = new Blob(['v1'], { type: 'image/webp' });
            const v2Blob = new Blob(['v2-hd'], { type: 'image/webp' });

            const metaSpy = vi.spyOn(assetsStore, 'getThumbnailWithMeta').mockResolvedValue({
                blob: v1Blob,
                thumbnailVersion: 1,
                hasFullImage: true
            });
            const createUrlSpy = vi
                .spyOn(assetsStore, 'createObjectUrl')
                .mockReturnValue('blob:v1-thumb');
            const adoptSpy = vi
                .spyOn(assetsStore, 'adoptObjectUrl')
                .mockReturnValue('blob:v2-thumb');
            const upgradeSpy = vi
                .spyOn(assetsStore, 'upgradeThumbnailFromCache')
                .mockResolvedValue(v2Blob);

            const originalCreateObjectURL = URL.createObjectURL;
            const originalRevokeObjectURL = URL.revokeObjectURL;
            const originalImage = global.Image;
            URL.createObjectURL = vi.fn(() => 'blob:v2-thumb');
            URL.revokeObjectURL = vi.fn();
            global.Image = class {
                constructor() {
                    this.decoding = 'async';
                    this.onload = null;
                    this.onerror = null;
                }
                set src(_val) {
                    queueMicrotask(() => this.onload?.());
                }
                decode() {
                    return Promise.resolve();
                }
            };

            try {
                const card = document.createElement('div');
                card.className = 'photos-card';
                const img = document.createElement('img');
                card.appendChild(img);
                document.body.appendChild(card);

                const applied = await photosWindow._tryApplyCachedFavoriteThumbnail(
                    img,
                    'fav-v1-id',
                    { fallbackSrc: 'https://images.unsplash.com/photo-x?w=800' }
                );
                expect(applied).toBe(true);
                expect(img.src).toContain('blob:v1-thumb');
                expect(img.dataset.thumbLoaded).toBe('1');

                await vi.waitFor(() => {
                    expect(upgradeSpy).toHaveBeenCalledTimes(1);
                    expect(img.src).toContain('blob:v2-thumb');
                    expect(adoptSpy).toHaveBeenCalledWith('fav-v1-id', 'blob:v2-thumb');
                });

                // Second load during the same session should not queue a duplicate upgrade
                await photosWindow._tryApplyCachedFavoriteThumbnail(img, 'fav-v1-id', {
                    fallbackSrc: 'https://images.unsplash.com/photo-x?w=800'
                });
                expect(upgradeSpy).toHaveBeenCalledTimes(1);
            } finally {
                metaSpy.mockRestore();
                createUrlSpy.mockRestore();
                adoptSpy.mockRestore();
                upgradeSpy.mockRestore();
                URL.createObjectURL = originalCreateObjectURL;
                URL.revokeObjectURL = originalRevokeObjectURL;
                global.Image = originalImage;
                photosWindow.destroy();
            }
        });

        it('keeps immersive toolbar visible while info inspector is open', async () => {
            vi.useFakeTimers();
            const photosWindow = await createPhotosWithStubbedStores();
            const viewerEl = document.getElementById('photosImmersiveViewer');
            expect(viewerEl).toBeTruthy();
            viewerEl?.classList.add('is-visible');

            photosWindow._immersiveViewer._toggleInfoPanel();
            expect(photosWindow._immersiveViewer._isInfoPanelVisible).toBe(true);

            vi.advanceTimersByTime(3500);
            expect(viewerEl?.classList.contains('toolbar-hidden')).toBe(false);

            photosWindow._immersiveViewer._toggleInfoPanel();
            expect(photosWindow._immersiveViewer._isInfoPanelVisible).toBe(false);

            vi.advanceTimersByTime(3500);
            expect(viewerEl?.classList.contains('toolbar-hidden')).toBe(true);

            photosWindow.destroy();
        });
    });

    describe('Zero-flicker compositor & performance contracts', () => {
        it('raises an open search sheet over the bottom Dock and preserves the top Dock layer', () => {
            const style = document.createElement('style');
            style.textContent = readFileSync(resolve('styles/domains/layout-clock.css'), 'utf8');
            document.body.innerHTML = '<div class="layout-container"></div><div class="quicklinks-container"></div>';
            document.body.append(style);
            const layout = document.querySelector('.layout-container');
            const dock = document.querySelector('.quicklinks-container');
            const restingLayer = getComputedStyle(layout).zIndex;
            layout.classList.add('has-assist-open');
            dock.dataset.position = 'bottom';
            expect(getComputedStyle(layout).zIndex).toContain('--z-dock');
            dock.dataset.position = 'top';
            expect(getComputedStyle(layout).zIndex).toBe(restingLayer);
        });

        it('uses opaque window/sidebar materials, safe drag isolation, and zero hidden or idle GPU passes', () => {
            const rawSettingsCss = readFileSync(
                resolve(process.cwd(), 'styles/components/mac-window-settings.css'),
                'utf8'
            );
            const settingsCss = rawSettingsCss.replace(/\/\*[\s\S]*?\*\//g, '');

            const windowRule = settingsCss.match(/^\.mac-window\s*\{([\s\S]*?)^\}/m);
            expect(windowRule).not.toBeNull();
            expect(windowRule?.[1]).toContain('background: var(--mac-content-bg);');
            expect(windowRule?.[1]).not.toContain('will-change:');
            expect(settingsCss).not.toContain('corner-shape');

            const dragRule = settingsCss.match(
                /^\.mac-window\.is-user-dragging,\s*\.mac-window\.is-resizing\s*\{([\s\S]*?)^\}/m
            );
            expect(dragRule).not.toBeNull();
            expect(dragRule?.[1]).toContain('contain: layout style paint;');

            const sidebarRule = settingsCss.match(/^\.mac-sidebar\s*\{([\s\S]*?)^\}/m);
            expect(sidebarRule).not.toBeNull();
            expect(sidebarRule?.[1]).not.toContain('backdrop-filter');

            const scrolledHeaderRule = settingsCss.match(
                /^\.mac-content\.is-scrolled\s+\.mac-content-header\s*\{([\s\S]*?)^\}/m
            );
            expect(scrolledHeaderRule).not.toBeNull();
            expect(scrolledHeaderRule?.[1]).not.toContain('backdrop-filter');

            const lightTokens = settingsCss.match(/^:root\s*\{([\s\S]*?)^\}/m);
            const darkTokens = settingsCss.match(/^\[data-theme="dark"\]\s*\{([\s\S]*?)^\}/m);
            expect(lightTokens).not.toBeNull();
            expect(darkTokens).not.toBeNull();
            expect(lightTokens?.[1]).toContain('--mac-active-bg:');
            expect(darkTokens?.[1]).toContain('--mac-active-bg:');

            const rawPhotosCss = readFileSync(resolve(process.cwd(), 'styles/photos.css'), 'utf8');
            const photosCss = rawPhotosCss.replace(/\/\*[\s\S]*?\*\//g, '');

            const loadedSkeletonRule = photosCss.match(
                /^\.photos-card\.is-loaded\s+\.photos-card-skeleton\s*\{([\s\S]*?)^\}/m
            );
            expect(loadedSkeletonRule).not.toBeNull();
            expect(loadedSkeletonRule?.[1]).toContain('animation: none;');

            const backBtnRule = photosCss.match(/^\.immersive-back-btn\s*\{([\s\S]*?)^\}/m);
            expect(backBtnRule).not.toBeNull();
            expect(backBtnRule?.[1]).toContain('backdrop-filter: none;');

            const visibleBackBtnRule = photosCss.match(
                /^\.photos-immersive-viewer\.is-visible\s+\.immersive-back-btn\s*\{([\s\S]*?)^\}/m
            );
            expect(visibleBackBtnRule).not.toBeNull();
            expect(visibleBackBtnRule?.[1]).toContain(
                'backdrop-filter: var(--viewer-toolbar-blur);'
            );

            for (const selector of [
                String.raw`\.photos-density-control`,
                String.raw`\.photos-header-btn`,
                String.raw`\.photos-card-apply`,
                String.raw`\.photos-card-btn`
            ]) {
                const rule = photosCss.match(
                    new RegExp(`^${selector}\\s*\\{([\\s\\S]*?)^\\}`, 'm')
                );
                expect(rule).not.toBeNull();
                expect(rule?.[1]).not.toContain('backdrop-filter');
            }

            // Apple-restraint subtractions
            expect(photosCss).not.toContain('.photos-card-current-pill');
            expect(photosCss).not.toMatch(/^\.photos-card-btn\.is-active\s*\{/m);
            const densityRule = photosCss.match(/^\.photos-density-control\s*\{([\s\S]*?)^\}/m);
            expect(densityRule?.[1]).toContain('background: transparent;');
            expect(settingsCss).not.toMatch(/^\.mac-changelog-card--latest\s*\{/m);
        });

        it('unifies Swiss-grid 14px content rails, 18px sidebar spine, 7px controls, and matte dialogs across Settings, Data, Link Manager, and Photos', () => {
            const readCss = (relPath) =>
                readFileSync(resolve(process.cwd(), relPath), 'utf8').replace(
                    /\/\*[\s\S]*?\*\//g,
                    ''
                );

            const settingsCss = readCss('styles/components/mac-window-settings.css');
            const dialogsDataCss = readCss('styles/components/dialogs-and-data.css');
            const linkManagerCss = readCss('styles/domains/link-manager.css');
            const photosCss = readCss('styles/photos.css');

            for (const css of [settingsCss, dialogsDataCss, linkManagerCss, photosCss]) {
                expect(css).not.toContain('-webkit-backdrop-filter:');
            }

            expect(settingsCss).toContain('--mac-radius-control: 7px;');

            const assertRuleContains = (css, selectorRegex, needle) => {
                const match = css.match(selectorRegex);
                expect(match).not.toBeNull();
                expect(match?.[1]).toContain(needle);
                return match?.[1] || '';
            };

            assertRuleContains(
                settingsCss,
                /^\.mac-settings-section-title\s*\{([\s\S]*?)^\}/m,
                'padding: 0 14px;'
            );
            assertRuleContains(
                settingsCss,
                /^\.mac-settings-section-content\s*\{([\s\S]*?)^\}/m,
                'padding: 0 14px;'
            );
            assertRuleContains(
                settingsCss,
                /^\.mac-changelog-card\s*\{([\s\S]*?)^\}/m,
                'padding: 14px;'
            );

            assertRuleContains(
                dialogsDataCss,
                /^\.data-settings-section__header\s*\{([\s\S]*?)^\}/m,
                'padding: 0 14px;'
            );
            assertRuleContains(
                dialogsDataCss,
                /^\.data-settings-section__body\s*\{([\s\S]*?)^\}/m,
                'padding: 10px 14px;'
            );
            assertRuleContains(
                dialogsDataCss,
                /^\.data-settings-section__body--compact\s*\{([\s\S]*?)^\}/m,
                'padding: 4px 14px;'
            );

            const apiContainer = assertRuleContains(
                settingsCss,
                /^\.mac-api-input-container\s*\{([\s\S]*?)^\}/m,
                'position: relative;'
            );
            expect(apiContainer).not.toContain('gap:');
            assertRuleContains(
                settingsCss,
                /^\.mac-api-toggle-btn\s*\{([\s\S]*?)^\}/m,
                'position: absolute;'
            );
            const webdavInput = assertRuleContains(
                dialogsDataCss,
                /^\.data-settings-field \.mac-input\s*\{([\s\S]*?)^\}/m,
                'background: transparent;'
            );
            expect(webdavInput).toContain('box-shadow: none;');

            expect(linkManagerCss).not.toContain('.link-manager-list-header');
            assertRuleContains(
                linkManagerCss,
                /^\.link-manager-header\s*\{([\s\S]*?)^\}/m,
                'padding: 0 14px;'
            );
            assertRuleContains(
                linkManagerCss,
                /^\.list-item-checkbox-area\s*\{([\s\S]*?)^\}/m,
                'justify-content: flex-start;'
            );

            assertRuleContains(
                dialogsDataCss,
                /^\.confirm-dialog\s*\{([\s\S]*?)^\}/m,
                'background: var(--mac-content-bg);'
            );
            const activeConfirmOverlay = dialogsDataCss.match(
                /^\.confirm-dialog-overlay\.active\s*\{([\s\S]*?)^\}/m
            );
            expect(activeConfirmOverlay).not.toBeNull();
            expect(activeConfirmOverlay?.[1]).not.toContain('backdrop-filter: blur(');
            const activeConfirmDialog = dialogsDataCss.match(
                /^\.confirm-dialog-overlay\.active \.confirm-dialog\s*\{([\s\S]*?)^\}/m
            );
            expect(activeConfirmDialog).not.toBeNull();
            expect(activeConfirmDialog?.[1]).not.toContain('backdrop-filter: blur(');

            const photosHeaderBtn = assertRuleContains(
                photosCss,
                /^\.photos-header-btn\s*\{([\s\S]*?)^\}/m,
                'border-radius: var(--mac-radius-control, 7px);'
            );
            expect(photosHeaderBtn).not.toContain('999px');
            expect(photosHeaderBtn).not.toContain('var(--mac-glass)');

            assertRuleContains(
                photosCss,
                /^\.photos-storage-stats\s*\{([\s\S]*?)^\}/m,
                'padding: 9px 18px 10px 18px;'
            );
        });

        it('mounts Data view segmented switcher into Settings header and toggles backup vs links panels cleanly', async () => {
            vi.resetModules();
            const { registerDataContent } =
                await import('../scripts/domains/settings/content-data.js');

            const renderers = new Map();
            const winStub = {
                registerContentRenderer: (key, fn) => renderers.set(key, fn),
                close: vi.fn()
            };
            const headerActions = document.createElement('div');
            const container = document.createElement('div');
            document.body.append(headerActions, container);

            registerDataContent(winStub);
            const renderer = renderers.get('data');
            await renderer(container, { isCurrent: () => false, headerActions });

            const switcher = /** @type {HTMLElement | null} */ (
                headerActions.querySelector('#dataViewSwitcher')
            );
            const layout = /** @type {HTMLElement | null} */ (
                container.querySelector('.data-page-layout')
            );
            const backupPanel = container.querySelector('[data-data-panel="backup"]');
            const linksPanel = container.querySelector('[data-data-panel="links"]');
            const backupBtn = /** @type {HTMLButtonElement | null} */ (
                switcher?.querySelector('[data-view="backup"]')
            );
            const linksBtn = /** @type {HTMLButtonElement | null} */ (
                switcher?.querySelector('[data-view="links"]')
            );

            expect(switcher).toBeTruthy();
            expect(container.querySelector('#dataViewSwitcher')).toBeNull();
            expect(switcher?.dataset.activeView).toBe('backup');
            expect(layout?.dataset.activeView).toBe('backup');
            expect(backupPanel?.classList.contains('hidden')).toBe(false);
            expect(linksPanel?.classList.contains('hidden')).toBe(true);
            expect(backupPanel?.querySelector('.data-settings-section--local')).toBeTruthy();
            expect(backupPanel?.querySelector('.data-settings-section--cloud')).toBeTruthy();

            linksBtn?.click();
            expect(switcher?.dataset.activeView).toBe('links');
            expect(layout?.dataset.activeView).toBe('links');
            expect(linksBtn?.getAttribute('aria-selected')).toBe('true');
            expect(backupBtn?.getAttribute('aria-selected')).toBe('false');
            expect(backupPanel?.classList.contains('hidden')).toBe(true);
            expect(linksPanel?.classList.contains('hidden')).toBe(false);

            backupBtn?.click();
            expect(switcher?.dataset.activeView).toBe('backup');
            expect(layout?.dataset.activeView).toBe('backup');
            expect(backupPanel?.classList.contains('hidden')).toBe(false);
            expect(linksPanel?.classList.contains('hidden')).toBe(true);
        });

        it('unifies Toast HUD and Changelog notification popover as Light/Dark matte macOS surfaces without stripes or blur', async () => {
            const rawToastCss = readFileSync(
                resolve(process.cwd(), 'styles/components/toast.css'),
                'utf8'
            );
            const toastCss = rawToastCss.replace(/\/\*[\s\S]*?\*\//g, '');

            expect(toastCss).not.toContain('border-left:');
            expect(toastCss).not.toContain('-webkit-backdrop-filter:');

            const toastContainerRule = toastCss.match(/^\.toast-container\s*\{([\s\S]*?)^\}/m);
            expect(toastContainerRule).not.toBeNull();
            expect(toastContainerRule?.[1]).toContain('align-items: center;');

            const toastRule = toastCss.match(/^\.toast\s*\{([\s\S]*?)^\}/m);
            expect(toastRule).not.toBeNull();
            expect(toastRule?.[1]).toContain('border-radius: 10px;');
            expect(toastRule?.[1]).toContain('backdrop-filter: none;');

            expect(toastCss).toContain('[data-theme="dark"] .toast');

            const changelogRule = toastCss.match(/^\.changelog-popover\s*\{([\s\S]*?)^\}/m);
            expect(changelogRule).not.toBeNull();
            expect(changelogRule?.[1]).toContain('background: var(--mac-content-bg);');
            expect(changelogRule?.[1]).toContain('backdrop-filter: none;');
            expect(changelogRule?.[1]).toContain('border-radius: 14px;');

            const changelogEmptyRule = toastCss.match(/^\.changelog-list:empty\s*\{([\s\S]*?)^\}/m);
            expect(changelogEmptyRule?.[1]).toContain('display: none;');

            vi.resetModules();
            const changelogView = await import('../scripts/domains/changelog/view.js');
            changelogView.mount({
                title: 'Updated',
                version: '3.5.3',
                items: ['Refined notification card'],
                onClose: vi.fn(),
                onMore: vi.fn()
            });

            expect(document.getElementById('changelog-style')).toBeNull();
            const header = document.querySelector('.changelog-popover .changelog-header');
            expect(header?.querySelector('.changelog-title')).toBeTruthy();
            expect(header?.querySelector('.changelog-version')).toBeTruthy();

            const actionBtns = Array.from(
                document.querySelectorAll('.changelog-popover .changelog-actions button')
            );
            expect(actionBtns).toHaveLength(2);
            expect(actionBtns[0].classList.contains('changelog-btn-close')).toBe(true);
            expect(actionBtns[1].classList.contains('changelog-btn-more')).toBe(true);
        });

        it('keeps 4 corner widgets at 36px macOS HUD proportions without glare layers or gear spin', () => {
            const rawSearchCss = readFileSync(
                resolve(process.cwd(), 'styles/domains/search.css'),
                'utf8'
            );
            const searchCss = rawSearchCss.replace(/\/\*[\s\S]*?\*\//g, '');
            const cornerBtnsRule = searchCss.match(
                /^\.search-toggle-btn,\s*\.refresh-bg-btn,\s*\.settings-btn\s*\{([\s\S]*?)^\}/m
            );
            expect(cornerBtnsRule).not.toBeNull();
            expect(cornerBtnsRule?.[1]).toContain('width: 36px;');
            expect(cornerBtnsRule?.[1]).toContain('height: 36px;');
            expect(cornerBtnsRule?.[1]).not.toContain('&::before');
            expect(cornerBtnsRule?.[1]).not.toContain('&::after');
            expect(cornerBtnsRule?.[1]).not.toContain('will-change:');
            expect(searchCss).not.toContain('rotate(90deg)');

            const rawCornerCss = readFileSync(
                resolve(process.cwd(), 'styles/domains/corner-widgets.css'),
                'utf8'
            );
            const cornerCss = rawCornerCss.replace(/\/\*[\s\S]*?\*\//g, '');
            const photoInfoRule = cornerCss.match(/^\.photo-info\s*\{([\s\S]*?)^\}/m);
            expect(photoInfoRule).not.toBeNull();
            expect(photoInfoRule?.[1]).toContain('height: 36px;');
            expect(cornerCss).toContain('.photo-info-divider');

            const cornerActionRule = cornerCss.match(
                /^\.download-bg-btn,\s*\.favorite-bg-btn\s*\{([\s\S]*?)^\}/m
            );
            expect(cornerActionRule?.[1]).toContain('width: 28px;');
            expect(cornerActionRule?.[1]).toContain('height: 28px;');
        });

        it('styles Add/Edit Quicklink dialog as a Swiss-grid 400px native macOS modal unified with Settings & Photos', () => {
            const html = readFileSync(resolve(process.cwd(), 'newtab.html'), 'utf8');
            const doc = new DOMParser().parseFromString(html, 'text/html');

            expect(doc.getElementById('quicklinkDialogClose')).toBeNull();
            expect(doc.getElementById('quicklinkPreviewFrame')).toBeTruthy();
            expect(doc.querySelector('#quicklinkDialog .quicklink-group-card')).toBeNull();
            expect(
                doc.querySelector(
                    '#quicklinkDialog .quicklink-identity-fields label.quicklink-sr-only[for="quicklinkUrlInput"]'
                )
            ).toBeTruthy();
            expect(
                doc.querySelector(
                    '#quicklinkDialog .quicklink-identity-fields label.quicklink-sr-only[for="quicklinkTitleInput"]'
                )
            ).toBeTruthy();
            expect(doc.querySelector('.quicklink-dialog-header #quicklinkIconMode')).toBeTruthy();
            expect(
                doc.querySelector('#quicklinkIconMode .quicklink-icon-mode-indicator')
            ).toBeTruthy();
            expect(doc.getElementById('quicklinkColorSwatches')).toBeTruthy();
            expect(doc.getElementById('quicklinkModeSlot')).toBeTruthy();
            expect(
                doc.querySelector(
                    '#quicklinkDialog .quicklink-section--identity #quicklinkModeSlot [data-icon-panel="custom"] #quicklinkIconInput'
                )
            ).toBeTruthy();
            expect(
                doc.querySelector(
                    '#quicklinkDialog .quicklink-section--identity #quicklinkModeSlot [data-icon-panel="text"] #quicklinkIconTextInput'
                )
            ).toBeTruthy();
            expect(
                doc.querySelector(
                    '#quicklinkDialog .quicklink-section--identity #quicklinkModeSlot [data-icon-panel="text"] #quicklinkColorSwatches'
                )
            ).toBeTruthy();
            expect(
                doc.querySelector('#quicklinkDialog .mac-toggle #quicklinkDockCheckbox')
            ).toBeTruthy();
            expect(doc.querySelector('#photoInfo .photo-info-divider')).toBeTruthy();

            const resetCss = readFileSync(
                resolve(process.cwd(), 'styles/base/reset-and-background.css'),
                'utf8'
            );
            expect(resetCss).not.toContain('.quicklink-dialog-overlay');
            expect(resetCss).not.toContain('.engine-switcher-overlay');

            const rawSearchCss = readFileSync(
                resolve(process.cwd(), 'styles/domains/search.css'),
                'utf8'
            );
            const searchCss = rawSearchCss.replace(/\/\*[\s\S]*?\*\//g, '');
            const searchContainerRule = searchCss.match(/^\.search-container\s*\{([\s\S]*?)^\}/m);
            expect(searchContainerRule?.[1]).not.toContain('will-change:');
            expect(searchContainerRule?.[1]).not.toContain('backdrop-filter:');
            const searchBarSurfaceRule = searchCss.match(/^\.search-bar-surface\s*\{([\s\S]*?)^\}/m);
            expect(searchBarSurfaceRule?.[1]).toContain('backdrop-filter:');
            expect(searchBarSurfaceRule?.[1]).toContain('--search-sheet-ext');

            const assistPanelRule = searchCss.match(/^\.search-assist-panel\s*\{([\s\S]*?)^\}/m);
            expect(assistPanelRule?.[1]).toContain('backdrop-filter: none;');
            expect(assistPanelRule?.[1]).not.toContain('--mac-popup-menu-bg');
            expect(searchCss).not.toContain('var(--accent)');
            expect(searchCss).not.toContain('var(--accent,');

            const engineButtonsRule = searchCss.match(
                /^\.engine-switcher-buttons\s*\{([\s\S]*?)^\}/m
            );
            expect(engineButtonsRule?.[1]).toContain('grid-template-columns: repeat(6');

            const rawDialogCss = readFileSync(
                resolve(process.cwd(), 'styles/domains/quicklink-dialog.css'),
                'utf8'
            );
            const dialogCss = rawDialogCss.replace(/\/\*[\s\S]*?\*\//g, '');
            const dialogRule = dialogCss.match(/^\.quicklink-dialog\s*\{([\s\S]*?)^\}/m);
            expect(dialogRule).not.toBeNull();
            expect(dialogRule?.[1]).toContain('width: min(400px');
            expect(dialogRule?.[1]).toContain('border-radius: var(--mac-window-radius, 16px);');
            expect(dialogRule?.[1]).toContain('background: var(--mac-content-bg);');
            expect(dialogRule?.[1]).toContain('backdrop-filter: none;');
            expect(dialogRule?.[1]).toContain('inset 0 0 0 0.5px var(--mac-window-inner-ring)');

            const activeDialogRule = dialogCss.match(
                /^\.quicklink-dialog-overlay\.active \.quicklink-dialog\s*\{([\s\S]*?)^\}/m
            );
            expect(activeDialogRule).not.toBeNull();
            expect(activeDialogRule?.[1]).not.toContain('backdrop-filter');
            expect(dialogCss).not.toContain('-webkit-backdrop-filter:');

            const previewIconRule = dialogCss.match(/^\.quicklink-preview-icon\s*\{([\s\S]*?)^\}/m);
            expect(previewIconRule?.[1]).toContain('mask-image: var(--ql-squircle-mask);');

            const swatchRule = dialogCss.match(/^\.quicklink-color-swatch\s*\{([\s\S]*?)^\}/m);
            expect(swatchRule?.[1]).toContain('background: var(--swatch-color);');
            expect(swatchRule?.[1]).not.toContain('radial-gradient');

            const inputRule = dialogCss.match(
                /^\.quicklink-text-input,\s*\.quicklink-mode-input\s*\{([\s\S]*?)^\}/m
            );
            expect(inputRule?.[1]).toContain('background: transparent;');
            expect(inputRule?.[1]).toContain('box-shadow: none;');

            const tagsWrapperRule = dialogCss.match(/^\.quicklink-tags-wrapper\s*\{([\s\S]*?)^\}/m);
            expect(tagsWrapperRule?.[1]).toContain('background: transparent;');
            expect(tagsWrapperRule?.[1]).toContain('box-shadow: none;');

            const modeRule = dialogCss.match(/^\.quicklink-icon-mode\s*\{([\s\S]*?)^\}/m);
            expect(modeRule?.[1]).toContain('border-radius: 7px;');

            const btnRule = dialogCss.match(/^\.quicklink-btn\s*\{([\s\S]*?)^\}/m);
            expect(btnRule?.[1]).toContain('border-radius: 7px;');

            const primaryBtnRule = dialogCss.match(/^\.quicklink-btn-primary\s*\{([\s\S]*?)^\}/m);
            expect(primaryBtnRule?.[1]).toContain('background: var(--mac-accent-color);');

            const footerRule = dialogCss.match(/^\.quicklink-dialog-footer\s*\{([\s\S]*?)^\}/m);
            expect(footerRule?.[1]).toContain('border-top: none;');

            expect(dialogCss).toContain('.launchpad-item-tags');
        });
    });

    describe('Quicklink horizontal identity Sheet interactions', () => {
        it('renders 8 preset swatches, shows Aa blue preview when empty, live-syncs title initial, and slides mode indicator', async () => {
            vi.resetModules();
            vi.useFakeTimers();

            const html = readFileSync(resolve(process.cwd(), 'newtab.html'), 'utf8');
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const overlayHtml = doc.getElementById('quicklinkDialogOverlay')?.outerHTML || '';
            document.body.innerHTML = overlayHtml;

            vi.doMock('../scripts/domains/quicklinks/dock.js', () => ({
                dock: { init: vi.fn() }
            }));
            vi.doMock('../scripts/domains/quicklinks/launchpad.js', () => ({
                launchpad: { init: vi.fn(async () => {}), resumeFromPaused: vi.fn() }
            }));
            vi.doMock('../scripts/domains/quicklinks/context-menu.js', () => ({
                contextMenu: { init: vi.fn() }
            }));
            vi.doMock('../scripts/platform/icon-cache.js', () => ({
                iconCache: {
                    init: vi.fn(async () => {}),
                    subscribeToStore: vi.fn(),
                    isInNegativeCache: vi.fn(() => false),
                    get: vi.fn(async () => null)
                }
            }));

            const { ICON_PALETTE } =
                await import('../scripts/domains/quicklinks/icon-appearance.js');
            const { initQuickLinks } = await import('../scripts/domains/quicklinks/index.js');

            const addedListeners = [];
            const origAdd = window.addEventListener.bind(window);
            const spyAdd = vi
                .spyOn(window, 'addEventListener')
                .mockImplementation((type, listener, options) => {
                    addedListeners.push([type, listener, options]);
                    origAdd(type, listener, options);
                });

            try {
                await initQuickLinks();
                spyAdd.mockRestore();

                const swatches = document.querySelectorAll(
                    '#quicklinkColorSwatches .quicklink-color-swatch[data-color-key]'
                );
                expect(swatches).toHaveLength(Object.keys(ICON_PALETTE).length);

                // Add mode: auto mode collapses #quicklinkModeSlot and focuses URL input
                window.dispatchEvent(new CustomEvent('quicklink:add'));
                vi.advanceTimersByTime(120);

                const iconMode = document.getElementById('quicklinkIconMode');
                const modeSlot = document.getElementById('quicklinkModeSlot');
                const urlInput = /** @type {HTMLInputElement | null} */ (
                    document.getElementById('quicklinkUrlInput')
                );
                const titleInput = /** @type {HTMLInputElement | null} */ (
                    document.getElementById('quicklinkTitleInput')
                );
                expect(iconMode?.dataset.activeMode).toBe('auto');
                expect(modeSlot?.classList.contains('hidden')).toBe(true);
                expect(document.activeElement).toBe(urlInput);

                // Switching to text mode sets data-active-mode, shows blue Aa placeholder, and updates on title input & swatch click
                const textBtn = /** @type {HTMLButtonElement | null} */ (
                    document.getElementById('quicklinkIconModeText')
                );
                textBtn?.click();
                expect(iconMode?.dataset.activeMode).toBe('text');
                expect(modeSlot?.classList.contains('hidden')).toBe(false);

                const emptyPreview = /** @type {HTMLElement | null} */ (
                    document.querySelector('#quicklinkPreviewIcon .icon-text-content')
                );
                expect(emptyPreview?.dataset.color).toBe('blue');
                expect(emptyPreview?.textContent).toBe('Aa');
                expect(emptyPreview?.classList.contains('is-placeholder')).toBe(true);

                if (titleInput) {
                    titleInput.value = 'Figma';
                    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
                }
                const liveTitlePreview = /** @type {HTMLElement | null} */ (
                    document.querySelector('#quicklinkPreviewIcon .icon-text-content')
                );
                expect(liveTitlePreview?.textContent).toBe('F');
                expect(liveTitlePreview?.classList.contains('is-placeholder')).toBe(false);

                const roseSwatch = /** @type {HTMLButtonElement | null} */ (
                    document.querySelector('.quicklink-color-swatch[data-color-key="rose"]')
                );
                roseSwatch?.click();
                expect(roseSwatch?.classList.contains('is-selected')).toBe(true);
                expect(roseSwatch?.getAttribute('aria-checked')).toBe('true');

                const rosePreview = /** @type {HTMLElement | null} */ (
                    document.querySelector('#quicklinkPreviewIcon .icon-text-content')
                );
                expect(rosePreview?.dataset.color).toBe('rose');

                // Edit mode: shows #quicklinkModeSlot + refresh button + delete button and focuses Title
                window.dispatchEvent(
                    new CustomEvent('quicklink:edit', {
                        detail: {
                            _id: 'q1',
                            title: 'GitHub',
                            url: 'https://github.com',
                            icon: ''
                        }
                    })
                );
                vi.advanceTimersByTime(120);
                expect(iconMode?.dataset.activeMode).toBe('auto');
                expect(modeSlot?.classList.contains('hidden')).toBe(false);
                expect(
                    document.getElementById('quicklinkRefreshIconRow')?.classList.contains('hidden')
                ).toBe(false);
                expect(
                    document.getElementById('quicklinkDeleteBtn')?.classList.contains('hidden')
                ).toBe(false);
                expect(document.activeElement).toBe(titleInput);

                document.getElementById('quicklinkCancelBtn')?.click();
            } finally {
                spyAdd.mockRestore();
                for (const [type, listener, options] of addedListeners) {
                    window.removeEventListener(type, listener, options);
                }
                vi.doUnmock('../scripts/domains/quicklinks/dock.js');
                vi.doUnmock('../scripts/domains/quicklinks/launchpad.js');
                vi.doUnmock('../scripts/domains/quicklinks/context-menu.js');
                vi.doUnmock('../scripts/platform/icon-cache.js');
            }
        });
    });
});
