import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { store } from '../../scripts/domains/quicklinks/store.js';
import { TimerManager } from '../../scripts/platform/lifecycle.js';
import { installLaunchpadGridMethods } from '../../scripts/domains/quicklinks/launchpad-grid.js';

class LaunchpadPageHarness {
    constructor() {
        this._state = {
            isDestroyed: false,
            isOpen: true,
            currentPage: 0
        };
        this._dom = {
            pagesWrapper: document.createElement('div'),
            pagesContainer: document.createElement('div'),
            indicator: document.createElement('div')
        };
        this._dom.pagesWrapper.appendChild(this._dom.pagesContainer);
        Object.defineProperty(this._dom.pagesWrapper, 'clientWidth', { value: 1000 });
        this._dom.pagesWrapper.scrollTo = vi.fn(({ left }) => {
            this._dom.pagesWrapper.scrollLeft = left;
        });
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
    }

    destroy() {
        this._timers.destroy();
    }
}

installLaunchpadGridMethods(LaunchpadPageHarness);

describe('Launchpad page transitions', () => {
    let harness;
    let rafCallbacks;
    let runNextFrame;

    beforeEach(() => {
        vi.useFakeTimers();
        rafCallbacks = [];
        runNextFrame = () => rafCallbacks.shift()?.();
        vi.spyOn(store, 'getPageCount').mockReturnValue(4);
        vi.stubGlobal('requestAnimationFrame', vi.fn((callback) => {
            rafCallbacks.push(callback);
            return rafCallbacks.length;
        }));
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

    it('scrolls the native pager smoothly to the target page', () => {
        harness._state.currentPage = 1;

        harness._goToPage(2);

        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesWrapper.scrollTo).toHaveBeenLastCalledWith({ left: 2000, behavior: 'smooth' });
        expect(harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')).toBe(true);
        expect(harness._dom.pagesContainer.querySelector('[data-page="1"]').classList.contains('active')).toBe(false);
    });

    it('jumps without animation when asked', () => {
        harness._goToPage(3, { animate: false });

        expect(harness._dom.pagesWrapper.scrollTo).toHaveBeenLastCalledWith({ left: 3000, behavior: 'instant' });
    });

    it('wraps around from the first page to the last and back', () => {
        harness._state.currentPage = 0;
        harness._goToPage(-1);
        expect(harness._state.currentPage).toBe(3);
        expect(harness._dom.pagesWrapper.scrollTo).toHaveBeenLastCalledWith({ left: 3000, behavior: 'smooth' });

        harness._goToPage(4);
        expect(harness._state.currentPage).toBe(0);
        expect(harness._dom.pagesWrapper.scrollTo).toHaveBeenLastCalledWith({ left: 0, behavior: 'smooth' });
    });

    it('follows native swipes: the nearest page becomes current as the scroller moves', () => {
        harness._dom.pagesWrapper.scrollLeft = 1480;
        harness._handlePagesScroll();
        runNextFrame();

        expect(harness._state.currentPage).toBe(1);
        expect(harness._dom.pagesContainer.querySelector('[data-page="1"]').classList.contains('active')).toBe(true);
    });

    it('does not flicker through intermediate pages during a programmatic scroll', () => {
        harness._state.currentPage = 3;
        harness._goToPage(4);
        expect(harness._state.currentPage).toBe(0);

        harness._dom.pagesWrapper.scrollLeft = 2000;
        harness._handlePagesScroll();
        runNextFrame();
        expect(harness._state.currentPage).toBe(0);

        harness._dom.pagesWrapper.scrollLeft = 0;
        harness._handlePagesScroll();
        runNextFrame();
        expect(harness._state.currentPage).toBe(0);
        expect(harness._programmaticScroll).toBeNull();
    });

    it('uses dedicated non-overshooting motion tokens for normal page switches', () => {
        const css = fs.readFileSync(`${process.cwd()}/styles/bundle.css`, 'utf8');

        // Spring sampled with damping ratio 1 (see scripts/shared/motion.js); cubic-bezier fallback.
        expect(css).toContain('--launchpad-page-transition-duration: var(--spring-page-duration);');
        expect(css).toContain('--launchpad-page-transition-ease: var(--spring-page);');
        expect(css).toContain('--spring-page: var(--ease-out-strong);');
        const pageCurve = css.match(/--spring-page: linear\(([^)]*)\)/);
        expect(pageCurve).toBeTruthy();
        const points = pageCurve[1].split(',').map(Number);
        expect(Math.max(...points)).toBeLessThanOrEqual(1);
        expect(css).toContain('.launchpad-page.active');
        // Paging is a native scroll-snap scroller.
        expect(css).toMatch(/\.launchpad-pages-wrapper\s*\{[^}]*overflow-x:\s*auto;[^}]*scroll-snap-type:\s*x mandatory;[^}]*overscroll-behavior-x:\s*contain;/s);
        expect(css).toMatch(/\.launchpad-page\s*\{[^}]*scroll-snap-align:\s*start;[^}]*scroll-snap-stop:\s*always;/s);
    });
});
