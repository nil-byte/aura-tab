const AXIS_RESET_MS = 120;
const COMMIT_THRESHOLD_PX = 40;
const EDGE_RUBBERBAND_CONSTANT = 0.22;
const EDGE_RUBBERBAND_MAX_PX = 44;
const TRACK_IDLE_SNAP_BACK_MS = 85;
const LOCK_SILENCE_MS = 110;
const LOCK_MIN_SAME_DIR_RETRIGGER_MS = 220;
const REVERSE_UNLOCK_PX = 18;
const VERTICAL_THRESHOLD_PX = 40;
const VERTICAL_COOLDOWN_MS = 260;
const VERTICAL_SILENCE_MS = 140;

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function clampPageIndex(pageIndex, pageCount) {
    if (!Number.isFinite(pageCount) || pageCount <= 0) return 0;
    const normalized = Math.trunc(Number(pageIndex) || 0);
    return clamp(normalized, 0, pageCount - 1);
}

/**
 * Progressive edge rubber-band damping clamped to a subtle tactile bounce ceiling.
 * @param {number} overshoot
 * @param {number} dimension
 * @param {number} [constant]
 * @param {number} [maxPull]
 */
export function rubberband(
    overshoot,
    dimension,
    constant = EDGE_RUBBERBAND_CONSTANT,
    maxPull = EDGE_RUBBERBAND_MAX_PX
) {
    if (!Number.isFinite(overshoot) || overshoot === 0) return 0;
    const dim = Math.max(1, Number.isFinite(dimension) ? dimension : 1);
    const damped = (overshoot * dim * constant) / (dim + constant * Math.abs(overshoot));
    return clamp(damped, -maxPull, maxPull);
}

function normalizeWheelDelta(event, pageWidth) {
    let dx = Number(event?.deltaX) || 0;
    let dy = Number(event?.deltaY) || 0;
    const mode = Number(event?.deltaMode) || 0;
    if (mode === 1) {
        dx *= 40;
        dy *= 40;
    } else if (mode === 2) {
        dx *= pageWidth;
        dy *= pageWidth;
    }
    if (event?.shiftKey && Math.abs(dx) < 0.01 && Math.abs(dy) > 0) {
        dx = dy;
        dy = 0;
    }
    return { dx, dy };
}

/**
 * Early-commit trackpad + discrete wheel pager backed by GPU CSS transitions.
 * Provides responsive rAF-coalesced micro-follow up to the commit threshold,
 * commits immediately while fingers are still in motion, and absorbs macOS OS
 * momentum tails while permitting instant direction reversal and intentional re-flicks.
 *
 * @param {{
 *   wheelTarget: HTMLElement,
 *   getPageCount: () => number,
 *   getCurrentPage: () => number,
 *   getPageWidth: () => number,
 *   isEnabled: () => boolean,
 *   shouldPreventBackSwipe?: () => boolean,
 *   stopPropagation?: boolean,
 *   onPreviewOffset: (offsetPx: number, pageWidth: number, currentPage: number) => void,
 *   onCommitPage: (targetPage: number) => void,
 *   onSnapBack: (page: number) => void,
 *   now?: () => number
 * }} options
 */
