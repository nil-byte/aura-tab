import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createCriticallyDampedSpring,
    createTrackpadPager,
    projectMomentum,
    rubberband
} from '../scripts/domains/quicklinks/trackpad-pager.js';

function wheelEvent(deltaX, deltaY = 0, extra = {}) {
    return {
        deltaX,
        deltaY,
        deltaMode: 0,
        shiftKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...extra
    };
}

describe('trackpad-pager physics helpers', () => {
    it('rubberband resists overshoot progressively and never exceeds dimension', () => {
        expect(rubberband(0, 1000)).toBe(0);
        const small = rubberband(-40, 1000);
        const large = rubberband(-400, 1000);
        const huge = rubberband(-5000, 1000);
        expect(small).toBeLessThan(0);
        expect(Math.abs(small)).toBeLessThan(40);
        expect(Math.abs(large)).toBeGreaterThan(Math.abs(small));
        expect(Math.abs(large)).toBeLessThan(400);
        expect(Math.abs(huge)).toBeLessThan(1000);
    });

    it('projectMomentum scales exponentially with velocity', () => {
        expect(projectMomentum(0)).toBe(0);
        const p = projectMomentum(1000, 0.992);
        expect(p).toBeCloseTo(124, 1);
        expect(projectMomentum(-1000, 0.992)).toBeCloseTo(-124, 1);
    });

    it('critically damped spring settles monotonically without overshoot', () => {
        const spring = createCriticallyDampedSpring({ dampingRatio: 1.0, response: 0.34 });
        spring.start(0, 1000, 0, 0);
        let t = 0;
        let lastVal = 0;
        let settled = false;
        for (let i = 0; i < 60; i++) {
            t += 16;
            const res = spring.step(t);
            expect(res.value).toBeGreaterThanOrEqual(lastVal - 0.01);
            expect(res.value).toBeLessThanOrEqual(1000.01);
            lastVal = res.value;
            if (res.settled) {
                settled = true;
                break;
            }
        }
        expect(settled).toBe(true);
        expect(spring.value).toBe(1000);
    });
});

