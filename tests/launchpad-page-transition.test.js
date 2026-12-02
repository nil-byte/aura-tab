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
        this._wheelPager = null;
        this._wheelPagerTarget = null;

        const container = document.createElement('div');
        const pagesContainer = document.createElement('div');
        const indicator = document.createElement('div');
        container.appendChild(pagesContainer);
        container.appendChild(indicator);

        this._dom = {
            container,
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
        this._wheelPager?.destroy();
        this._wheelPager = null;
        this._timers.destroy();
    }
}

installLaunchpadGridMethods(LaunchpadPageHarness);

describe('Launchpad GPU transition & pagination layout', () => {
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

    it('animates adjacent page turns with translate3d and syncs active state & dots', () => {
        harness._state.currentPage = 1;

        harness._goToPage(2);

        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(-200%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('animating')).toBe(true);
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(false);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').getAttribute('aria-current')
        ).toBe('page');
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="1"]').classList.contains('active')
        ).toBe(false);
        expect(
            harness._dom.indicator.querySelector('.page-dot[data-page-index="2"]').classList.contains('active')
        ).toBe(true);

        vi.advanceTimersByTime(320);
        expect(harness._dom.pagesContainer.classList.contains('animating')).toBe(false);
    });

    it('supports circular wrap navigation (-1 -> last page and 4 -> first page)', () => {
        harness._state.currentPage = 0;
        harness._goToPage(-1);

        expect(harness._state.currentPage).toBe(3);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(-300%, 0, 0)');
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="3"]').classList.contains('active')
        ).toBe(true);

        harness._goToPage(4);

        expect(harness._state.currentPage).toBe(0);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(0%, 0, 0)');
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="0"]').classList.contains('active')
        ).toBe(true);
    });

    it('jumps instantaneously without transition when animate is false', () => {
        harness._state.currentPage = 0;

        harness._goToPage(2, { force: true, animate: false });

        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(-200%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(true);
        expect(harness._dom.pagesContainer.style.transition).toBe('none');

        runNextFrame();
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(false);
        expect(harness._dom.pagesContainer.style.transition).toBe('');
    });

    it('keeps sparse paginated pages top-aligned to a uniform track height and column-centered', () => {
        const css = [
            fs.readFileSync(`${process.cwd()}/styles/base/tokens.css`, 'utf8'),
            fs.readFileSync(`${process.cwd()}/styles/domains/launchpad.css`, 'utf8')
        ].join('\n');

        expect(css).toContain('align-items: stretch;');
        expect(css).toContain(
            'transition: transform var(--launchpad-page-transition-duration) var(--launchpad-page-transition-ease);'
        );

        const paginatedMatch = css.match(/\.launchpad-pages\.paginated \.launchpad-page\s*\{([^}]*)\}/);
        expect(paginatedMatch).not.toBeNull();
        expect(paginatedMatch[1]).toContain('justify-items: center;');
        expect(paginatedMatch[1]).toContain('align-content: start;');
        expect(paginatedMatch[1]).not.toContain('justify-items: start;');

        expect(css).toContain('overscroll-behavior-x: contain;');
        expect(css).toContain('--launchpad-page-transition-duration: 320ms;');
        expect(css).toContain('--launchpad-page-transition-ease: var(--ease-out-strong);');
        expect(css).toContain('.launchpad-page.active');
    });
});
