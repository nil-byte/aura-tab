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
        this._wheelPager?.destroy();
        this._wheelPager = null;
        this._timers.destroy();
    }
}

installLaunchpadGridMethods(LaunchpadPageHarness);

describe('Launchpad GPU transition, wrap bridge & layout', () => {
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

    it('animates a one-page loop bridge when circular navigation wraps from first to last page', () => {
        harness._state.currentPage = 0;

        harness._goToPage(-1);

        expect(harness._state.currentPage).toBe(3);
        expect(harness._dom.pagesContainer.children).toHaveLength(5);
        expect(harness._dom.pagesContainer.firstElementChild.classList.contains('wrap-clone')).toBe(
            true
        );
        expect(harness._dom.pagesContainer.firstElementChild.classList.contains('active')).toBe(
            true
        );
        expect(harness._dom.pagesContainer.firstElementChild.getAttribute('aria-hidden')).toBe(
            'true'
        );
        expect(harness._dom.pagesContainer.firstElementChild.hasAttribute('data-page')).toBe(false);
        expect(
            harness._dom.pagesContainer.firstElementChild
                .querySelector('.launchpad-item')
                ?.hasAttribute('data-id')
        ).toBe(false);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(-100%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(true);
        expect(
            harness._dom.pagesContainer
                .querySelector('.launchpad-page[data-page="3"]')
                ?.classList.contains('wrap-clone')
        ).toBe(false);
        expect(
            harness._dom.pagesContainer
                .querySelector('.launchpad-item[data-id="item-3"]')
                ?.closest('.wrap-clone')
        ).toBeNull();

        runNextFrame();

        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(0%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('animating')).toBe(true);
        expect(harness._dom.pagesContainer.classList.contains('looping')).toBe(true);
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(false);
        expect(harness._dom.pagesContainer.style.transition).toBe('');

        vi.advanceTimersByTime(400);

        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(-300%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('animating')).toBe(false);
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(true);
        expect(harness._dom.pagesContainer.style.transition).toBe('none');
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="3"]').classList.contains('active')
        ).toBe(true);
        expect(harness._dom.pagesContainer.querySelector('.wrap-clone')).toBeNull();

        runNextFrame();
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(false);
        expect(harness._dom.pagesContainer.style.transition).toBe('');
    });

    it('animates a one-page loop bridge when circular navigation wraps from last to first page', () => {
        harness._state.currentPage = 3;

        harness._goToPage(4);

        expect(harness._state.currentPage).toBe(0);
        expect(harness._dom.pagesContainer.children).toHaveLength(5);
        expect(harness._dom.pagesContainer.lastElementChild.classList.contains('wrap-clone')).toBe(
            true
        );
        expect(harness._dom.pagesContainer.lastElementChild.classList.contains('active')).toBe(
            true
        );
        expect(harness._dom.pagesContainer.lastElementChild.getAttribute('aria-hidden')).toBe(
            'true'
        );
        expect(harness._dom.pagesContainer.lastElementChild.hasAttribute('data-page')).toBe(false);
        expect(
            harness._dom.pagesContainer.lastElementChild
                .querySelector('.launchpad-item')
                ?.hasAttribute('data-id')
        ).toBe(false);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(-400%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('animating')).toBe(true);
        expect(harness._dom.pagesContainer.classList.contains('looping')).toBe(true);
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(false);
        expect(harness._dom.pagesContainer.style.transition).toBe('');
        expect(
            harness._dom.pagesContainer
                .querySelector('.launchpad-page[data-page="0"]')
                ?.classList.contains('wrap-clone')
        ).toBe(false);
        expect(
            harness._dom.pagesContainer
                .querySelector('.launchpad-item[data-id="item-0"]')
                ?.closest('.wrap-clone')
        ).toBeNull();

        vi.advanceTimersByTime(400);

        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(0%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('animating')).toBe(false);
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(true);
        expect(harness._dom.pagesContainer.style.transition).toBe('none');
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="0"]').classList.contains('active')
        ).toBe(true);
        expect(harness._dom.pagesContainer.querySelector('.wrap-clone')).toBeNull();
    });

    it('keeps adjacent page movement animated and supports instant jumps', () => {
        harness._state.currentPage = 1;

        harness._goToPage(2);

        expect(harness._state.currentPage).toBe(2);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(-200%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('animating')).toBe(true);
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(false);
        expect(harness._dom.pagesContainer.style.transition).toBe('');
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="2"]').classList.contains('active')
        ).toBe(true);
        expect(
            harness._dom.pagesContainer.querySelector('[data-page="1"]').classList.contains('active')
        ).toBe(false);
        expect(
            harness._dom.indicator
                .querySelector('.page-dot[data-page-index="2"]')
                .classList.contains('active')
        ).toBe(true);

        harness._goToPage(0, { force: true, animate: false });
        expect(harness._state.currentPage).toBe(0);
        expect(harness._dom.pagesContainer.style.transform).toBe('translate3d(0%, 0, 0)');
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(true);
        expect(harness._dom.pagesContainer.style.transition).toBe('none');

        runNextFrame();
        expect(harness._dom.pagesContainer.classList.contains('jumping')).toBe(false);
        expect(harness._dom.pagesContainer.style.transition).toBe('');
    });

    it('preserves restrained 900px viewport range, sparse page alignment, and wrap-bridge CSS rules', () => {
        const css = [
            fs.readFileSync(`${process.cwd()}/styles/base/tokens.css`, 'utf8'),
            fs.readFileSync(`${process.cwd()}/styles/domains/launchpad.css`, 'utf8')
        ].join('\n');

        const wrapperMatch = css.match(/\.launchpad-pages-wrapper\s*\{([^}]*)\}/);
        expect(wrapperMatch).not.toBeNull();
        expect(wrapperMatch[1]).toContain('max-width: var(--lp-max-width, 900px);');
        expect(wrapperMatch[1]).toContain('overscroll-behavior-x: contain;');

        const pagesMatch = css.match(/\.launchpad-pages\s*\{([^}]*)\}/);
        expect(pagesMatch).not.toBeNull();
        expect(pagesMatch[1]).toContain('align-items: stretch;');
        expect(pagesMatch[1]).toContain(
            'transition: transform var(--launchpad-page-transition-duration) var(--launchpad-page-transition-ease);'
        );

        const paginatedMatch = css.match(/\.launchpad-pages\.paginated \.launchpad-page\s*\{([^}]*)\}/);
        expect(paginatedMatch).not.toBeNull();
        expect(paginatedMatch[1]).toContain('justify-items: center;');
        expect(paginatedMatch[1]).toContain('align-content: start;');
        expect(paginatedMatch[1]).not.toContain('justify-items: start;');

        expect(css).toContain('--launchpad-page-transition-duration: 320ms;');
        expect(css).toContain('--launchpad-page-transition-ease: var(--ease-out-strong);');
        expect(css).toContain('.launchpad-pages.jumping');
        expect(css).toContain('.launchpad-pages.looping');
        expect(css).toContain('.launchpad-page.wrap-clone');
        expect(css).toContain('.launchpad-page.active');
    });
});