export function createWheelPager(options) {
    const {
        wheelTarget,
        getPageCount,
        getCurrentPage,
        getPageWidth,
        isEnabled,
        shouldPreventBackSwipe = isEnabled,
        stopPropagation = false,
        onPreviewOffset,
        onCommitPage,
        onSnapBack,
        now: getNow = () => performance.now()
    } = options;

    /** @type {'idle' | 'tracking' | 'locked'} */
    let phase = 'idle';
    /** @type {'none' | 'horizontal' | 'vertical'} */
    let axisLock = 'none';
    /** @type {number | null} */
    let lastWheelTime = null;
    /** @type {number | null} */
    let lastHorizontalTime = null;

    let accumX = 0;
    let edgeDecayStreak = 0;
    let prevEdgeAbsDx = 0;

    // Locked momentum-tail state
    let lockedDir = 0;
    let commitTime = 0;
    let minTailAbsDx = Infinity;
    let prevTailAbsDx = 0;
    let accelStreak = 0;
    let reverseAccum = 0;

    // Vertical discrete wheel state
    let verticalAccum = 0;
    let verticalCooldownUntil = 0;
    let verticalLastDir = 0;
    /** @type {number | null} */
    let lastVerticalTime = null;

    let destroyed = false;
    let committingInternally = false;
    /** @type {number | null} */
    let previewRafId = null;
    /** @type {{ offsetPx: number, pageWidth: number, page: number } | null} */
    let pendingPreview = null;

    /** @type {ReturnType<typeof setTimeout> | null} */
    let axisResetTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let trackIdleTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let unlockTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let verticalTailTimer = null;

    /** @param {'axisReset' | 'trackIdle' | 'unlock' | 'verticalTail'} name */
    function clearTimer(name) {
        if (name === 'axisReset' && axisResetTimer !== null) {
            clearTimeout(axisResetTimer);
            axisResetTimer = null;
        } else if (name === 'trackIdle' && trackIdleTimer !== null) {
            clearTimeout(trackIdleTimer);
            trackIdleTimer = null;
        } else if (name === 'unlock' && unlockTimer !== null) {
            clearTimeout(unlockTimer);
            unlockTimer = null;
        } else if (name === 'verticalTail' && verticalTailTimer !== null) {
            clearTimeout(verticalTailTimer);
            verticalTailTimer = null;
        }
    }

    function clearAllTimers() {
        clearTimer('axisReset');
        clearTimer('trackIdle');
        clearTimer('unlock');
        clearTimer('verticalTail');
    }

    function cancelPreviewRaf() {
        if (previewRafId !== null) {
            cancelAnimationFrame(previewRafId);
            previewRafId = null;
        }
        pendingPreview = null;
    }

    function safePageWidth() {
        const w = Number(getPageWidth());
        return Number.isFinite(w) && w > 0 ? w : 900;
    }

    function scheduleAxisReset() {
        clearTimer('axisReset');
        axisResetTimer = setTimeout(() => {
            axisResetTimer = null;
            axisLock = 'none';
        }, AXIS_RESET_MS);
    }

    function armUnlockTimer() {
        clearTimer('unlock');
        unlockTimer = setTimeout(() => {
            unlockTimer = null;
            if (destroyed) return;
            if (phase === 'locked') {
                phase = 'idle';
            }
        }, LOCK_SILENCE_MS);
    }

    function armTrackIdleSnapBack(page) {
        clearTimer('trackIdle');
        trackIdleTimer = setTimeout(() => {
            trackIdleTimer = null;
            if (destroyed || phase !== 'tracking') return;
            cancelPreviewRaf();
            phase = 'idle';
            accumX = 0;
            edgeDecayStreak = 0;
            prevEdgeAbsDx = 0;
            onSnapBack(page);
        }, TRACK_IDLE_SNAP_BACK_MS);
    }

    function schedulePreview(offsetPx, pageWidth, page) {
        pendingPreview = { offsetPx, pageWidth, page };
        if (previewRafId !== null) return;
        if (typeof requestAnimationFrame === 'function') {
            previewRafId = requestAnimationFrame(() => {
                previewRafId = null;
                if (destroyed || phase !== 'tracking' || !pendingPreview) return;
                const next = pendingPreview;
                pendingPreview = null;
                onPreviewOffset(next.offsetPx, next.pageWidth, next.page);
            });
        } else {
            const next = pendingPreview;
            pendingPreview = null;
            onPreviewOffset(next.offsetPx, next.pageWidth, next.page);
        }
    }

    function runCommitCallback(targetPage) {
        committingInternally = true;
        try {
            onCommitPage(targetPage);
        } finally {
            committingInternally = false;
        }
    }

    function enterLockedState(dir, nowMs, absDx) {
        cancelPreviewRaf();
        clearTimer('trackIdle');
        phase = 'locked';
        accumX = 0;
        edgeDecayStreak = 0;
        prevEdgeAbsDx = 0;
        lockedDir = dir;
        commitTime = nowMs;
        minTailAbsDx = absDx > 0 ? absDx : Infinity;
        prevTailAbsDx = absDx;
        accelStreak = 0;
        reverseAccum = 0;
        armUnlockTimer();
    }

    function enterTracking(seedAccumX = 0) {
        clearTimer('unlock');
        phase = 'tracking';
        accumX = seedAccumX;
        edgeDecayStreak = 0;
        prevEdgeAbsDx = 0;
    }

    function handleVerticalWheel(e, dy, pageCount, nowMs) {
        if (phase === 'tracking') return;

        e.preventDefault?.();
        if (stopPropagation) e.stopPropagation?.();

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

        runCommitCallback(nextPage);
    }

    function handleHorizontalWheel(e, dx, pageCount, pageWidth, nowMs) {
        e.preventDefault?.();
        if (stopPropagation) e.stopPropagation?.();

        const absDx = Math.abs(dx);
        const dir = Math.sign(dx);
        const dt = lastHorizontalTime === null ? Infinity : nowMs - lastHorizontalTime;
        lastHorizontalTime = nowMs;

        if (phase === 'locked') {
            if (dt >= LOCK_SILENCE_MS) {
                clearTimer('unlock');
                phase = 'idle';
            } else if (dir !== 0 && lockedDir !== 0 && dir !== lockedDir && absDx >= 3) {
                reverseAccum += absDx;
                accelStreak = 0;
                if (reverseAccum >= REVERSE_UNLOCK_PX) {
                    enterTracking(dir * (reverseAccum - absDx));
                } else {
                    armUnlockTimer();
                    return;
                }
            } else {
                reverseAccum = 0;
                if (absDx > prevTailAbsDx * 1.25) {
                    accelStreak++;
                } else if (absDx < prevTailAbsDx * 0.92) {
                    accelStreak = 0;
                }

                const intentionalReflick =
                    nowMs - commitTime >= LOCK_MIN_SAME_DIR_RETRIGGER_MS &&
                    dir === lockedDir &&
                    ((absDx >= minTailAbsDx * 2.2 + 8 && absDx >= 14) ||
                        (accelStreak >= 2 && absDx >= 12));

                if (intentionalReflick) {
                    enterTracking(0);
                } else {
                    if (absDx > 0) {
                        minTailAbsDx = Math.min(minTailAbsDx, absDx);
                    }
                    prevTailAbsDx = absDx;
                    armUnlockTimer();
                    return;
                }
            }
        }

        if (phase === 'idle') {
            enterTracking(0);
        }

        accumX += dx;
        const currentPage = clampPageIndex(getCurrentPage(), pageCount);
        const atLeftEdge = currentPage === 0 && accumX < 0;
        const atRightEdge = currentPage === pageCount - 1 && accumX > 0;

        if (atLeftEdge || atRightEdge) {
            if (absDx > 0) {
                if (prevEdgeAbsDx > 0 && absDx < prevEdgeAbsDx * 0.92) {
                    edgeDecayStreak++;
                } else if (absDx > prevEdgeAbsDx * 1.05) {
                    edgeDecayStreak = 0;
                }
                prevEdgeAbsDx = absDx;
            }

            if (edgeDecayStreak >= 2) {
                enterLockedState(Math.sign(accumX) || dir, nowMs, absDx);
                committingInternally = true;
                try {
                    onSnapBack(currentPage);
                } finally {
                    committingInternally = false;
                }
                return;
            }

            const dampedPull = rubberband(accumX, pageWidth);
            schedulePreview(dampedPull, pageWidth, currentPage);
            armTrackIdleSnapBack(currentPage);
            return;
        }

        const commitThreshold = Math.min(COMMIT_THRESHOLD_PX, Math.max(28, pageWidth * 0.05));
        if (Math.abs(accumX) >= commitThreshold) {
            const commitDir = accumX > 0 ? 1 : -1;
            const targetPage = clamp(currentPage + commitDir, 0, pageCount - 1);
            enterLockedState(commitDir, nowMs, absDx);
            runCommitCallback(targetPage);
            return;
        }

        schedulePreview(accumX, pageWidth, currentPage);
        armTrackIdleSnapBack(currentPage);
    }

    /** @param {WheelEvent} e */
    function handleWheel(e) {
        if (destroyed) return;
        const pageWidth = safePageWidth();
        const { dx, dy } = normalizeWheelDelta(e, pageWidth);
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);

        const pageCount = Math.max(0, Number(getPageCount()) || 0);
        if (pageCount <= 1) {
            if (shouldPreventBackSwipe() && absX > absY) {
                e.preventDefault?.();
                if (stopPropagation) e.stopPropagation?.();
            }
            return;
        }

        if (!isEnabled()) return;

        const nowMs = getNow();
        const dtWheel = lastWheelTime === null ? Infinity : nowMs - lastWheelTime;
        lastWheelTime = nowMs;

        if (dtWheel > AXIS_RESET_MS) {
            axisLock = 'none';
        }
        if (axisLock === 'none') {
            if (absX === 0 && absY === 0) return;
            axisLock = absX >= absY * 0.75 ? 'horizontal' : 'vertical';
        }
        scheduleAxisReset();

        if (axisLock === 'vertical') {
            handleVerticalWheel(e, dy, pageCount, nowMs);
            return;
        }

        handleHorizontalWheel(e, dx, pageCount, pageWidth, nowMs);
    }

    function syncToPage() {
        if (destroyed || committingInternally) return;
        cancelPreviewRaf();
        clearTimer('trackIdle');
        clearTimer('unlock');
        accumX = 0;
        edgeDecayStreak = 0;
        prevEdgeAbsDx = 0;
        reverseAccum = 0;
        accelStreak = 0;
        phase = 'idle';
    }

    wheelTarget?.addEventListener('wheel', handleWheel, { passive: false });

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        clearAllTimers();
        cancelPreviewRaf();
        wheelTarget?.removeEventListener('wheel', handleWheel);
    }

    return {
        handleWheel,
        syncToPage,
        destroy
    };
}
