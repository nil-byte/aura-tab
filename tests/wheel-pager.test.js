import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWheelPager, rubberband } from '../scripts/domains/quicklinks/wheel-pager.js';

function wheelEvent(deltaX, deltaY = 0, extra = {}) {
    const ev = Object.assign(new Event('wheel', { cancelable: true }), {
        deltaX,
        deltaY,
        deltaMode: 0,
        shiftKey: false
    });
    ev.preventDefault = vi.fn();
    ev.stopPropagation = vi.fn();
    return Object.assign(ev, extra);
}

describe('wheel-pager rubberband helper', () => {
    it('damps edge pull progressively and caps at maxPull', () => {
        expect(rubberband(0, 1000)).toBe(0);
        const gentle = rubberband(-30, 1000);
        const strong = rubberband(-400, 1000);
        const extreme = rubberband(-5000, 1000);
        expect(gentle).toBeLessThan(0);
        expect(Math.abs(gentle)).toBeLessThan(30);
        expect(Math.abs(strong)).toBeGreaterThan(Math.abs(gentle));
        expect(Math.abs(extreme)).toBeLessThanOrEqual(44);
    });
});

describe('createWheelPager early-commit gesture controller', () => {
    let nowMs = 0;
    let rafQueue = [];
    let rafCounter = 0;
    let cancelledRafIds = [];

    beforeEach(() => {
        vi.useFakeTimers();
        nowMs = 1000;
        rafQueue = [];
        rafCounter = 0;
        cancelledRafIds = [];

        vi.stubGlobal(
            'requestAnimationFrame',
            vi.fn((cb) => {
                const id = ++rafCounter;
                rafQueue.push({ id, cb });
                return id;
            })
        );
        vi.stubGlobal(
            'cancelAnimationFrame',
            vi.fn((id) => {
                cancelledRafIds.push(id);
                rafQueue = rafQueue.filter((item) => item.id !== id);
            })
        );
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
        const wheelTarget = document.createElement('div');
        let currentPage = overrides.initialPage ?? 0;
        const pageCount = overrides.pageCount ?? 4;
        const pageWidth = overrides.pageWidth ?? 1000;

        const previews = [];
        const commits = [];
        const snapBacks = [];

        const addSpy = vi.spyOn(wheelTarget, 'addEventListener');
        const removeSpy = vi.spyOn(wheelTarget, 'removeEventListener');

        let pagerRef = null;
        pagerRef = createWheelPager({
            wheelTarget,
            getPageCount: () => pageCount,
            getCurrentPage: () => currentPage,
            getPageWidth: () => pageWidth,
            isEnabled: overrides.isEnabled ?? (() => true),
            shouldPreventBackSwipe: overrides.shouldPreventBackSwipe,
            stopPropagation: Boolean(overrides.stopPropagation),
            now: () => nowMs,
            onPreviewOffset: (offsetPx, width, page) => {
                previews.push({ offsetPx, width, page });
            },
            onCommitPage: (targetPage) => {
                commits.push(targetPage);
                currentPage = targetPage;
                if (overrides.syncOnCommit) {
                    pagerRef.syncToPage();
                }
            },
            onSnapBack: (page) => {
                snapBacks.push(page);
            }
        });

        return {
            pager: pagerRef,
            wheelTarget,
            previews,
            commits,
            snapBacks,
            getCurrentPage: () => currentPage,
            addSpy,
            removeSpy
        };
    }

    it('commits immediately on crossing 40px threshold with zero idle wait and absorbs macOS inertia tail', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 4, pageWidth: 1000, syncOnCommit: true });

        // First micro events (< 40px) produce coalesced rAF preview.
        nowMs += 8;
        ctx.wheelTarget.dispatchEvent(wheelEvent(14, 0));
        nowMs += 8;
        ctx.wheelTarget.dispatchEvent(wheelEvent(18, 0));
        expect(ctx.commits).toEqual([]);
        flushRaf();
        expect(ctx.previews).toHaveLength(1);
        expect(ctx.previews[0].offsetPx).toBe(32);

        // Next event pushes past 40px -> commits synchronously right away!
        nowMs += 8;
        ctx.wheelTarget.dispatchEvent(wheelEvent(12, 0));
        expect(ctx.commits).toEqual([1]);
        expect(ctx.getCurrentPage()).toBe(1);

        // Even though onCommitPage called syncToPage() re-entrantly, the lock stays active
        // so 25 decaying macOS inertia events do not double-flip!
        for (let i = 0; i < 25; i++) {
            nowMs += 16;
            const decayDx = Math.max(0.5, 36 * Math.pow(0.84, i));
            ctx.wheelTarget.dispatchEvent(wheelEvent(decayDx, 0));
        }
        expect(ctx.commits).toEqual([1]);
        expect(ctx.getCurrentPage()).toBe(1);

        ctx.pager.destroy();
    });

    it('snaps back smoothly when micro-nudge below 40px stops for 85ms', () => {
        const ctx = setupPager({ initialPage: 1, pageCount: 4, pageWidth: 1000 });

        ctx.wheelTarget.dispatchEvent(wheelEvent(15, 0));
        nowMs += 16;
        ctx.wheelTarget.dispatchEvent(wheelEvent(12, 0));
        flushRaf();
        expect(ctx.previews.at(-1).offsetPx).toBe(27);
        expect(ctx.commits).toEqual([]);

        nowMs += 90;
        vi.advanceTimersByTime(90);
        expect(ctx.snapBacks).toEqual([1]);
        expect(ctx.commits).toEqual([]);

        ctx.pager.destroy();
    });

    it('unlocks mid-flight on deliberate opposite reversal and commits back seamlessly', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 4, pageWidth: 1000, syncOnCommit: true });

        // Commit Page 0 -> 1.
        for (const dx of [22, 24]) {
            nowMs += 12;
            ctx.wheelTarget.dispatchEvent(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([1]);

        // Decaying tail event still absorbed.
        nowMs += 16;
        ctx.wheelTarget.dispatchEvent(wheelEvent(14, 0));

        // User immediately swipes left (>= 18px reverse unlock, then >= 40px reverse commit).
        nowMs += 16;
        ctx.wheelTarget.dispatchEvent(wheelEvent(-22, 0));
        flushRaf();
        expect(ctx.previews.at(-1)).toEqual({ offsetPx: -22, width: 1000, page: 1 });

        nowMs += 16;
        ctx.wheelTarget.dispatchEvent(wheelEvent(-24, 0));
        expect(ctx.commits).toEqual([1, 0]);
        expect(ctx.getCurrentPage()).toBe(0);

        ctx.pager.destroy();
    });

    it('unlocks on intentional rapid second flick in the same direction after min lock delay', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 4, pageWidth: 1000 });

        for (const dx of [22, 24]) {
            nowMs += 12;
            ctx.wheelTarget.dispatchEvent(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([1]);

        // Decay down so minTailAbsDx shrinks cleanly.
        for (const dx of [12, 6, 4]) {
            nowMs += 16;
            ctx.wheelTarget.dispatchEvent(wheelEvent(dx, 0));
        }

        // Wait until past LOCK_MIN_SAME_DIR_RETRIGGER_MS (220ms) while still keeping < 110ms gaps,
        // then accelerate sharply with a second intentional flick.
        for (let i = 0; i < 4; i++) {
            nowMs += 50;
            ctx.wheelTarget.dispatchEvent(wheelEvent(3, 0));
        }
        nowMs += 20;
        ctx.wheelTarget.dispatchEvent(wheelEvent(35, 0));
        nowMs += 16;
        ctx.wheelTarget.dispatchEvent(wheelEvent(42, 0));

        expect(ctx.commits).toEqual([1, 2]);
        expect(ctx.getCurrentPage()).toBe(2);

        ctx.pager.destroy();
    });

    it('applies edge rubber-band damping and snaps back promptly on decay onset at boundaries', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 3, pageWidth: 1000 });

        for (const dx of [-25, -45]) {
            nowMs += 16;
            ctx.wheelTarget.dispatchEvent(wheelEvent(dx, 0));
        }
        flushRaf();
        const edgePreview = ctx.previews.at(-1).offsetPx;
        expect(edgePreview).toBeLessThan(0);
        expect(Math.abs(edgePreview)).toBeLessThanOrEqual(44);
        expect(ctx.commits).toEqual([]);

        // Two decaying inertia events trigger immediate bounce-back and lock out remaining tail.
        for (const dx of [-30, -18]) {
            nowMs += 16;
            ctx.wheelTarget.dispatchEvent(wheelEvent(dx, 0));
        }
        expect(ctx.snapBacks).toEqual([0]);

        for (const dx of [-12, -8, -5]) {
            nowMs += 16;
            ctx.wheelTarget.dispatchEvent(wheelEvent(dx, 0));
        }
        expect(ctx.commits).toEqual([]);
        expect(ctx.snapBacks).toEqual([0]);

        ctx.pager.destroy();
    });

    it('prevents browser back-swipe even on single-page views and stops propagation when configured', () => {
        const ctx = setupPager({ pageCount: 1, stopPropagation: true });

        const ev = wheelEvent(-25, 4);
        ctx.wheelTarget.dispatchEvent(ev);

        expect(ev.preventDefault).toHaveBeenCalledTimes(1);
        expect(ev.stopPropagation).toHaveBeenCalledTimes(1);
        expect(ctx.commits).toEqual([]);

        ctx.pager.destroy();
    });

    it('turns one page per discrete vertical mouse wheel gesture with cooldown and immediate reversal', () => {
        const ctx = setupPager({ initialPage: 0, pageCount: 4, pageWidth: 1000 });

        ctx.wheelTarget.dispatchEvent(wheelEvent(0, 50));
        expect(ctx.commits).toEqual([1]);

        // Inertia ticks within cooldown in same direction are swallowed.
        nowMs += 30;
        ctx.wheelTarget.dispatchEvent(wheelEvent(0, 55));
        expect(ctx.commits).toEqual([1]);

        // Immediate reversal bypasses cooldown.
        nowMs += 30;
        ctx.wheelTarget.dispatchEvent(wheelEvent(0, -50));
        expect(ctx.commits).toEqual([1, 0]);

        ctx.pager.destroy();
    });

    it('detaches wheel listener and cancels timers/rAFs on destroy', () => {
        const ctx = setupPager({ pageCount: 3 });

        expect(ctx.addSpy.mock.calls.some(([t, , opts]) => t === 'wheel' && opts?.passive === false)).toBe(true);

        ctx.wheelTarget.dispatchEvent(wheelEvent(18, 0));
        ctx.pager.destroy();

        expect(cancelledRafIds.length).toBeGreaterThanOrEqual(1);
        expect(ctx.removeSpy.mock.calls.some(([t]) => t === 'wheel')).toBe(true);

        vi.advanceTimersByTime(500);
        expect(ctx.snapBacks).toEqual([]);
    });
});
