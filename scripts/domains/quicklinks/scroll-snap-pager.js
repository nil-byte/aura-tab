const VERTICAL_THRESHOLD_PX = 40;
const VERTICAL_COOLDOWN_MS = 260;
const VERTICAL_SILENCE_MS = 140;
const SCROLL_IDLE_MS = 140;
const PROGRAMMATIC_LOCK_MS = 700;

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function clampPageIndex(pageIndex, pageCount) {
    if (!Number.isFinite(pageCount) || pageCount <= 0) return 0;
    const normalized = Math.trunc(Number(pageIndex) || 0);
    return clamp(normalized, 0, pageCount - 1);
}

/**
 * Align a horizontal scroll container to a pixel offset without throwing in test DOMs.
 * @param {HTMLElement} el
 * @param {number} left
 * @param {boolean} smooth
 */
function scrollElementToX(el, left, smooth) {
    const targetLeft = Math.max(0, Number.isFinite(left) ? left : 0);
    const behavior = smooth ? 'smooth' : 'instant';

    if (typeof el.scrollTo === 'function') {
        try {
            el.scrollTo({ left: targetLeft, top: 0, behavior });
        } catch {
            el.scrollLeft = targetLeft;
        }
    } else {
        el.scrollLeft = targetLeft;
    }

    if (!smooth && el.scrollLeft !== targetLeft) {
        el.scrollLeft = targetLeft;
    }
}

/**
 * Native CSS Scroll-Snap pager controller.
 * Delegates all two-finger horizontal trackpad tracking, momentum prediction,
 * interruptibility, and rubber-banding to the browser compositor (`scroll-snap-type: x mandatory`).
 * Uses exclusively `{ passive: true }` listeners and never writes `scrollLeft` in response to user scrolling.
 *
 * @param {{
 *   scroller: HTMLElement,
 *   wheelTarget?: HTMLElement,
 *   getPageCount: () => number,
 *   getCurrentPage: () => number,
 *   isEnabled: () => boolean,
 *   onPageChange: (pageIndex: number) => void,
 *   prefersReducedMotion?: () => boolean,
 *   now?: () => number
 * }} options
 */
