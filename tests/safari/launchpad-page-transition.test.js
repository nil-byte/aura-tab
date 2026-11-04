import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { store } from '../../scripts/domains/quicklinks/store.js';
import { TimerManager } from '../../scripts/platform/lifecycle.js';
import { installLaunchpadGridMethods } from '../../scripts/domains/quicklinks/launchpad-grid.js';
import { installLaunchpadPagerMethods } from '../../scripts/domains/quicklinks/launchpad-pager.js';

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
installLaunchpadPagerMethods(LaunchpadPageHarness);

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

    const offset = () => Number.parseFloat(/translate3d\((-?[\d.]+)px/.exec(harness._dom.pagesContainer.style.transform)?.[1] ?? 'NaN');
    const settle = () => {
        let now = 0;
        for (let i = 0; i < 200 && rafCallbacks.length; i++) {
            now += 16;
            rafCallbacks.shift()?.(now);
        }
    };

    it('glides to the target page on a spring', () => {
        harness._state.currentPage = 1;
        harness._goToPage(1, { force: true, animate: false });

        harness._goToPage(2);

        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')).toBe(true);
        expect(harness._dom.pagesContainer.querySelector('[data-page="1"]').classList.contains('active')).toBe(false);
        rafCallbacks.shift()?.(0);
        rafCallbacks.shift()?.(16);
        const midway = offset();
        expect(midway).toBeLessThan(-1000);
        expect(midway).toBeGreaterThan(-2000);
        settle();
        expect(offset()).toBeCloseTo(-2000, 0);
    });

    it('jumps without animation when asked', () => {
        harness._goToPage(3, { animate: false });

        expect(offset()).toBe(-3000);
        expect(rafCallbacks).toHaveLength(0);
    });

    it('wraps around from the first page to the last and back', () => {
        harness._state.currentPage = 0;
        harness._goToPage(-1);
        expect(harness._state.currentPage).toBe(3);
        settle();
        expect(offset()).toBeCloseTo(-3000, 0);

        harness._goToPage(4);
        expect(harness._state.currentPage).toBe(0);
        settle();
        expect(offset()).toBeCloseTo(0, 0);
    });

    it('turns one page on a drag released past halfway, and rubber-bands at the edges', () => {
        harness._goToPage(0, { force: true, animate: false });
        harness._state.isOpen = true;

        harness._pagerBeginDrag();
        harness._pagerDragTo(300);
        expect(offset()).toBeGreaterThan(0);
        expect(offset()).toBeLessThan(300);

        harness._pagerDragTo(-1800);
        expect(offset()).toBe(-1000);
        harness._pagerRelease(0);
        expect(harness._state.currentPage).toBe(1);
        settle();
        expect(offset()).toBeCloseTo(-1000, 0);
    });

    it('a drag interrupts a settle in flight and continues from where the pages are', () => {
        harness._goToPage(0, { force: true, animate: false });
        harness._goToPage(1);
        rafCallbacks.shift()?.(0);
        rafCallbacks.shift()?.(16);
        const inFlight = offset();

        harness._pagerBeginDrag();
        harness._pagerDragTo(0);
        expect(offset()).toBeCloseTo(inFlight, 6);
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
        // Paging is a JS spring moving the pages by transform; touch drags belong to it.
        expect(css).toMatch(/\.launchpad-pages-wrapper\s*\{[^}]*overflow:\s*hidden;[^}]*touch-action:\s*pan-y;/s);
    });
});