describe('createTrackpadPager gesture state machine', () => {
    let nowMs = 0;
    let rafQueue = [];

    beforeEach(() => {
        vi.useFakeTimers();
        nowMs = 1000;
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
    });

    function advanceFrame(ms = 16) {
        nowMs += ms;
        vi.advanceTimersByTime(ms);
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const cb of batch) {
            cb(nowMs);
        }
    }

    function flushSpring(maxFrames = 60) {
        for (let i = 0; i < maxFrames; i++) {
            advanceFrame(16);
            if (rafQueue.length === 0) break;
        }
    }

    function createTestPager(overrides = {}) {
        let currentPage = overrides.initialPage ?? 0;
        const pageCount = overrides.pageCount ?? 4;
        const pageWidth = overrides.pageWidth ?? 1000;
        const rendered = [];
        const commits = [];
        const settles = [];

        const pager = createTrackpadPager({
            getPageCount: () => pageCount,
            getCurrentPage: () => currentPage,
            getPageWidth: () => pageWidth,
            isEnabled: () => true,
            now: () => nowMs,
            prefersReducedMotion: () => Boolean(overrides.reducedMotion),
            stopPropagation: Boolean(overrides.stopPropagation),
            onRenderOffset: (offsetPx, width, meta) => {
                rendered.push({ offsetPx, width, ...meta });
            },
            onCommitPage: (target) => {
                commits.push(target);
                currentPage = target;
            },
            onSettleComplete: (page) => {
                settles.push(page);
                currentPage = page;
            }
        });

        return {
            pager,
            getCurrentPage: () => currentPage,
            rendered,
            commits,
            settles
        };
    }

    it('tracks slow continuous drag 1:1 and snaps back below threshold, or commits past 22%', () => {
        const ctx = createTestPager({ initialPage: 0, pageCount: 3, pageWidth: 1000 });

        // Slow drag totaling 100px (< 22% of 1000px) -> 1:1 tracking then snap back to page 0.
        for (let i = 0; i < 10; i++) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(10, 0));
        }
        expect(ctx.rendered.map((r) => r.offsetPx)).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
        expect(ctx.commits).toEqual([]);

        // Pause triggers idle commit -> snap back to 0.
        vi.advanceTimersByTime(80);
        expect(ctx.commits).toEqual([0]);
        flushSpring();
        expect(ctx.getCurrentPage()).toBe(0);
        expect(ctx.settles.at(-1)).toBe(0);

        // Slow drag totaling 260px (>= 22% of 1000px) -> commits page 1.
        nowMs += 200;
        vi.advanceTimersByTime(200);
        for (let i = 0; i < 13; i++) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(20, 0));
        }
        vi.advanceTimersByTime(80);
        expect(ctx.commits).toEqual([0, 1]);
        flushSpring();
        expect(ctx.getCurrentPage()).toBe(1);
    });

    it('applies rubber-band damping past first and last page and springs back to boundary', () => {
        const ctx = createTestPager({ initialPage: 0, pageCount: 2, pageWidth: 1000 });

        // Pull -200px before Page 0.
        for (let i = 0; i < 10; i++) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(-20, 0));
        }
        const edgeOffset = ctx.rendered.at(-1).offsetPx;
        expect(edgeOffset).toBeLessThan(0);
        expect(Math.abs(edgeOffset)).toBeLessThan(200);
        expect(edgeOffset).toBeCloseTo(rubberband(-200, 1000, 0.55), 1);

        vi.advanceTimersByTime(80);
        expect(ctx.commits).toEqual([0]);
        flushSpring();
        expect(ctx.rendered.at(-1).offsetPx).toBe(0);
    });

    it('commits early on inertia decay onset and completely absorbs remaining macOS OS momentum tail', () => {
        const ctx = createTestPager({ initialPage: 0, pageCount: 4, pageWidth: 1000 });

        // Finger flick acceleration phase (high velocity).
        for (const dx of [18, 28, 36, 42]) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([]);

        // Finger lifted: 3 decaying OS inertia events trigger immediate commit (1:1 -> spring).
        for (const dx of [30, 22, 16]) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([1]);

        // Simulate 25 remaining macOS decaying momentum events while spring settles (~400ms).
        for (let i = 0; i < 25; i++) {
            const decayDx = Math.max(0.5, 14 * Math.pow(0.84, i));
            advanceFrame(16);
            ctx.pager.handleWheel(wheelEvent(decayDx, 0));
        }
        flushSpring();

        // Must commit strictly ONCE: no accidental double-page jump!
        expect(ctx.commits).toEqual([1]);
        expect(ctx.getCurrentPage()).toBe(1);
    });

    it('lets user interrupt spring mid-settle by reversing direction and tracks live offset seamlessly', () => {
        const ctx = createTestPager({ initialPage: 0, pageCount: 4, pageWidth: 1000 });

        for (const dx of [25, 35, 45, 30, 22, 16]) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([1]);

        // Advance two spring frames so spring moves forward, then abruptly reverse!
        advanceFrame(16);
        advanceFrame(16);
        const liveBeforeInterrupt = ctx.rendered.at(-1).offsetPx;
        expect(liveBeforeInterrupt).toBeGreaterThan(150);

        nowMs += 16;
        ctx.pager.handleWheel(wheelEvent(-30, 0));
        const afterInterrupt = ctx.rendered.at(-1).offsetPx;
        // Seamless continuity: started exactly from live position minus 30px!
        expect(afterInterrupt).toBeCloseTo(liveBeforeInterrupt - 30, 1);

        // Continue flicking left back toward page 0.
        for (const dx of [-35, -40, -25, -18, -12]) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(dx, 0));
        }
        vi.advanceTimersByTime(80);
        flushSpring();
        expect(ctx.getCurrentPage()).toBe(0);
    });

    it('lets vertical discrete mouse wheel turn 1 page while ignoring vertical inertia tail', () => {
        const ctx = createTestPager({ initialPage: 0, pageCount: 3, pageWidth: 1000 });

        ctx.pager.handleWheel(wheelEvent(0, 60));
        expect(ctx.commits).toEqual([1]);

        // Rapid vertical inertia ticks right after must be swallowed.
        nowMs += 20;
        ctx.pager.handleWheel(wheelEvent(0, 55));
        nowMs += 20;
        ctx.pager.handleWheel(wheelEvent(0, 30));
        expect(ctx.commits).toEqual([1]);

        flushSpring();
        expect(ctx.getCurrentPage()).toBe(1);
    });

    it('prevents browser back-swipe even on single-page views and stops propagation when configured', () => {
        const ctx = createTestPager({
            initialPage: 0,
            pageCount: 1,
            pageWidth: 1000,
            stopPropagation: true
        });

        const ev = wheelEvent(-25, 2);
        ctx.pager.handleWheel(ev);

        expect(ev.preventDefault).toHaveBeenCalledTimes(1);
        expect(ev.stopPropagation).toHaveBeenCalledTimes(1);
        expect(ctx.commits).toEqual([]);
    });

    it('respects prefers-reduced-motion while still absorbing momentum tails', () => {
        const ctx = createTestPager({
            initialPage: 0,
            pageCount: 3,
            pageWidth: 1000,
            reducedMotion: true
        });

        for (const dx of [30, 45, 50, 35, 24, 15]) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([1]);
        expect(ctx.settles).toEqual([1]);
        expect(ctx.rendered.at(-1).offsetPx).toBe(1000);

        // Decaying tail after settle still absorbed.
        for (const dx of [12, 9, 6, 3]) {
            nowMs += 16;
            ctx.pager.handleWheel(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([1]);
    });
});