export function createScrollSnapPager(options) {
    const {
        scroller,
        wheelTarget = scroller,
        getPageCount,
        getCurrentPage,
        isEnabled,
        onPageChange,
        prefersReducedMotion = () =>
            Boolean(globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches),
        now: getNow = () => performance.now()
    } = options;

    let destroyed = false;
    let lastWidth = scroller?.clientWidth || 0;
    /** @type {number | null} */
    let programmaticTarget = null;
    /** @type {number | null} */
    let scrollRafId = null;

    /** @type {ReturnType<typeof setTimeout> | null} */
    let programmaticTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let scrollIdleTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let verticalTailTimer = null;

    let verticalAccum = 0;
    let verticalCooldownUntil = 0;
    let verticalLastDir = 0;
    /** @type {number | null} */
    let lastVerticalTime = null;

    /** @param {'programmatic' | 'scrollIdle' | 'verticalTail'} name */
    function clearTimer(name) {
        if (name === 'programmatic' && programmaticTimer !== null) {
            clearTimeout(programmaticTimer);
            programmaticTimer = null;
        } else if (name === 'scrollIdle' && scrollIdleTimer !== null) {
            clearTimeout(scrollIdleTimer);
            scrollIdleTimer = null;
        } else if (name === 'verticalTail' && verticalTailTimer !== null) {
            clearTimeout(verticalTailTimer);
            verticalTailTimer = null;
        }
    }

    function clearAllTimers() {
        clearTimer('programmatic');
        clearTimer('scrollIdle');
        clearTimer('verticalTail');
    }

    function cancelScrollRaf() {
        if (scrollRafId !== null) {
            cancelAnimationFrame(scrollRafId);
            scrollRafId = null;
        }
    }

    function clearProgrammaticLock() {
        clearTimer('programmatic');
        programmaticTarget = null;
    }

    function syncFromScrollPosition() {
        if (destroyed || !scroller) return;
        const width = scroller.clientWidth;
        if (!Number.isFinite(width) || width <= 0) return;

        const pageCount = Math.max(0, Number(getPageCount()) || 0);
        const maxPage = Math.max(0, pageCount - 1);
        const nearest = clamp(Math.round(scroller.scrollLeft / width), 0, maxPage);

        if (programmaticTarget !== null) {
            if (Math.abs(scroller.scrollLeft - programmaticTarget * width) <= 2) {
                clearProgrammaticLock();
            } else {
                return;
            }
        }

        const current = clampPageIndex(getCurrentPage(), Math.max(1, pageCount));
        if (nearest !== current) {
            onPageChange(nearest);
        }
    }

    function scheduleScrollIdleFallback() {
        clearTimer('scrollIdle');
        scrollIdleTimer = setTimeout(() => {
            scrollIdleTimer = null;
            if (destroyed) return;
            clearProgrammaticLock();
            syncFromScrollPosition();
        }, SCROLL_IDLE_MS);
    }

    function onScroll() {
        if (destroyed) return;
        scheduleScrollIdleFallback();

        if (scrollRafId !== null) return;
        if (typeof requestAnimationFrame === 'function') {
            scrollRafId = requestAnimationFrame(() => {
                scrollRafId = null;
                syncFromScrollPosition();
            });
        } else {
            syncFromScrollPosition();
        }
    }

    function onScrollEnd() {
        if (destroyed) return;
        clearTimer('scrollIdle');
        cancelScrollRaf();
        clearProgrammaticLock();
        syncFromScrollPosition();
    }

    function onUserTouchOrPointer() {
        if (destroyed) return;
        clearProgrammaticLock();
    }

    /**
     * @param {number} pageIndex
     * @param {{ animate?: boolean }} [navOptions]
     */
    function scrollToPage(pageIndex, { animate = true } = {}) {
        if (destroyed || !scroller) return;
        const pageCount = Math.max(0, Number(getPageCount()) || 0);
        const target = clampPageIndex(pageIndex, Math.max(1, pageCount));

        clearTimer('programmatic');
        const width = scroller.clientWidth;
        if (Number.isFinite(width) && width > 0) {
            lastWidth = width;
        }
        const targetLeft = width > 0 ? target * width : 0;
        const shouldSmooth = Boolean(animate) && !prefersReducedMotion() && width > 0;

        if (shouldSmooth) {
            programmaticTarget = target;
            programmaticTimer = setTimeout(() => {
                programmaticTimer = null;
                programmaticTarget = null;
            }, PROGRAMMATIC_LOCK_MS);
            scrollElementToX(scroller, targetLeft, true);
        } else {
            programmaticTarget = null;
            scrollElementToX(scroller, targetLeft, false);
        }
    }

    function syncToCurrentPage() {
        if (destroyed || !scroller) return;
        const width = scroller.clientWidth;
        if (!Number.isFinite(width) || width <= 0) return;

        lastWidth = width;
        clearProgrammaticLock();

        const pageCount = Math.max(1, Number(getPageCount()) || 0);
        const current = clampPageIndex(getCurrentPage(), pageCount);
        scrollElementToX(scroller, current * width, false);
    }

    /** @param {WheelEvent} e */
    function onWheel(e) {
        if (destroyed || !scroller) return;

        const rawDx = Number(e?.deltaX) || 0;
        if (Math.abs(rawDx) > 0) {
            clearProgrammaticLock();
            return;
        }

        if (!isEnabled()) return;

        const pageCount = Math.max(0, Number(getPageCount()) || 0);
        if (pageCount <= 1) return;

        let dy = Number(e?.deltaY) || 0;
        const mode = Number(e?.deltaMode) || 0;
        if (mode === 1) {
            dy *= 40;
        } else if (mode === 2) {
            dy *= scroller.clientWidth || 900;
        }

        const absDy = Math.abs(dy);
        if (absDy < 4) return;

        const nowMs = getNow();
        const dtVert = lastVerticalTime === null ? Infinity : nowMs - lastVerticalTime;
        lastVerticalTime = nowMs;
        const dir = Math.sign(dy);

        if (nowMs < verticalCooldownUntil) {
            const reversed = dir !== 0 && verticalLastDir !== 0 && dir !== verticalLastDir;
            const silenceElapsed = dtVert > VERTICAL_SILENCE_MS;
            if (!reversed && !silenceElapsed) {
                return;
            }
            verticalCooldownUntil = 0;
            verticalAccum = 0;
        }

        if (
            dtVert > VERTICAL_SILENCE_MS ||
            (verticalAccum !== 0 && Math.sign(verticalAccum) !== dir)
        ) {
            verticalAccum = 0;
        }

        verticalAccum += dy;
        clearTimer('verticalTail');
        verticalTailTimer = setTimeout(() => {
            verticalTailTimer = null;
            verticalAccum = 0;
        }, VERTICAL_SILENCE_MS);

        if (Math.abs(verticalAccum) < VERTICAL_THRESHOLD_PX) return;

        const stepDir = verticalAccum > 0 ? 1 : -1;
        verticalAccum = 0;

        const currentPage = clampPageIndex(getCurrentPage(), pageCount);
        const nextPage = clamp(currentPage + stepDir, 0, pageCount - 1);
        verticalCooldownUntil = nowMs + VERTICAL_COOLDOWN_MS;
        verticalLastDir = stepDir;

        if (nextPage === currentPage) return;

        onPageChange(nextPage);
        scrollToPage(nextPage, { animate: true });
    }

    /** @type {ResizeObserver | null} */
    let resizeObserver = null;
    if (scroller && typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => {
            if (destroyed || !scroller) return;
            const nextWidth = scroller.clientWidth;
            if (!Number.isFinite(nextWidth) || nextWidth <= 0 || nextWidth === lastWidth) return;
            lastWidth = nextWidth;
            if (programmaticTarget === null) {
                clearProgrammaticLock();
                const pageCount = Math.max(1, Number(getPageCount()) || 0);
                const current = clampPageIndex(getCurrentPage(), pageCount);
                scrollElementToX(scroller, current * nextWidth, false);
            }
        });
        resizeObserver.observe(scroller);
    }

    scroller?.addEventListener('scroll', onScroll, { passive: true });
    scroller?.addEventListener('scrollend', onScrollEnd, { passive: true });
    scroller?.addEventListener('pointerdown', onUserTouchOrPointer, { passive: true });
    scroller?.addEventListener('touchstart', onUserTouchOrPointer, { passive: true });
    wheelTarget?.addEventListener('wheel', onWheel, { passive: true });

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        clearAllTimers();
        cancelScrollRaf();
        resizeObserver?.disconnect();
        resizeObserver = null;
        scroller?.removeEventListener('scroll', onScroll);
        scroller?.removeEventListener('scrollend', onScrollEnd);
        scroller?.removeEventListener('pointerdown', onUserTouchOrPointer);
        scroller?.removeEventListener('touchstart', onUserTouchOrPointer);
        wheelTarget?.removeEventListener('wheel', onWheel);
    }

    return {
        scrollToPage,
        syncToCurrentPage,
        destroy
    };
}
