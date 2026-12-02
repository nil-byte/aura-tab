import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScrollSnapPager } from '../scripts/domains/quicklinks/scroll-snap-pager.js';

function createMockScroller(initialWidth = 1000) {
    const el = document.createElement('div');
    let width = initialWidth;
    let scrollLeftValue = 0;

    Object.defineProperty(el, 'clientWidth', {
        configurable: true,
        get: () => width,
        set: (next) => {
            width = next;
        }
    });

    Object.defineProperty(el, 'scrollLeft', {
        configurable: true,
        get: () => scrollLeftValue,
        set: (next) => {
            scrollLeftValue = Number(next) || 0;
        }
    });

    const scrollToSpy = vi.fn((arg) => {
        if (arg && typeof arg === 'object' && Number.isFinite(arg.left)) {
            scrollLeftValue = arg.left;
        }
    });
    el.scrollTo = scrollToSpy;

    return {
        el,
        scrollToSpy,
        setWidth(next) {
            width = next;
        },
        setRawScrollLeft(next) {
            scrollLeftValue = next;
        }
    };
}

function createWheelEvent(deltaX, deltaY = 0, extra = {}) {
    return {
        deltaX,
        deltaY,
        deltaMode: 0,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...extra
    };
}

describe('createScrollSnapPager native compositor architecture', () => {
    let nowMs = 0;
    let rafQueue = [];
    let rafIdCounter = 0;
    let cancelledRafIds = [];
    let resizeObservers = [];

    beforeEach(() => {
        vi.useFakeTimers();
        nowMs = 1000;
        rafQueue = [];
        rafIdCounter = 0;
        cancelledRafIds = [];
        resizeObservers = [];

        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn((cb) => {
                const id = ++rafIdCounter;
                rafQueue.push({ id, cb });
                return id;
            })
        );
        vi.stubGlobal(
            'cancelAnimationFrame',
            vi.fn((id) => {
                cancelledRafIds.push(id);
                rafQueue = rafQueue.filter((entry) => entry.id !== id);
            })
        );

        class FakeResizeObserver {
            constructor(callback) {
                this.callback = callback;
                this.observe = vi.fn();
                this.disconnect = vi.fn();
                resizeObservers.push(this);
            }
            trigger() {
                this.callback([], this);
            }
        }
        vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    function flushRaf() {
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const entry of batch) {
            entry.cb(nowMs);
        }
    }

    function setupPager(overrides = {}) {
        const mock = createMockScroller(overrides.width ?? 1000);
        const wheelTarget = overrides.separateWheelTarget ? document.createElement('div') : mock.el;
        let currentPage = overrides.initialPage ?? 0;
        const pageCount = overrides.pageCount ?? 4;
        const pageChanges = [];

        const scrollerAddSpy = vi.spyOn(mock.el, 'addEventListener');
        const wheelAddSpy = vi.spyOn(wheelTarget, 'addEventListener');
        const scrollerRemoveSpy = vi.spyOn(mock.el, 'removeEventListener');
        const wheelRemoveSpy = vi.spyOn(wheelTarget, 'removeEventListener');

        const pager = createScrollSnapPager({
            scroller: mock.el,
            wheelTarget,
            getPageCount: () => pageCount,
            getCurrentPage: () => currentPage,
            isEnabled: overrides.isEnabled ?? (() => true),
            onPageChange: (next) => {
                pageChanges.push(next);
                currentPage = next;
            },
            prefersReducedMotion: () => Boolean(overrides.reducedMotion),
            now: () => nowMs
        });

        return {
            pager,
            mock,
            wheelTarget,
            pageChanges,
            getCurrentPage: () => currentPage,
            scrollerAddSpy,
            wheelAddSpy,
            scrollerRemoveSpy,
            wheelRemoveSpy
        };
    }

    it('registers scroll, scrollend, pointerdown, touchstart, and wheel exclusively as passive listeners', () => {
        const ctx = setupPager({ separateWheelTarget: true });

        const expectedScrollerEvents = ['scroll', 'scrollend', 'pointerdown', 'touchstart'];
        for (const name of expectedScrollerEvents) {
            const call = ctx.scrollerAddSpy.mock.calls.find(([type]) => type === name);
            expect(call, `missing ${name} listener`).toBeDefined();
            expect(call[2]).toEqual({ passive: true });
        }

        const wheelCall = ctx.wheelAddSpy.mock.calls.find(([type]) => type === 'wheel');
        expect(wheelCall).toBeDefined();
        expect(wheelCall[2]).toEqual({ passive: true });

        ctx.pager.destroy();
    });

    it('never calls preventDefault or scrollTo on horizontal or diagonal trackpad wheel events', () => {
        const ctx = setupPager({ separateWheelTarget: true });

        for (const [dx, dy] of [
            [12, 0],
            [24, 3],
            [-18, -14],
            [40, 2]
        ]) {
            const ev = Object.assign(new Event('wheel', { cancelable: true }), createWheelEvent(dx, dy));
            ev.preventDefault = vi.fn();
            ctx.wheelTarget.dispatchEvent(ev);
            expect(ev.preventDefault).not.toHaveBeenCalled();
        }

        expect(ctx.mock.scrollToSpy).not.toHaveBeenCalled();
        ctx.pager.destroy();
    });

    it('syncs onPageChange passively on user scroll without ever calling scrollTo or writing scrollLeft', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 4, width: 1000 });

        ctx.mock.setRawScrollLeft(300);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        flushRaf();
        expect(ctx.pageChanges).toEqual([]);
        expect(ctx.mock.scrollToSpy).not.toHaveBeenCalled();
        expect(ctx.mock.el.scrollLeft).toBe(300);

        ctx.mock.setRawScrollLeft(650);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        flushRaf();
        expect(ctx.pageChanges).toEqual([1]);
        expect(ctx.getCurrentPage()).toBe(1);
        expect(ctx.mock.scrollToSpy).not.toHaveBeenCalled();
        expect(ctx.mock.el.scrollLeft).toBe(650);

        ctx.mock.setRawScrollLeft(1000);
        ctx.mock.el.dispatchEvent(new Event('scrollend'));
        expect(ctx.mock.scrollToSpy).not.toHaveBeenCalled();
        expect(ctx.mock.el.scrollLeft).toBe(1000);

        // Fallback idle timer also clears cleanly when scrollend isn't emitted.
        ctx.mock.setRawScrollLeft(2100);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(150);
        expect(ctx.pageChanges).toEqual([1, 2]);
        expect(ctx.mock.scrollToSpy).not.toHaveBeenCalled();
        expect(ctx.mock.el.scrollLeft).toBe(2100);

        ctx.pager.destroy();
    });

    it('locks intermediate scroll events during programmatic smooth scroll and releases on arrival or user interruption', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 4, width: 1000 });

        // Reset scrollToSpy side effect so we simulate gradual smooth frames manually.
        ctx.mock.scrollToSpy.mockImplementation(() => {});

        ctx.pager.scrollToPage(2, { animate: true });
        expect(ctx.mock.scrollToSpy).toHaveBeenCalledWith({
            left: 2000,
            top: 0,
            behavior: 'smooth'
        });

        // Intermediate scroll position while sliding over page 1 must not flicker indicators.
        ctx.mock.setRawScrollLeft(1100);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        flushRaf();
        expect(ctx.pageChanges).toEqual([]);

        // Arrival within 2px unlocks programmatic guard.
        ctx.mock.setRawScrollLeft(1999);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        flushRaf();
        expect(ctx.pageChanges).toEqual([2]);

        // Test user interruption via horizontal wheel during another smooth scroll.
        ctx.pager.scrollToPage(0, { animate: true });
        const wheelEv = Object.assign(new Event('wheel'), createWheelEvent(15, 0));
        ctx.wheelTarget.dispatchEvent(wheelEv);

        // Now even intermediate scroll position reflects immediately.
        ctx.mock.setRawScrollLeft(950);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        flushRaf();
        expect(ctx.pageChanges).toEqual([2, 1]);

        // Test interruption via touchstart.
        ctx.pager.scrollToPage(3, { animate: true });
        ctx.mock.el.dispatchEvent(new Event('touchstart'));
        ctx.mock.setRawScrollLeft(2900);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        flushRaf();
        expect(ctx.pageChanges).toEqual([2, 1, 3]);

        // Test instant alignment for animate:false and prefersReducedMotion:true.
        ctx.mock.scrollToSpy.mockClear();
        ctx.pager.scrollToPage(1, { animate: false });
        expect(ctx.mock.scrollToSpy).toHaveBeenCalledWith({
            left: 1000,
            top: 0,
            behavior: 'instant'
        });

        const reducedCtx = setupPager({ initialPage: 0, pageCount: 3, reducedMotion: true });
        reducedCtx.pager.scrollToPage(2, { animate: true });
        expect(reducedCtx.mock.scrollToSpy).toHaveBeenCalledWith({
            left: 2000,
            top: 0,
            behavior: 'instant'
        });

        ctx.pager.destroy();
        reducedCtx.pager.destroy();
    });

    it('turns one page per discrete vertical wheel gesture while throttling same-direction inertia ticks and allowing reversal', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 4, width: 1000 });

        ctx.wheelTarget.dispatchEvent(Object.assign(new Event('wheel'), createWheelEvent(0, 50)));
        expect(ctx.pageChanges).toEqual([1]);
        expect(ctx.mock.scrollToSpy).toHaveBeenLastCalledWith({
            left: 1000,
            top: 0,
            behavior: 'smooth'
        });

        // Inertia ticks within 260ms cooldown in the same direction must be ignored.
        nowMs += 30;
        ctx.wheelTarget.dispatchEvent(Object.assign(new Event('wheel'), createWheelEvent(0, 60)));
        nowMs += 30;
        ctx.wheelTarget.dispatchEvent(Object.assign(new Event('wheel'), createWheelEvent(0, 45)));
        expect(ctx.pageChanges).toEqual([1]);

        // Immediate reversal bypasses cooldown.
        nowMs += 30;
        ctx.wheelTarget.dispatchEvent(Object.assign(new Event('wheel'), createWheelEvent(0, -50)));
        expect(ctx.pageChanges).toEqual([1, 0]);
        expect(ctx.mock.scrollToSpy).toHaveBeenLastCalledWith({
            left: 0,
            top: 0,
            behavior: 'smooth'
        });

        // After cooldown + silence, vertical wheel steps cleanly again.
        nowMs += 300;
        ctx.wheelTarget.dispatchEvent(Object.assign(new Event('wheel'), createWheelEvent(0, 25)));
        nowMs += 20;
        ctx.wheelTarget.dispatchEvent(Object.assign(new Event('wheel'), createWheelEvent(0, 25)));
        expect(ctx.pageChanges).toEqual([1, 0, 1]);

        ctx.pager.destroy();
    });

    it('realigns scrollLeft instantaneously on ResizeObserver width change and syncToCurrentPage', () => {
        const ctx = setupPager({ initialPage: 2, pageCount: 4, width: 1000 });
        expect(resizeObservers).toHaveLength(1);

        ctx.mock.setWidth(1200);
        resizeObservers[0].trigger();
        expect(ctx.mock.scrollToSpy).toHaveBeenCalledWith({
            left: 2400,
            top: 0,
            behavior: 'instant'
        });
        expect(ctx.mock.el.scrollLeft).toBe(2400);

        ctx.mock.setWidth(800);
        ctx.pager.syncToCurrentPage();
        expect(ctx.mock.scrollToSpy).toHaveBeenLastCalledWith({
            left: 1600,
            top: 0,
            behavior: 'instant'
        });
        expect(ctx.mock.el.scrollLeft).toBe(1600);

        ctx.pager.destroy();
    });

    it('removes all listeners, disconnects ResizeObserver, and cancels timers/rAFs on destroy', () => {
        const ctx = setupPager({ separateWheelTarget: true });

        ctx.mock.setRawScrollLeft(1000);
        ctx.mock.el.dispatchEvent(new Event('scroll'));
        ctx.pager.destroy();

        expect(resizeObservers[0].disconnect).toHaveBeenCalledTimes(1);
        expect(cancelledRafIds.length).toBeGreaterThanOrEqual(1);

        for (const name of ['scroll', 'scrollend', 'pointerdown', 'touchstart']) {
            expect(ctx.scrollerRemoveSpy.mock.calls.some(([type]) => type === name)).toBe(true);
        }
        expect(ctx.wheelRemoveSpy.mock.calls.some(([type]) => type === 'wheel')).toBe(true);

        vi.advanceTimersByTime(1000);
        expect(ctx.pageChanges).toEqual([]);
    });
});
