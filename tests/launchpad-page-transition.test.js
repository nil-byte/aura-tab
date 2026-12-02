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
        const pagesContainer = document.createElement('div');
        const indicator = document.createElement('div');
        container.appendChild(pagesContainer);
        container.appendChild(indicator);

        let scrollLeftValue = 0;
        Object.defineProperty(pagesContainer, 'clientWidth', {
            configurable: true,
            value: 1000
        });
        Object.defineProperty(pagesContainer, 'scrollLeft', {
            configurable: true,
            get: () => scrollLeftValue,
            set: (next) => {
                scrollLeftValue = Number(next) || 0;
            }
        });
        pagesContainer.scrollTo = vi.fn((arg) => {
            if (arg && typeof arg === 'object' && Number.isFinite(arg.left)) {
                scrollLeftValue = arg.left;
            }
        });

        this._dom = {
            container,
            pagesContainer,
            indicator
        };
        this._timers = new TimerManager();
        this._config = {
            MOTION: {
                pageAnimationMs: 400
            }
        };
    }

    mountPages(count = 4) {
        this._dom.pagesContainer.replaceChildren();
        for (let i = 0; i < count; i++) {
            const page = document.createElement('div');
            page.className = 'launchpad-page';
            page.dataset.page = String(i);
            const item = document.createElement('div');
            item.className = 'launchpad-item';
            item.dataset.id = `item-${i}`;
            item.tabIndex = 0;
            page.appendChild(item);
            this._dom.pagesContainer.appendChild(page);
        }
        this._renderIndicator();
    }

    destroy() {
        this._scrollSnapPager?.destroy();
        this._scrollSnapPager = null;
        this._timers.destroy();
    }
}

installLaunchpadGridMethods(LaunchpadPageHarness);

describe('Launchpad native scroll-snap page transitions', () => {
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

    it('scrolls to wrapped target page on circular backward navigation (-1 -> last page)', () => {
        harness._state.currentPage = 0;

        harness._goToPage(-1);

        expect(harness._state.currentPage).toBe(3);
        expect(harness._dom.pagesContainer.children).toHaveLength(4);
        expect(harness._dom.pagesContainer.querySelector('.wrap-clone')).toBeNull();
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenCalledWith({
            left: 3000,
            top: 0,
            behavior: 'smooth'
        });
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="3"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="3"]').getAttribute('aria-current')
        ).toBe('page');
        expect(
            harness._dom.indicator.querySelector('.page-dot[data-page-index="3"]').classList.contains('active')
        ).toBe(true);
    });

    it('scrolls to page 0 cleanly on circular forward navigation (4 -> first page)', () => {
        harness._state.currentPage = 3;

        harness._goToPage(4);

        expect(harness._state.currentPage).toBe(0);
        expect(harness._dom.pagesContainer.children).toHaveLength(4);
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenCalledWith({
            left: 0,
            top: 0,
            behavior: 'smooth'
        });
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="0"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="0"]').getAttribute('aria-current')
        ).toBe('page');
        expect(
            harness._dom.indicator.querySelector('.page-dot[data-page-index="0"]').classList.contains('active')
        ).toBe(true);
    });

    it('supports adjacent animated switches and instant resets', () => {
        harness._state.currentPage = 1;

        harness._goToPage(2);

        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenCalledWith({
            left: 2000,
            top: 0,
            behavior: 'smooth'
        });
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="1"]').classList.contains('active')
        ).toBe(false);

        harness._goToPage(0, { force: true, animate: false });
        expect(harness._state.currentPage).toBe(0);
        expect(harness._dom.pagesContainer.scrollTo).toHaveBeenLastCalledWith({
            left: 0,
            top: 0,
            behavior: 'instant'
        });
    });

    it('syncs currentPage, active class, and dots from native user scroll without calling scrollTo', () => {
        harness._ensureScrollSnapPager();
        harness._dom.pagesContainer.scrollTo.mockClear();

        harness._dom.pagesContainer.scrollLeft = 2000;
        harness._dom.pagesContainer.dispatchEvent(new Event('scroll'));
        runNextFrame();

        expect(harness._state.currentPage).toBe(2);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').getAttribute('aria-current')
        ).toBe('page');
        expect(
            harness._dom.indicator.querySelector('.page-dot[data-page-index="2"]').classList.contains('active')
        ).toBe(true);
        expect(harness._dom.pagesContainer.scrollTo).not.toHaveBeenCalled();
    });

    it('configures native CSS scroll-snap properties and preserves Launchpad motion tokens', () => {
        const css = [
            fs.readFileSync(`${process.cwd()}/styles/base/tokens.css`, 'utf8'),
            fs.readFileSync(`${process.cwd()}/styles/domains/launchpad.css`, 'utf8')
        ].join('\n');

        expect(css).toContain('scroll-snap-type: x mandatory;');
        expect(css).toContain('scroll-snap-align: center;');
        expect(css).toContain('scroll-snap-stop: always;');
        expect(css).toContain('overscroll-behavior-x: contain;');
        expect(css).toContain('scrollbar-width: none;');
        expect(css).toContain('--launchpad-page-transition-duration: 320ms;');
        expect(css).toContain('--launchpad-page-transition-ease: var(--ease-out-strong);');
        expect(css).toContain('.launchpad-page.active');
    });
});
