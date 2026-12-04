import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { setStorageData } from './setup.js';
import { freshDockWithMocks, mountDockDom } from './dock-test-helpers.js';

function mountLaunchpadSearchDom() {
    document.body.innerHTML = `
        <div class="launchpad-overlay" id="launchpadOverlay" aria-hidden="true">
            <div class="launchpad-container" id="launchpadContainer">
                <div class="launchpad-search-bar">
                    <input type="text" class="launchpad-search-input" id="launchpadSearchInput" />
                </div>
                <div class="launchpad-pages-wrapper">
                    <div class="launchpad-pages" id="launchpadPages"></div>
                </div>
                <div class="launchpad-indicator" id="launchpadIndicator"></div>
            </div>
        </div>
    `;
    return {
        overlay: document.getElementById('launchpadOverlay'),
        searchBar: document.querySelector('.launchpad-search-bar'),
        searchInput: document.getElementById('launchpadSearchInput'),
        indicator: document.getElementById('launchpadIndicator')
    };
}

describe('Dock & Launchpad polish', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    afterEach(() => {
        document.body.innerHTML = '';
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    describe('Dock magnifier and tooltips', () => {
        it('sets the tooltip palette when a bright wallpaper painted before dock initialization', async () => {
            mountDockDom();
            const rootStyle = document.documentElement.style;
            rootStyle.setProperty('--ct-wallpaper-color', '#eeeeee');
            const { dock } = await freshDockWithMocks({ silenceConsole: true });
            try {
                dock.init();
                expect(dock.container.dataset.backdropTone).toBe('light');
            } finally {
                dock.destroy();
                rootStyle.removeProperty('--ct-wallpaper-color');
            }
        });

        it('does not overwrite --ql-font-size per frame during magnification', async () => {
            mountDockDom();
            const { dock } = await freshDockWithMocks({
                magnifyScale: 50,
                silenceConsole: true
            });
            dock.init();

            const itemEl = dock.list.querySelector('.quicklink-item');
            expect(itemEl).toBeTruthy();

            dock.container.getBoundingClientRect = () => ({
                left: 100,
                top: 500,
                width: 400,
                height: 64,
                right: 500,
                bottom: 564,
                x: 100,
                y: 500,
                toJSON: () => ({})
            });
            itemEl.getBoundingClientRect = () => ({
                left: 200,
                top: 508,
                width: 48,
                height: 48,
                right: 248,
                bottom: 556,
                x: 200,
                y: 508,
                toJSON: () => ({})
            });

            dock._hoverX = 224;
            dock.container.classList.add('magnifying');
            dock._updateMagnifierTargets();
            dock._tickMagnifier(100);
            dock._tickMagnifier(116);

            expect(itemEl.style.getPropertyValue('--ql-icon-size')).not.toBe('');
            expect(itemEl.style.getPropertyValue('--ql-icon-radius')).not.toBe('');
            expect(itemEl.style.getPropertyValue('--ql-font-size')).toBe('');

            dock.destroy?.();
        });

        it('skips magnifier tracking when prefers-reduced-motion: reduce matches', async () => {
            mountDockDom();
            vi.stubGlobal('matchMedia', (query) => ({
                matches: query.includes('prefers-reduced-motion'),
                media: query,
                addEventListener() {},
                removeEventListener() {}
            }));

            const { dock } = await freshDockWithMocks({
                magnifyScale: 50,
                silenceConsole: true
            });
            dock.init();

            dock.container.dispatchEvent(new MouseEvent('mousemove', { clientX: 220, bubbles: true }));
            expect(dock._hoverX).toBeNull();
            expect(dock.container.classList.contains('magnifying')).toBe(false);

            dock.destroy?.();
        });

        it('warms up data-tooltip-instant on item hover and clears after cooldown on mouseleave', async () => {
            vi.useFakeTimers();
            mountDockDom();
            const { dock } = await freshDockWithMocks({
                magnifyScale: 50,
                silenceConsole: true
            });
            dock.init();

            const itemEl = dock.list.querySelector('.quicklink-item');
            expect(itemEl).toBeTruthy();
            expect(dock.container.dataset.tooltipInstant).toBeUndefined();

            itemEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            vi.advanceTimersByTime(115);
            expect(dock.container.dataset.tooltipInstant).toBe('true');

            dock.container.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
            vi.advanceTimersByTime(145);
            expect(dock.container.dataset.tooltipInstant).toBeUndefined();

            dock.destroy?.();
        });

        it('caches magnifier style metrics across pointer moves and invalidates on settings change', async () => {
            mountDockDom();
            const { dock } = await freshDockWithMocks({
                magnifyScale: 50,
                silenceConsole: true
            });
            dock.init();

            const itemEl = dock.list.querySelector('.quicklink-item');
            expect(itemEl).toBeTruthy();

            const styleSpy = vi.spyOn(globalThis, 'getComputedStyle');
            dock._hoverX = 224;
            dock._updateMagnifierTargets();
            const callsAfterFirst = styleSpy.mock.calls.length;
            expect(callsAfterFirst).toBeGreaterThan(0);
            expect(dock._magnifierParams).toBeTruthy();

            dock._hoverX = 248;
            dock._updateMagnifierTargets();
            expect(styleSpy.mock.calls.length).toBe(callsAfterFirst);

            dock._applySettings();
            expect(dock._magnifierParams).toBeNull();
            expect(dock._magnifierWidthInterpolator).toBeNull();

            dock.destroy?.();
        });

        it('builds closed seamless tooltip silhouette paths and caches live glass layers cleanly', async () => {
            const { buildTooltipBubblePath, syncDockTooltipBubble } = await import(
                '../scripts/domains/quicklinks/dock-tooltip-shape.js'
            );
            const { updateItemTitle } = await import(
                '../scripts/domains/quicklinks/icon-renderer.js'
            );

            const downPath = buildTooltipBubblePath({
                width: 78,
                height: 28,
                tailWidth: 22,
                tailHeight: 7.5,
                direction: 'down'
            });
            expect(downPath).toMatch(/^M .+ Z$/);
            expect(downPath).toContain('A ');
            expect(downPath).toContain('C ');

            const upPath = buildTooltipBubblePath({
                width: 78,
                height: 28,
                tailWidth: 22,
                tailHeight: 7.5,
                direction: 'up'
            });
            expect(upPath).toMatch(/^M .+ Z$/);
            expect(upPath).not.toBe(downPath);

            // Narrow width clamps shoulder cleanly to flat bottom without throwing or breaking path
            const narrowPath = buildTooltipBubblePath({
                width: 44,
                height: 28,
                tailWidth: 22,
                tailHeight: 7.5,
                direction: 'down'
            });
            expect(narrowPath).toMatch(/^M .+ Z$/);

            const itemEl = document.createElement('li');
            itemEl.className = 'quicklink-item';
            const titleEl = document.createElement('span');
            titleEl.className = 'quicklink-title';
            titleEl.textContent = 'Devin';
            itemEl.appendChild(titleEl);
            document.body.appendChild(itemEl);

            let mockedWidth = 78;
            Object.defineProperty(titleEl, 'offsetWidth', {
                configurable: true,
                get: () => mockedWidth
            });
            Object.defineProperty(titleEl, 'offsetHeight', { configurable: true, value: 28 });

            const synced = syncDockTooltipBubble(titleEl, { direction: 'down' });
            expect(synced).toBe(true);
            expect(titleEl.dataset.bubbleReady).toBe('true');
            expect(titleEl.dataset.bubbleKey).toBe('78x28|22x7.5|down');
            expect(titleEl.textContent).toBe('Devin');

            const shadowSvg = titleEl.querySelector(':scope > .quicklink-title-shadow');
            const shadowMask = shadowSvg?.querySelector('mask');
            const shadowMaskBg = shadowSvg?.querySelector('.quicklink-title-shadow-mask-bg');
            const shadowHole = shadowSvg?.querySelector('.quicklink-title-shadow-hole');
            const shadowMaskedGroup = shadowSvg?.querySelector('.quicklink-title-shadow-masked');
            const shadowCaster = shadowSvg?.querySelector('.quicklink-title-shadow-caster');
            const backdropEl = titleEl.querySelector(':scope > .quicklink-title-backdrop');
            const rimSvg = titleEl.querySelector(':scope > .quicklink-title-rim');
            const outerRim = rimSvg?.querySelector('.quicklink-title-rim-outer');
            const innerGroup = rimSvg?.querySelector('.quicklink-title-rim-inner');
            const innerGlow = rimSvg?.querySelector('.quicklink-title-rim-glow');
            const specularStroke = rimSvg?.querySelector('.quicklink-title-rim-stroke');
            const textEl = titleEl.querySelector(':scope > .quicklink-title-text');
            expect(shadowSvg).toBeTruthy();
            expect(shadowMask?.getAttribute('id')).toMatch(/^dock-tip-cutout-\d+$/);
            expect(shadowMaskBg?.getAttribute('fill')).toBe('white');
            expect(shadowHole?.getAttribute('fill')).toBe('black');
            expect(shadowHole?.getAttribute('d')).toBe(downPath);
            expect(shadowMaskedGroup?.getAttribute('mask')).toBe(
                `url(#${shadowMask?.getAttribute('id')})`
            );
            expect(shadowCaster?.getAttribute('d')).toMatch(/^M .+ Z$/);
            expect(backdropEl).toBeTruthy();
            expect(rimSvg).toBeTruthy();
            expect(outerRim).toBeNull();
            expect(innerGroup?.getAttribute('clip-path')).toMatch(/^url\(#dock-tip-clip-\d+\)$/);
            expect(innerGlow).toBeTruthy();
            expect(specularStroke).toBeTruthy();
            expect(rimSvg?.querySelector('.quicklink-title-rim-sheen')).toBeNull();

            const downRimStops = Array.from(
                rimSvg.querySelectorAll('.quicklink-title-rim-grad stop')
            ).map((s) => [s.getAttribute('offset'), s.getAttribute('stop-color')]);
            expect(downRimStops[0]).toEqual(['0%', 'rgba(255, 255, 255, 0.23)']);
            expect(downRimStops[2]).toEqual(['39.44%', 'rgba(255, 255, 255, 0.055)']);
            expect(downRimStops[4]).toEqual(['78.87%', 'rgba(255, 255, 255, 0.21)']);
            expect(downRimStops[5]).toEqual(['100%', 'rgba(255, 255, 255, 0.25)']);

            expect(textEl?.textContent).toBe('Devin');
            expect(backdropEl.style.getPropertyValue('--ql-tooltip-mask')).toContain('data:image/svg+xml,');

            // Repeating sync with unchanged geometry should preserve exact child instances
            expect(syncDockTooltipBubble(titleEl, { direction: 'down' })).toBe(true);
            expect(titleEl.querySelector(':scope > .quicklink-title-rim')).toBe(rimSvg);
            expect(titleEl.querySelector(':scope > .quicklink-title-rim .quicklink-title-rim-glow')).toBe(innerGlow);
            expect(titleEl.querySelector(':scope > .quicklink-title-shadow .quicklink-title-shadow-caster')).toBe(shadowCaster);

            // Switching direction to 'up' mirrors specular gradient stops cleanly
            expect(syncDockTooltipBubble(titleEl, { direction: 'up' })).toBe(true);
            expect(titleEl.dataset.bubbleKey).toBe('78x28|22x7.5|up');
            const upRimStops = Array.from(
                rimSvg.querySelectorAll('.quicklink-title-rim-grad stop')
            ).map((s) => [s.getAttribute('offset'), s.getAttribute('stop-color')]);
            expect(upRimStops[0]).toEqual(['0%', 'rgba(255, 255, 255, 0.25)']);
            expect(upRimStops[1]).toEqual(['21.13%', 'rgba(255, 255, 255, 0.21)']);
            expect(upRimStops[3]).toEqual(['60.56%', 'rgba(255, 255, 255, 0.055)']);
            expect(upRimStops[5]).toEqual(['100%', 'rgba(255, 255, 255, 0.23)']);

            // Re-syncing after geometry changes updates bubbleKey while preserving layers
            mockedWidth = 112;
            expect(syncDockTooltipBubble(titleEl, { direction: 'down' })).toBe(true);
            expect(titleEl.dataset.bubbleKey).toBe('112x28|22x7.5|down');
            expect(titleEl.querySelector(':scope > .quicklink-title-rim')).toBe(rimSvg);

            // updateItemTitle updates inner label text and invalidates bubbleKey without wiping layers
            updateItemTitle(itemEl, { title: 'Raycast', url: 'https://raycast.com' }, 'quicklink');
            expect(titleEl.textContent).toBe('Raycast');
            expect(titleEl.querySelector(':scope > .quicklink-title-rim')).toBe(rimSvg);
            expect(titleEl.dataset.bubbleKey).toBeUndefined();
        });
    });

    describe('Launchpad search, indicators, and folder overlay', () => {
        it('renders accessible <button> page indicators with aria-current and an inline search clear button', async () => {
            vi.useFakeTimers();
            vi.resetModules();
            vi.doUnmock('../scripts/domains/quicklinks/store.js');
            vi.doUnmock('../scripts/domains/quicklinks/context-menu.js');

            setStorageData(
                {
                    storageVersion: 4,
                    quicklinksItems: [],
                    quicklinksDockPins: [],
                    launchpadGridColumns: 6,
                    launchpadGridRows: 4
                },
                'sync'
            );

            vi.doMock('../scripts/platform/i18n.js', () => ({
                t: (key) => key
            }));
            vi.doMock('../scripts/shared/favicon.js', () => ({
                getFaviconUrlCandidates: () => [],
                setImageSrcWithFallback: (img, _urls, fallback) => fallback(img),
                buildIconCacheKey: vi.fn(() => 'mock-key')
            }));
            vi.doMock('../scripts/libs/sortable-loader.js', () => ({
                getSortable: vi.fn(async () => class FakeSortable { destroy() {} })
            }));

            const { overlay, searchBar, searchInput, indicator } = mountLaunchpadSearchDom();
            const storeMod = await import('../scripts/domains/quicklinks/store.js');
            const lpMod = await import('../scripts/domains/quicklinks/launchpad.js');

            await storeMod.store.init();
            for (let i = 0; i < 26; i++) {
                await storeMod.store.addItem({
                    title: `App ${i}`,
                    url: `https://app-${i}.example.com`,
                    icon: ''
                });
            }
            await lpMod.launchpad.init();
            await lpMod.launchpad.open();

            const dots = indicator.querySelectorAll('.page-dot');
            expect(dots.length).toBe(2);
            expect(dots[0].tagName).toBe('BUTTON');
            expect(dots[0].type).toBe('button');
            expect(dots[0].getAttribute('aria-current')).toBe('true');
            expect(dots[1].hasAttribute('aria-current')).toBe(false);

            lpMod.launchpad._goToPage(1, { animate: false });
            expect(dots[0].hasAttribute('aria-current')).toBe(false);
            expect(dots[1].getAttribute('aria-current')).toBe('true');

            const clearBtn = searchBar.querySelector('.launchpad-search-clear');
            expect(clearBtn).toBeTruthy();
            expect(clearBtn.type).toBe('button');

            searchInput.value = 'App 1';
            searchInput.dispatchEvent(new Event('input', { bubbles: true }));
            expect(searchBar.classList.contains('has-value')).toBe(true);

            vi.advanceTimersByTime(160);
            expect(lpMod.launchpad.state.isSearching).toBe(true);

            clearBtn.click();
            expect(searchInput.value).toBe('');
            expect(searchBar.classList.contains('has-value')).toBe(false);
            expect(lpMod.launchpad.state.isSearching).toBe(false);
            expect(overlay.classList.contains('active')).toBe(true);

            lpMod.launchpad.close();
            lpMod.launchpad.destroy();
            storeMod.store.destroy();
        });

        it('computes panel-local transformOrigin and toggles folder-open on the main overlay', async () => {
            vi.useFakeTimers();
            vi.resetModules();
            vi.doUnmock('../scripts/domains/quicklinks/store.js');
            vi.doUnmock('../scripts/domains/quicklinks/context-menu.js');

            vi.stubGlobal('requestAnimationFrame', (cb) => {
                return setTimeout(() => cb(16), 0);
            });
            vi.stubGlobal('cancelAnimationFrame', (id) => clearTimeout(id));

            setStorageData(
                {
                    storageVersion: 4,
                    quicklinksItems: [],
                    quicklinksDockPins: [],
                    launchpadGridColumns: 6,
                    launchpadGridRows: 4
                },
                'sync'
            );

            vi.doMock('../scripts/platform/i18n.js', () => ({
                t: (key) => key
            }));
            vi.doMock('../scripts/shared/favicon.js', () => ({
                getFaviconUrlCandidates: () => [],
                setImageSrcWithFallback: (img, _urls, fallback) => fallback(img),
                buildIconCacheKey: vi.fn(() => 'mock-key')
            }));
            vi.doMock('../scripts/libs/sortable-loader.js', () => ({
                getSortable: vi.fn(async () => class FakeSortable { destroy() {} })
            }));

            const { overlay } = mountLaunchpadSearchDom();
            const storeMod = await import('../scripts/domains/quicklinks/store.js');
            const lpMod = await import('../scripts/domains/quicklinks/launchpad.js');

            await storeMod.store.init();
            const itemA = await storeMod.store.addItem({ title: 'A', url: 'https://a.example', icon: '' });
            const itemB = await storeMod.store.addItem({ title: 'B', url: 'https://b.example', icon: '' });
            const folder = await storeMod.store.createFolder('Dev', [itemA._id, itemB._id]);

            await lpMod.launchpad.init();
            await lpMod.launchpad.open();

            const folderIcon = document.querySelector(`.launchpad-folder[data-id="${folder._id}"] .launchpad-folder-icon`);
            expect(folderIcon).toBeTruthy();
            folderIcon.getBoundingClientRect = () => ({
                left: 200,
                top: 150,
                width: 64,
                height: 64,
                right: 264,
                bottom: 214,
                x: 200,
                y: 150,
                toJSON: () => ({})
            });

            lpMod.launchpad._openFolderOverlay(folder._id);
            const folderOverlay = document.querySelector(`.launchpad-folder-overlay[data-folder-id="${folder._id}"]`);
            const panel = folderOverlay.querySelector('.launchpad-folder-panel');
            expect(panel).toBeTruthy();

            panel.getBoundingClientRect = () => ({
                left: 300,
                top: 200,
                width: 400,
                height: 300,
                right: 700,
                bottom: 500,
                x: 300,
                y: 200,
                toJSON: () => ({})
            });

            lpMod.launchpad._applyFolderPanelOrigin(folderOverlay, folder._id);
            expect(panel.style.transformOrigin).toBe('-68.0px -18.0px');

            vi.advanceTimersByTime(16);
            expect(folderOverlay.classList.contains('active')).toBe(true);
            expect(overlay.classList.contains('folder-open')).toBe(true);

            lpMod.launchpad._closeFolderOverlay();
            expect(overlay.classList.contains('folder-open')).toBe(false);

            lpMod.launchpad.close();
            lpMod.launchpad.destroy();
            storeMod.store.destroy();
        });
    });

    describe('ContextMenu and CSS craft contracts', () => {
        it('preserves transformOrigin on ContextMenu.close() for anchor-aware exit transitions', async () => {
            vi.resetModules();
            vi.doUnmock('../scripts/domains/quicklinks/store.js');
            vi.doUnmock('../scripts/domains/quicklinks/context-menu.js');
            vi.doMock('../scripts/platform/i18n.js', () => ({
                t: (key) => key
            }));
            document.body.innerHTML = `
                <div class="quicklink-context-menu" id="quicklinkContextMenu" data-modal="true" role="menu" aria-hidden="true"></div>
            `;
            setStorageData({ storageVersion: 4, quicklinksItems: [], quicklinksDockPins: [] }, 'sync');

            const storeMod = await import('../scripts/domains/quicklinks/store.js');
            const menuMod = await import('../scripts/domains/quicklinks/context-menu.js');
            await storeMod.store.init();
            menuMod.contextMenu.init();

            const menuEl = document.getElementById('quicklinkContextMenu');
            menuEl.getBoundingClientRect = () => ({
                left: 0,
                top: 0,
                width: 180,
                height: 120,
                right: 180,
                bottom: 120,
                x: 0,
                y: 0,
                toJSON: () => ({})
            });

            menuMod.contextMenu.show(
                { clientX: 50, clientY: 60, stopPropagation: vi.fn() },
                { _id: 'q1', title: 'X', url: 'https://x.example' },
                {},
                'launchpad'
            );
            expect(menuEl.classList.contains('active')).toBe(true);
            const originAfterOpen = menuEl.style.transformOrigin;
            expect(originAfterOpen).toBe('left top');

            menuMod.contextMenu.close();
            expect(menuEl.style.transformOrigin).toBe(originAfterOpen);

            menuMod.contextMenu.destroy();
            storeMod.store.destroy();
        });

        it('enforces CSS craft contracts across Dock, Launchpad, ContextMenu, and reduced motion/transparency', () => {
            const contextMenuCss = fs.readFileSync(
                `${process.cwd()}/styles/components/context-menu.css`,
                'utf8'
            );
            expect(contextMenuCss).not.toContain('@keyframes context-menu-appear');
            expect(contextMenuCss).not.toContain('1.56');
            expect(contextMenuCss).toContain('prefers-reduced-transparency: reduce');

            const dockCss = fs.readFileSync(`${process.cwd()}/styles/domains/dock.css`, 'utf8');
            expect(dockCss).toContain('--ql-tooltip-caret-w: 22px;');
            expect(dockCss).toContain('--ql-tooltip-caret-h: 7.5px;');
            expect(dockCss).toContain('--ql-font-size: 13px;');
            expect(dockCss).toContain('--ql-tooltip-max-w: 196px;');
            const titleTextRule = dockCss.match(/\.quicklink-title-text\s*\{([^}]*)\}/);
            expect(titleTextRule).not.toBeNull();
            expect(titleTextRule[1]).toContain('text-overflow: ellipsis;');
            expect(dockCss).toContain('.quicklink-title-shadow-caster');
            expect(dockCss).toContain('.quicklink-title-backdrop');
            const backdropRule = dockCss.match(/\.quicklink-title-backdrop\s*\{([^}]*)\}/);
            expect(backdropRule).not.toBeNull();
            expect(backdropRule[1]).toContain('background: var(--glass-tooltip-bg);');
            expect(backdropRule[1]).toContain('backdrop-filter: var(--glass-tooltip-filter);');
            expect(dockCss).not.toContain('rgba(255, 255, 255, 0.10) 0%');
            const shadowRule = dockCss.match(/\.quicklink-title-shadow\s*\{([^}]*)\}/);
            expect(shadowRule).not.toBeNull();
            expect(shadowRule[1]).not.toContain('filter: drop-shadow');
            expect(dockCss).toContain('mask-image: var(--ql-tooltip-mask);');
            expect(dockCss).toContain('clip-path: polygon(50% 0, 0 100%, 100% 100%)');
            expect(dockCss).toContain('@keyframes dock-bounce-top');
            expect(dockCss).toContain('.launchpad-btn:focus-visible');
            expect(dockCss).toContain('.quicklinks-add-btn:focus-visible');
            expect(dockCss).toContain('prefers-reduced-transparency: reduce');
            expect(dockCss).toContain('data-tooltip-instant="true"]:hover');

            const launchpadCss = fs.readFileSync(
                `${process.cwd()}/styles/domains/launchpad.css`,
                'utf8'
            );
            expect(launchpadCss).toContain('.launchpad-item:focus-visible');
            expect(launchpadCss).toContain('.launchpad-item.folder-merge-hover::before');
            expect(launchpadCss).toContain('prefers-reduced-transparency: reduce');
            expect(launchpadCss).toContain('width: 64px;');

            const dialogsCss = fs.readFileSync(
                `${process.cwd()}/styles/components/dialogs-and-data.css`,
                'utf8'
            );
            expect(dialogsCss).toContain('.launchpad-folder-overlay');
            expect(dialogsCss).toContain('.quicklink-context-menu');
            expect(dialogsCss).toContain('.quicklink-item.bouncing .quicklink-icon');
        });
    });
});
