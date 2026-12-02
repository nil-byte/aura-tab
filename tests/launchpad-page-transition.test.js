import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { store } from '../scripts/domains/quicklinks/store.js';
import { TimerManager } from '../scripts/platform/lifecycle.js';
import { installLaunchpadGridMethods } from '../scripts/domains/quicklinks/launchpad-grid.js';

class LaunchpadPageHarness {
    constructor() {
        this._state = {
            isDestroyed: false,
            isOpen: true,
            isSearching: false,
            openFolderId: null,
            currentPage: 0
        };
        this._dragState = { isDragging: false };
        this._scrollSnapPager = null;
        this._scrollSnapPagerEl = null;

        const container = document.createElement('div');
        const pagesWrapper = document.createElement('div');
        pagesWrapper.className = 'launchpad-pages-wrapper';
        const pagesContainer = document.createElement('div');
        pagesContainer.className = 'launchpad-pages';
        const indicator = document.createElement('div');
        indicator.className = 'launchpad-indicator';

        let scrollLeft = 0;
        Object.defineProperty(pagesContainer, 'clientWidth', {
            configurable: true,
            get: () => 1728
        });
        Object.defineProperty(pagesContainer, 'scrollLeft', {
            configurable: true,
            get: () => scrollLeft,
            set: (val) => {
                scrollLeft = Number(val) || 0;
            }
        });
        pagesContainer.scrollTo = vi.fn((options) => {
            if (options && typeof options === 'object' && 'left' in options && options.behavior !== 'smooth') {
                scrollLeft = Number(options.left) || 0;
            }
        });

        pagesWrapper.appendChild(pagesContainer);
        container.appendChild(pagesWrapper);
        container.appendChild(indicator);

        this._dom = {
            container,
            pagesWrapper,
            pagesContainer,
            indicator
        };
        this._timers = new TimerManager();
        this._config = {
            MOTION: {
                pageAnimationMs: 320
            }
        };
    }

    mountPages(count = 4, pageWidth = 900) {
        this._dom.pagesContainer.replaceChildren();
        for (let i = 0; i < count; i++) {
            const page = document.createElement('div');
            page.className = 'launchpad-page';
            page.dataset.page = String(i);
            Object.defineProperty(page, 'offsetWidth', {
                configurable: true,
                get: () => pageWidth
            });
            const item = document.createElement('div');
            item.className = 'launchpad-item';
            item.dataset.id = `item-${i}`;
            item.tabIndex = 0;
            page.appendChild(item);
            this._dom.pagesContainer.appendChild(page);
        }
        this._dom.pagesContainer.classList.toggle('paginated', count > 1);
        this._renderIndicator();
        this._ensureScrollSnapPager();
    }

    destroy() {
        this._scrollSnapPager?.destroy();
        this._scrollSnapPager = null;
        this._scrollSnapPagerEl = null;
        this._timers.destroy();
    }
}

installLaunchpadGridMethods(LaunchpadPageHarness);

