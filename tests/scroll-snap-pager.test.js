import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createScrollSnapPager } from '../scripts/domains/quicklinks/scroll-snap-pager.js';

function createScrollerMock({ clientWidth = 1728, scrollLeft = 0 } = {}) {
    const scroller = document.createElement('div');
    let left = scrollLeft;

    Object.defineProperty(scroller, 'clientWidth', {
        configurable: true,
        get: () => clientWidth
    });
    Object.defineProperty(scroller, 'scrollLeft', {
        configurable: true,
        get: () => left,
        set: (value) => {
            left = Number(value) || 0;
        }
    });

    scroller.scrollTo = vi.fn((options) => {
        if (options && typeof options === 'object' && 'left' in options && options.behavior !== 'smooth') {
            left = Number(options.left) || 0;
        }
    });

    return {
        scroller,
        setScrollLeft(value) {
            left = value;
        },
        setClientWidth(nextWidth) {
            clientWidth = nextWidth;
        }
    };
}

describe('ScrollSnapPager', () => {
    let rafQueue = [];

    beforeEach(() => {
        vi.useFakeTimers();
        rafQueue = [];
        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn((cb) => {
                rafQueue.push(cb);
                return rafQueue.length;
            })
        );
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function flushNextRaf() {
        const next = rafQueue.shift();
        if (next) next(16);
    }

    it('registers exclusively passive listeners and never calls preventDefault on horizontal swipes', () => {
        const { scroller } = createScrollerMock();
        const wheelTarget = document.createElement('div');

        const scrollerAddSpy = vi.spyOn(scroller, 'addEventListener');
        const wheelAddSpy = vi.spyOn(wheelTarget, 'addEventListener');

        const pager = createScrollSnapPager({
            scroller,
            wheelTarget,
            getPageCount: () => 3,
            getCurrentPage: () => 0,
            getPageWidth: () => 900,
            isEnabled: () => true,
            onPageChange: vi.fn()
        });

        expect(scrollerAddSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
        for (const [, , opts] of scrollerAddSpy.mock.calls) {
            expect(opts).toEqual({ passive: true });
        }
        expect(wheelAddSpy).toHaveBeenCalledWith('wheel', expect.any(Function), { passive: true });

        const horizontalWheel = new Event('wheel', { cancelable: true });
        Object.defineProperty(horizontalWheel, 'deltaX', { value: 28 });
        Object.defineProperty(horizontalWheel, 'deltaY', { value: 0 });
        const preventSpy = vi.spyOn(horizontalWheel, 'preventDefault');
        wheelTarget.dispatchEvent(horizontalWheel);

        expect(horizontalWheel.defaultPrevented).toBe(false);
        expect(preventSpy).not.toHaveBeenCalled();

        pager.destroy();
    });

    it('uses custom getPageWidth stride for scrolling and live scroll-position sync', () => {
        const { scroller, setScrollLeft } = createScrollerMock({ clientWidth: 1728 });
        let currentPage = 0;
        const onPageChange = vi.fn((next) => {
            currentPage = next;
        });

        const pager = createScrollSnapPager({
            scroller,
            getPageCount: () => 4,
            getCurrentPage: () => currentPage,
            getPageWidth: () => 900,
            isEnabled: () => true,
            onPageChange,
            prefersReducedMotion: () => false
        });

        pager.scrollToPage(1, { animate: true });
        expect(scroller.scrollTo).toHaveBeenLastCalledWith({
            left: 900,
            top: 0,
            behavior: 'smooth'
        });

        pager.scrollToPage(2, { animate: false });
        expect(scroller.scrollTo).toHaveBeenLastCalledWith({
            left: 1800,
            top: 0,
            behavior: 'instant'
        });
        expect(scroller.scrollLeft).toBe(1800);

        // Even though clientWidth is 1728, scrollLeft=900 maps to page 1 under 900px stride (not page 0)
        currentPage = 0;
        setScrollLeft(900);
        scroller.dispatchEvent(new Event('scroll'));
        flushNextRaf();
        expect(onPageChange).toHaveBeenCalledWith(1);

        pager.destroy();
    });

    it('forces instant scroll when prefers-reduced-motion matches', () => {
        const { scroller } = createScrollerMock({ clientWidth: 900 });
        const pager = createScrollSnapPager({
            scroller,
            getPageCount: () => 3,
            getCurrentPage: () => 0,
            getPageWidth: () => 900,
            isEnabled: () => true,
            onPageChange: vi.fn(),
            prefersReducedMotion: () => true
        });

        pager.scrollToPage(2, { animate: true });
        expect(scroller.scrollTo).toHaveBeenCalledWith({
            left: 1800,
            top: 0,
            behavior: 'instant'
        });
        expect(scroller.scrollLeft).toBe(1800);

        pager.destroy();
    });

    it('suppresses intermediate page flickers during programmatic smooth scroll and unlocks on interruption', () => {
        const { scroller, setScrollLeft } = createScrollerMock({ clientWidth: 900 });
        let currentPage = 0;
        const onPageChange = vi.fn((next) => {
            currentPage = next;
        });

        const pager = createScrollSnapPager({
            scroller,
            getPageCount: () => 4,
            getCurrentPage: () => currentPage,
            getPageWidth: () => 900,
            isEnabled: () => true,
            onPageChange,
            prefersReducedMotion: () => false
        });

        pager.scrollToPage(3, { animate: true });

        // Intermediate scroll frames at pages 1 & 2 should not trigger intermediate dot jumps
        setScrollLeft(900);
        scroller.dispatchEvent(new Event('scroll'));
        flushNextRaf();
        setScrollLeft(1800);
        scroller.dispatchEvent(new Event('scroll'));
        flushNextRaf();
        expect(onPageChange).not.toHaveBeenCalled();

        // Arriving at target unlocks and notifies
        setScrollLeft(2700);
        scroller.dispatchEvent(new Event('scroll'));
        flushNextRaf();
        expect(onPageChange).toHaveBeenCalledTimes(1);
        expect(onPageChange).toHaveBeenCalledWith(3);

        // User pointerdown interrupts a smooth glide immediately
        pager.scrollToPage(0, { animate: true });
        setScrollLeft(1800);
        scroller.dispatchEvent(new Event('pointerdown'));
        scroller.dispatchEvent(new Event('scrollend'));
        expect(onPageChange).toHaveBeenLastCalledWith(2);

        pager.destroy();
    });

    it('re-aligns scrollLeft via ResizeObserver when viewport or page stride changes', () => {
        const { scroller, setClientWidth } = createScrollerMock({ clientWidth: 1728 });
        let stageWidth = 900;
        let currentPage = 2;

        let observerCallback = null;
        const observeSpy = vi.fn();
        const disconnectSpy = vi.fn();
        vi.stubGlobal(
            'ResizeObserver',
            class MockResizeObserver {
                constructor(cb) {
                    observerCallback = cb;
                }
                observe(target) {
                    observeSpy(target);
                }
                disconnect() {
                    disconnectSpy();
                }
            }
        );

        const pager = createScrollSnapPager({
            scroller,
            getPageCount: () => 4,
            getCurrentPage: () => currentPage,
            getPageWidth: () => stageWidth,
            isEnabled: () => true,
            onPageChange: vi.fn(),
            prefersReducedMotion: () => false
        });

        expect(observeSpy).toHaveBeenCalledWith(scroller);

        // Resize to narrow viewport (< 900px) so stride becomes 760px
        setClientWidth(760);
        stageWidth = 760;
        observerCallback?.();

        expect(scroller.scrollTo).toHaveBeenLastCalledWith({
            left: 1520,
            top: 0,
            behavior: 'instant'
        });
        expect(scroller.scrollLeft).toBe(1520);

        pager.destroy();
        expect(disconnectSpy).toHaveBeenCalledTimes(1);
    });

    it('handles discrete vertical mouse wheel paging with bounds, cooldown, and reversal', () => {
        const { scroller } = createScrollerMock({ clientWidth: 900 });
        let nowMs = 1000;
        let currentPage = 0;
        const onPageChange = vi.fn((next) => {
            currentPage = next;
        });

        const pager = createScrollSnapPager({
            scroller,
            getPageCount: () => 3,
            getCurrentPage: () => currentPage,
            getPageWidth: () => 900,
            isEnabled: () => true,
            onPageChange,
            prefersReducedMotion: () => false,
            now: () => nowMs
        });

        function fireWheel({ deltaX = 0, deltaY = 0, deltaMode = 0 } = {}) {
            const ev = new Event('wheel');
            Object.defineProperty(ev, 'deltaX', { value: deltaX });
            Object.defineProperty(ev, 'deltaY', { value: deltaY });
            Object.defineProperty(ev, 'deltaMode', { value: deltaMode });
            scroller.dispatchEvent(ev);
        }

        // Line-mode vertical wheel notch (>= 40px) advances page 0 -> 1
        fireWheel({ deltaY: 3, deltaMode: 1 });
        expect(onPageChange).toHaveBeenCalledWith(1);
        expect(scroller.scrollTo).toHaveBeenLastCalledWith({
            left: 900,
            top: 0,
            behavior: 'smooth'
        });

        // Rapid same-direction noise within cooldown is ignored
        nowMs += 60;
        fireWheel({ deltaY: 120 });
        expect(onPageChange).toHaveBeenCalledTimes(1);

        // Immediate reverse notch bypasses cooldown and retreats 1 -> 0
        nowMs += 30;
        fireWheel({ deltaY: -60 });
        expect(onPageChange).toHaveBeenLastCalledWith(0);

        // Clamps cleanly at page 0 when wheeling backward
        nowMs += 400;
        fireWheel({ deltaY: -80 });
        expect(onPageChange).toHaveBeenCalledTimes(2);

        pager.destroy();
    });

    it('cleans up all listeners and timers on destroy', () => {
        const { scroller } = createScrollerMock({ clientWidth: 900 });
        const wheelTarget = document.createElement('div');
        const scrollerRemoveSpy = vi.spyOn(scroller, 'removeEventListener');
        const wheelRemoveSpy = vi.spyOn(wheelTarget, 'removeEventListener');
        const onPageChange = vi.fn();

        const pager = createScrollSnapPager({
            scroller,
            wheelTarget,
            getPageCount: () => 3,
            getCurrentPage: () => 0,
            getPageWidth: () => 900,
            isEnabled: () => true,
            onPageChange
        });

        scroller.scrollLeft = 900;
        scroller.dispatchEvent(new Event('scroll'));
        pager.destroy();

        vi.advanceTimersByTime(500);
        expect(onPageChange).not.toHaveBeenCalled();
        expect(scrollerRemoveSpy).toHaveBeenCalledTimes(4);
        expect(wheelRemoveSpy).toHaveBeenCalledWith('wheel', expect.any(Function));
    });
});