describe('Launchpad native scroll-snap paging, alignment & visual stage contracts', () => {
    let harness;
    let rafCallbacks;
    let runNextFrame;

    beforeEach(() => {
        vi.useFakeTimers();
        rafCallbacks = [];
        runNextFrame = () => rafCallbacks.shift()?.();
        vi.spyOn(store, 'getPageCount').mockReturnValue(4);
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn((callback) => {
                rafCallbacks.push(callback);
                return rafCallbacks.length;
            })
        );
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        harness = new LaunchpadPageHarness();
        harness.mountPages();
    });

    afterEach(() => {
        harness?.destroy();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('smoothly scrolls by centered stage width on adjacent page navigation', () => {
        harness._state.currentPage = 1;

        harness._goToPage(2);

        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenCalledWith({
            left: 1800,
            top: 0,
            behavior: 'smooth'
        });
        expect(harness._dom.pagesContainer.querySelector('.wrap-clone')).toBeNull();
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.pagesContainer
                .querySelector('[data-page="2"]')
                .getAttribute('aria-current')
        ).toBe('page');
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="1"]').classList.contains('active')
        ).toBe(false);
        expect(
            harness._dom.indicator
                .querySelector('.page-dot[data-page-index="2"]')
                .classList.contains('active')
        ).toBe(true);
    });

    it('jumps instantaneously without clones on wrap-around and animate:false navigation', () => {
        harness._state.currentPage = 0;

        harness._goToPage(-1);
        expect(harness._state.currentPage).toBe(3);
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenLastCalledWith({
            left: 2700,
            top: 0,
            behavior: 'instant'
        });
        expect(harness._dom.pagesContainer.scrollLeft).toBe(2700);
        expect(harness._dom.pagesContainer.children).toHaveLength(4);
        expect(harness._dom.pagesContainer.querySelector('.wrap-clone')).toBeNull();
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="3"]').classList.contains('active')
        ).toBe(true);

        harness._goToPage(4);
        expect(harness._state.currentPage).toBe(0);
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenLastCalledWith({
            left: 0,
            top: 0,
            behavior: 'instant'
        });
        expect(harness._dom.pagesContainer.scrollLeft).toBe(0);
        expect(harness._dom.pagesContainer.querySelector('.wrap-clone')).toBeNull();

        harness._goToPage(2, { force: true, animate: false });
        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenLastCalledWith({
            left: 1800,
            top: 0,
            behavior: 'instant'
        });
    });

    it('updates active page and indicator dots live from native compositor scroll events', () => {
        harness._goToPage(0, { force: true, animate: false });

        harness._dom.pagesContainer.scrollLeft = 1800;
        harness._dom.pagesContainer.dispatchEvent(new Event('scroll'));
        runNextFrame();

        expect(harness._state.currentPage).toBe(2);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.indicator
                .querySelector('.page-dot[data-page-index="2"]')
                .classList.contains('active')
        ).toBe(true);
    });

    it('enforces 900px centered scroll-snap stage, feathered mask, sparse alignment, and low-cost compositor rules', () => {
        const css = [
            fs.readFileSync(`${process.cwd()}/styles/base/tokens.css`, 'utf8'),
            fs.readFileSync(`${process.cwd()}/styles/domains/launchpad.css`, 'utf8')
        ].join('\n');

        const containerMatch = css.match(/(?:^|\n)\.launchpad-container\s*\{([^}]*)\}/);
        expect(containerMatch).not.toBeNull();
        expect(containerMatch[1]).toContain('container-type: inline-size;');
        expect(containerMatch[1]).toContain('transform: scale(1.045);');

        const wrapperMatch = css.match(/(?:^|\n)\.launchpad-pages-wrapper\s*\{([^}]*)\}/);
        expect(wrapperMatch).not.toBeNull();
        expect(wrapperMatch[1]).toContain('--lp-stage-width: min(100cqi, var(--lp-max-width, 900px));');
        expect(wrapperMatch[1]).toContain('--lp-edge-feather: min(32px, var(--lp-stage-inset));');
        expect(wrapperMatch[1]).toContain('mask-image: linear-gradient(');
        expect(wrapperMatch[1]).toContain('rgb(0 0 0 / 0.32)');

        const pagesMatch = css.match(/(?:^|\n)\.launchpad-pages\s*\{([^}]*)\}/);
        expect(pagesMatch).not.toBeNull();
        expect(pagesMatch[1]).toContain('display: grid;');
        expect(pagesMatch[1]).toContain('grid-auto-flow: column;');
        expect(pagesMatch[1]).toContain('align-items: stretch;');
        expect(pagesMatch[1]).toContain('align-content: center;');
        expect(pagesMatch[1]).toContain('scroll-snap-type: x mandatory;');
        expect(pagesMatch[1]).toContain('overscroll-behavior-x: contain;');

        const pageMatch = css.match(/(?:^|\n)\.launchpad-page\s*\{([^}]*)\}/);
        expect(pageMatch).not.toBeNull();
        expect(pageMatch[1]).toContain('scroll-snap-align: center;');
        expect(pageMatch[1]).toContain('scroll-snap-stop: always;');

        const paginatedMatch = css.match(/(?:^|\n)\.launchpad-pages\.paginated \.launchpad-page\s*\{([^}]*)\}/);
        expect(paginatedMatch).not.toBeNull();
        expect(paginatedMatch[1]).toContain('justify-items: center;');
        expect(paginatedMatch[1]).toContain('align-content: start;');
        expect(paginatedMatch[1]).not.toContain('transform: scale');

        const inactiveMatch = css.match(
            /(?:^|\n)\.launchpad-pages\.paginated \.launchpad-page:not\(\.active\)\s*\{([^}]*)\}/
        );
        expect(inactiveMatch).not.toBeNull();
        expect(inactiveMatch[1]).toContain('pointer-events: none;');

        const iconMatch = css.match(/(?:^|\n)\.launchpad-icon\s*\{([^}]*)\}/);
        expect(iconMatch).not.toBeNull();
        expect(iconMatch[1]).not.toContain('filter: drop-shadow');

        const folderIconMatch = css.match(/(?:^|\n)\.launchpad-folder-icon\s*\{([^}]*)\}/);
        expect(folderIconMatch).not.toBeNull();
        expect(folderIconMatch[1]).not.toContain('backdrop-filter');

        expect(css).toContain('--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);');
        expect(css).toContain('transform 280ms var(--ease-out-expo)');
        expect(css).toContain('--launchpad-page-transition-duration: 320ms;');
    });
});
