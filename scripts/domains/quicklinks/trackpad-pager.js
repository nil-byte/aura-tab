const DEFAULT_DECELERATION_RATE = 0.992;
const DEFAULT_RUBBERBAND_CONSTANT = 0.55;
const RAIL_RUBBERBAND_CONSTANT = 0.35;
const AXIS_RESET_MS = 120;
const IDLE_COMMIT_MS = 75;
const TAIL_ABSORB_MS = 120;
const VERTICAL_THRESHOLD_PX = 50;
const VERTICAL_COOLDOWN_MS = 260;
const VERTICAL_TAIL_SILENCE_MS = 140;
const VELOCITY_WINDOW_MS = 64;
const MAX_VELOCITY_PX_PER_MS = 5;

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function clampPageIndex(pageIndex, pageCount) {
    if (!Number.isFinite(pageCount) || pageCount <= 0) return 0;
    const n = Math.trunc(Number(pageIndex) || 0);
    return clamp(n, 0, pageCount - 1);
}

/**
 * Progressive rubber-band damping (Apple Designing Fluid Interfaces formula).
 * @param {number} overshoot
 * @param {number} dimension
 * @param {number} [constant]
 */
export function rubberband(overshoot, dimension, constant = DEFAULT_RUBBERBAND_CONSTANT) {
    if (!Number.isFinite(overshoot) || overshoot === 0) return 0;
    const dim = Math.max(1, Number.isFinite(dimension) ? dimension : 1);
    return (overshoot * dim * constant) / (dim + constant * Math.abs(overshoot));
}

/**
 * Exponential momentum landing projection from release velocity (px/s).
 * @param {number} velocityPxPerSec
 * @param {number} [decelerationRate]
 */
export function projectMomentum(velocityPxPerSec, decelerationRate = DEFAULT_DECELERATION_RATE) {
    if (!Number.isFinite(velocityPxPerSec) || velocityPxPerSec === 0) return 0;
    return (velocityPxPerSec / 1000) * (decelerationRate / (1 - decelerationRate));
}

/**
 * Interruptible critically-damped harmonic spring in pixel space (response/dampingRatio API).
 * @param {{ dampingRatio?: number, response?: number, positionPrecision?: number, velocityPrecision?: number }} [options]
 */
export function createCriticallyDampedSpring(options = {}) {
    let dampingRatio = Math.max(0.2, Number(options.dampingRatio) || 1.0);
    let response = Math.max(0.05, Number(options.response) || 0.34);
    const positionPrecision = Number(options.positionPrecision) || 0.25;
    const velocityPrecision = Number(options.velocityPrecision) || 4;

    let value = 0;
    let target = 0;
    let velocity = 0;
    /** @type {number | null} */
    let lastTimeMs = null;
    let active = false;

    function constants(nextResponse = response, nextDampingRatio = dampingRatio) {
        const omega = (2 * Math.PI) / Math.max(0.05, nextResponse);
        const stiffness = omega * omega;
        const damping = 2 * nextDampingRatio * omega;
        return { stiffness, damping };
    }

    /**
     * @param {number} fromPx
     * @param {number} toPx
     * @param {number} initialVelocityPxPerSec
     * @param {number} nowMs
     * @param {{ response?: number, dampingRatio?: number }} [overrides]
     */
    function start(fromPx, toPx, initialVelocityPxPerSec, nowMs, overrides = {}) {
        if (Number.isFinite(overrides.response)) {
            response = Math.max(0.05, Number(overrides.response));
        }
        if (Number.isFinite(overrides.dampingRatio)) {
            dampingRatio = Math.max(0.2, Number(overrides.dampingRatio));
        }

        value = Number.isFinite(fromPx) ? fromPx : 0;
        target = Number.isFinite(toPx) ? toPx : 0;
        velocity = Number.isFinite(initialVelocityPxPerSec) ? initialVelocityPxPerSec : 0;
        lastTimeMs = Number.isFinite(nowMs) ? nowMs : 0;

        if (
            Math.abs(target - value) <= positionPrecision &&
            Math.abs(velocity) <= velocityPrecision
        ) {
            value = target;
            velocity = 0;
            active = false;
            return { value, velocity, settled: true };
        }

        active = true;
        return { value, velocity, settled: false };
    }

    /** @param {number} nowMs */
    function step(nowMs) {
        if (!active) {
            return { value: target, velocity: 0, settled: true };
        }
        if (lastTimeMs === null) {
            lastTimeMs = nowMs;
            return { value, velocity, settled: false };
        }

        const elapsedMs = clamp(nowMs - lastTimeMs, 0, 64);
        lastTimeMs = nowMs;
        if (elapsedMs === 0) {
            return { value, velocity, settled: false };
        }

        const { stiffness, damping } = constants();
        let remainingMs = elapsedMs;
        while (remainingMs > 0) {
            const subMs = Math.min(4, remainingMs);
            const dt = subMs / 1000;
            const accel = stiffness * (target - value) - damping * velocity;
            velocity += accel * dt;
            value += velocity * dt;
            remainingMs -= subMs;
        }

        const settled =
            Math.abs(target - value) <= positionPrecision &&
            Math.abs(velocity) <= velocityPrecision;
        if (settled) {
            value = target;
            velocity = 0;
            active = false;
        }

        return { value, velocity, settled };
    }

    function stop() {
        active = false;
        velocity = 0;
    }

    return {
        start,
        step,
        stop,
        get value() {
            return value;
        },
        get target() {
            return target;
        },
        get velocity() {
            return velocity;
        },
        get isActive() {
            return active;
        }
    };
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
 * Fluid trackpad + discrete wheel pager with 1:1 tracking, rubber-banding,
 * OS momentum tail absorption, and mid-animation interruptibility.
 * @param {{
 *   getPageCount: () => number,
 *   getCurrentPage: () => number,
 *   getPageWidth: () => number,
 *   isEnabled: () => boolean,
 *   shouldPreventHorizontalBackSwipe?: () => boolean,
 *   stopPropagation?: boolean,
 *   onTrackStart?: () => void,
 *   onRenderOffset: (offsetPx: number, pageWidth: number, meta: { phase: 'tracking' | 'settling', activeIndex: number }) => void,
 *   onCommitPage: (targetPage: number) => void,
 *   onSettleComplete?: (page: number) => void,
 *   now?: () => number,
 *   prefersReducedMotion?: () => boolean
 * }} options
 */
export function createTrackpadPager(options) {
    const {
        getPageCount,
        getCurrentPage,
        getPageWidth,
        isEnabled,
        shouldPreventHorizontalBackSwipe = isEnabled,
        stopPropagation = false,
        onTrackStart,
        onRenderOffset,
        onCommitPage,
        onSettleComplete,
        now: getNow = () => performance.now(),
        prefersReducedMotion = () =>
            Boolean(globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
    } = options;

    /** @type {'idle' | 'tracking' | 'settling'} */
    let phase = 'idle';
    /** @type {'none' | 'horizontal' | 'vertical'} */
    let axisLock = 'none';
    /** @type {number | null} */
    let lastWheelTime = null;
    /** @type {number | null} */
    let lastHorizontalTime = null;

    let cachedPageWidth = 900;
    let anchorPage = 0;
    let trackStartOffsetPx = 0;
    let offsetPx = 0;
    let rawOffsetPx = 0;
    let gestureTotalDx = 0;
    let gestureStartTime = 0;

    /** @type {Array<{ t: number, dx: number }>} */
    let velocitySamples = [];
    let lastVelocityPxPerSec = 0;
    let peakVelocity = 0;
    let decayStreak = 0;
    let prevAbsDx = 0;

    // Momentum tail state during settling
    let commitTime = 0;
    let tailDirection = 0;
    let tailMinAbsDx = Infinity;
    let lastTailAbsDx = 0;
    let increasingStreak = 0;

    // Vertical discrete wheel state
    let verticalAccum = 0;
    let verticalCooldownUntil = 0;
    let verticalLastDir = 0;
    let verticalMinAbsDy = Infinity;
    /** @type {number | null} */
    let lastVerticalTime = null;

    let destroyed = false;
    let springAnimating = false;
    let springTargetPage = 0;
    let springPageWidth = 900;
    /** @type {number | null} */
    let springRafId = null;

    const spring = createCriticallyDampedSpring({ dampingRatio: 1.0, response: 0.34 });

    /** @type {ReturnType<typeof setTimeout> | null} */
    let axisResetTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let idleCommitTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let tailResetTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let verticalTailTimer = null;

    function clearTimer(name) {
        if (name === 'axisReset' && axisResetTimer !== null) {
            clearTimeout(axisResetTimer);
            axisResetTimer = null;
        } else if (name === 'idleCommit' && idleCommitTimer !== null) {
            clearTimeout(idleCommitTimer);
            idleCommitTimer = null;
        } else if (name === 'tailReset' && tailResetTimer !== null) {
            clearTimeout(tailResetTimer);
            tailResetTimer = null;
        } else if (name === 'verticalTail' && verticalTailTimer !== null) {
            clearTimeout(verticalTailTimer);
            verticalTailTimer = null;
        }
    }

    function clearAllTimers() {
        clearTimer('axisReset');
        clearTimer('idleCommit');
        clearTimer('tailReset');
        clearTimer('verticalTail');
    }

    function stopSpringLoop() {
        if (springRafId !== null) {
            cancelAnimationFrame(springRafId);
            springRafId = null;
        }
        springAnimating = false;
        spring.stop();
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

    function scheduleTailReset() {
        clearTimer('tailReset');
        tailResetTimer = setTimeout(() => {
            tailResetTimer = null;
            if (destroyed) return;
            if (!springAnimating && phase === 'settling') {
                phase = 'idle';
            }
        }, TAIL_ABSORB_MS);
    }

    function completeSpring(targetPage, pageWidth, keepTailAbsorption = false) {
        springAnimating = false;
        springRafId = null;
        const pageCount = Math.max(1, getPageCount());
        const clampedTarget = clampPageIndex(targetPage, pageCount);
        offsetPx = clampedTarget * pageWidth;
        rawOffsetPx = offsetPx;

        onSettleComplete?.(clampedTarget);

        if (!keepTailAbsorption) {
            const elapsedSinceHorizontal =
                lastHorizontalTime === null ? Infinity : getNow() - lastHorizontalTime;
            if (elapsedSinceHorizontal >= TAIL_ABSORB_MS) {
                clearTimer('tailReset');
                phase = 'idle';
                return;
            }
        }
        scheduleTailReset();
    }

    function runSpringFrame() {
        springRafId = null;
        if (destroyed || !springAnimating) return;

        const nowMs = getNow();
        const result = spring.step(nowMs);
        offsetPx = result.value;

        const pageCount = Math.max(1, getPageCount());
        const activeIndex = clampPageIndex(Math.round(offsetPx / springPageWidth), pageCount);

        onRenderOffset(offsetPx, springPageWidth, {
            phase: 'settling',
            activeIndex
        });

        if (result.settled) {
            completeSpring(springTargetPage, springPageWidth, false);
            return;
        }

        if (typeof requestAnimationFrame === 'function') {
            springRafId = requestAnimationFrame(runSpringFrame);
        } else {
            completeSpring(springTargetPage, springPageWidth, false);
        }
    }

    function startSpringSettle(fromPx, toPx, initialVelocity, responseSec, targetPage, pageWidth) {
        stopSpringLoop();
        springTargetPage = targetPage;
        springPageWidth = pageWidth;

        const init = spring.start(fromPx, toPx, initialVelocity, getNow(), {
            dampingRatio: 1.0,
            response: responseSec
        });

        const pageCount = Math.max(1, getPageCount());
        if (init.settled) {
            offsetPx = toPx;
            onRenderOffset(offsetPx, pageWidth, {
                phase: 'settling',
                activeIndex: clampPageIndex(targetPage, pageCount)
            });
            completeSpring(targetPage, pageWidth, true);
            return;
        }

        springAnimating = true;
        if (typeof requestAnimationFrame === 'function') {
            springRafId = requestAnimationFrame(runSpringFrame);
        } else {
            completeSpring(targetPage, pageWidth, false);
        }
    }

    function enterTracking(pageWidth, nowMs) {
        clearTimer('idleCommit');
        clearTimer('tailReset');
        cachedPageWidth = pageWidth;
        const pageCount = Math.max(1, getPageCount());
        anchorPage = clampPageIndex(getCurrentPage(), pageCount);
        if (phase === 'idle') {
            offsetPx = anchorPage * pageWidth;
        }
        trackStartOffsetPx = offsetPx;
        rawOffsetPx = offsetPx;
        gestureTotalDx = 0;
        gestureStartTime = nowMs;
        velocitySamples = [];
        lastVelocityPxPerSec = 0;
        peakVelocity = 0;
        decayStreak = 0;
        prevAbsDx = 0;
        phase = 'tracking';
        commitTime = nowMs;
        onTrackStart?.();
    }

    function commitGesture(lastDx = 0, fromIdleTimeout = false) {
        clearTimer('idleCommit');
        if (phase !== 'tracking' || destroyed) return;

        const pageCount = Math.max(1, getPageCount());
        const pageWidth = cachedPageWidth || safePageWidth();
        const maxOffset = Math.max(0, (pageCount - 1) * pageWidth);
        const currentAnchor = clampPageIndex(anchorPage, pageCount);
        const dragDeltaPx = offsetPx - currentAnchor * pageWidth;
        const gestureElapsedMs = getNow() - gestureStartTime;
        const preserveVelocityOnTimeout =
            fromIdleTimeout && gestureElapsedMs < 80 && Math.abs(lastVelocityPxPerSec) >= 1200;
        const velocityPxPerSec =
            fromIdleTimeout && !preserveVelocityOnTimeout ? 0 : lastVelocityPxPerSec;
        const velocityPxPerMs = velocityPxPerSec / 1000;
        const wasInterrupted = Math.abs(trackStartOffsetPx - currentAnchor * pageWidth) > 2;

        let targetPage = currentAnchor;
        if (wasInterrupted) {
            const dragFromInterrupt = offsetPx - trackStartOffsetPx;
            const projectedOffsetPx = clamp(
                offsetPx + projectMomentum(velocityPxPerSec, DEFAULT_DECELERATION_RATE),
                0,
                maxOffset
            );
            if (
                velocityPxPerMs <= -0.45 &&
                dragFromInterrupt <= -18 &&
                offsetPx < currentAnchor * pageWidth
            ) {
                targetPage = Math.max(0, currentAnchor - 1);
            } else if (
                velocityPxPerMs >= 0.45 &&
                dragFromInterrupt >= 18 &&
                offsetPx > currentAnchor * pageWidth
            ) {
                targetPage = Math.min(pageCount - 1, currentAnchor + 1);
            } else {
                targetPage = clampPageIndex(Math.round(projectedOffsetPx / pageWidth), pageCount);
            }
            targetPage = clamp(
                targetPage,
                Math.max(0, currentAnchor - 1),
                Math.min(pageCount - 1, currentAnchor + 1)
            );
        } else {
            const projectedDeltaPx =
                dragDeltaPx + projectMomentum(velocityPxPerSec, DEFAULT_DECELERATION_RATE);
            const goesForward =
                projectedDeltaPx >= pageWidth * 0.34 ||
                (dragDeltaPx >= pageWidth * 0.22 && velocityPxPerMs >= -0.15) ||
                (velocityPxPerMs >= 0.35 && dragDeltaPx >= 18);
            const goesBackward =
                projectedDeltaPx <= -pageWidth * 0.34 ||
                (dragDeltaPx <= -pageWidth * 0.22 && velocityPxPerMs <= 0.15) ||
                (velocityPxPerMs <= -0.35 && dragDeltaPx <= -18);

            if (goesForward && currentAnchor < pageCount - 1) {
                targetPage = currentAnchor + 1;
            } else if (goesBackward && currentAnchor > 0) {
                targetPage = currentAnchor - 1;
            }
        }

        phase = 'settling';
        commitTime = getNow();
        tailDirection = Math.sign(lastDx || gestureTotalDx || velocityPxPerSec || 0);
        tailMinAbsDx = Math.abs(lastDx) || Infinity;
        lastTailAbsDx = Math.abs(lastDx) || 0;
        increasingStreak = 0;

        onCommitPage(targetPage);

        const targetOffsetPx = clampPageIndex(targetPage, pageCount) * pageWidth;
        const responseSec = targetPage === currentAnchor ? 0.28 : 0.34;

        if (prefersReducedMotion()) {
            stopSpringLoop();
            offsetPx = targetOffsetPx;
            onRenderOffset(offsetPx, pageWidth, {
                phase: 'settling',
                activeIndex: clampPageIndex(targetPage, pageCount)
            });
            completeSpring(targetPage, pageWidth, true);
            return;
        }

        startSpringSettle(
            offsetPx,
            targetOffsetPx,
            velocityPxPerSec,
            responseSec,
            targetPage,
            pageWidth
        );
    }

    function handleVerticalWheel(e, dy, pageCount, pageWidth, nowMs) {
        if (phase === 'tracking') return;

        e.preventDefault?.();
        if (stopPropagation) e.stopPropagation?.();

        const dtVert = lastVerticalTime === null ? Infinity : nowMs - lastVerticalTime;
        lastVerticalTime = nowMs;
        const absDy = Math.abs(dy);
        const dir = Math.sign(dy);

        if (nowMs < verticalCooldownUntil) {
            const reversed =
                dir !== 0 && verticalLastDir !== 0 && dir !== verticalLastDir && absDy >= 10;
            const restarted =
                dtVert > VERTICAL_TAIL_SILENCE_MS ||
                (absDy > verticalMinAbsDy * 1.8 + 8 && absDy >= 24);
            if (!reversed && !restarted) {
                verticalMinAbsDy = Math.min(verticalMinAbsDy, absDy);
                clearTimer('verticalTail');
                verticalTailTimer = setTimeout(() => {
                    verticalTailTimer = null;
                    verticalCooldownUntil = 0;
                    verticalAccum = 0;
                }, VERTICAL_TAIL_SILENCE_MS);
                return;
            }
            verticalCooldownUntil = 0;
            verticalAccum = 0;
        }

        verticalAccum += dy;
        clearTimer('verticalTail');
        verticalTailTimer = setTimeout(() => {
            verticalTailTimer = null;
            verticalAccum = 0;
        }, VERTICAL_TAIL_SILENCE_MS);

        if (Math.abs(verticalAccum) < VERTICAL_THRESHOLD_PX) return;

        const stepDir = verticalAccum > 0 ? 1 : -1;
        verticalAccum = 0;

        const current = clampPageIndex(getCurrentPage(), pageCount);
        const nextPage = clampPageIndex(current + stepDir, pageCount);
        verticalCooldownUntil = nowMs + VERTICAL_COOLDOWN_MS;
        verticalLastDir = stepDir;
        verticalMinAbsDy = absDy;

        if (nextPage === current) return;

        const startOffset = phase === 'settling' ? offsetPx : current * pageWidth;
        phase = 'settling';
        commitTime = nowMs;
        tailDirection = 0;
        tailMinAbsDx = Infinity;
        lastTailAbsDx = 0;
        increasingStreak = 0;

        onTrackStart?.();
        onCommitPage(nextPage);

        const targetOffsetPx = nextPage * pageWidth;
        if (prefersReducedMotion()) {
            stopSpringLoop();
            offsetPx = targetOffsetPx;
            onRenderOffset(offsetPx, pageWidth, {
                phase: 'settling',
                activeIndex: nextPage
            });
            completeSpring(nextPage, pageWidth, false);
            return;
        }

        startSpringSettle(startOffset, targetOffsetPx, 0, 0.34, nextPage, pageWidth);
    }

    function handleHorizontalWheel(e, dx, pageCount, nowMs) {
        e.preventDefault?.();
        if (stopPropagation) e.stopPropagation?.();

        const absDx = Math.abs(dx);
        const dt = lastHorizontalTime === null ? Infinity : nowMs - lastHorizontalTime;
        lastHorizontalTime = nowMs;

        if (phase === 'settling') {
            if (absDx > lastTailAbsDx * 1.15) {
                increasingStreak++;
            } else if (absDx < lastTailAbsDx * 0.92) {
                increasingStreak = 0;
            }
            lastTailAbsDx = absDx;

            const silenceElapsed = dt > TAIL_ABSORB_MS;
            const reversed =
                dx !== 0 && tailDirection !== 0 && Math.sign(dx) !== tailDirection && absDx >= 2;
            const acceleratedAfterDecay =
                (nowMs - commitTime > 50 && absDx > tailMinAbsDx * 1.6 + 4 && absDx >= 8) ||
                (increasingStreak >= 2 && absDx >= 6);
            const restartedAfterSettle = !springAnimating && tailMinAbsDx <= 1.5 && absDx >= 4;

            if (!silenceElapsed && !reversed && !acceleratedAfterDecay && !restartedAfterSettle) {
                tailMinAbsDx = Math.min(tailMinAbsDx, absDx);
                scheduleTailReset();
                return;
            }

            stopSpringLoop();
            enterTracking(safePageWidth(), nowMs);
        } else if (phase === 'idle') {
            enterTracking(safePageWidth(), nowMs);
        }

        const pageWidth = cachedPageWidth;
        const maxOffset = Math.max(0, (pageCount - 1) * pageWidth);
        rawOffsetPx += dx;
        gestureTotalDx += dx;

        const railMin = Math.max(0, (anchorPage - 1) * pageWidth);
        const railMax = Math.min(maxOffset, (anchorPage + 1) * pageWidth);

        let nextOffset = rawOffsetPx;
        if (nextOffset < 0) {
            nextOffset = rubberband(nextOffset, pageWidth, DEFAULT_RUBBERBAND_CONSTANT);
        } else if (nextOffset > maxOffset) {
            nextOffset =
                maxOffset +
                rubberband(nextOffset - maxOffset, pageWidth, DEFAULT_RUBBERBAND_CONSTANT);
        } else if (nextOffset < railMin) {
            nextOffset =
                railMin + rubberband(nextOffset - railMin, pageWidth, RAIL_RUBBERBAND_CONSTANT);
        } else if (nextOffset > railMax) {
            nextOffset =
                railMax + rubberband(nextOffset - railMax, pageWidth, RAIL_RUBBERBAND_CONSTANT);
        }
        offsetPx = nextOffset;

        velocitySamples.push({ t: nowMs, dx });
        const cutoff = nowMs - VELOCITY_WINDOW_MS;
        while (velocitySamples.length > 1 && velocitySamples[0].t < cutoff) {
            velocitySamples.shift();
        }

        let velocityPxPerMs = 0;
        if (velocitySamples.length >= 2) {
            const spanMs = Math.max(8, nowMs - velocitySamples[0].t);
            const sumDx = velocitySamples.reduce((acc, sample) => acc + sample.dx, 0);
            velocityPxPerMs = clamp(
                sumDx / spanMs,
                -MAX_VELOCITY_PX_PER_MS,
                MAX_VELOCITY_PX_PER_MS
            );
        } else if (dt > 0 && dt < VELOCITY_WINDOW_MS) {
            velocityPxPerMs = clamp(dx / dt, -MAX_VELOCITY_PX_PER_MS, MAX_VELOCITY_PX_PER_MS);
        }
        lastVelocityPxPerSec = velocityPxPerMs * 1000;
        peakVelocity = Math.max(peakVelocity, Math.abs(velocityPxPerMs));

        if (prevAbsDx > 0 && absDx > 0) {
            if (absDx < prevAbsDx * 0.92) {
                decayStreak++;
            } else if (absDx > prevAbsDx * 1.05) {
                decayStreak = 0;
            }
        }
        if (absDx > 0) {
            prevAbsDx = absDx;
        }

        const activeIndex = clampPageIndex(Math.round(offsetPx / pageWidth), pageCount);
        onRenderOffset(offsetPx, pageWidth, {
            phase: 'tracking',
            activeIndex
        });

        const momentumOnset =
            decayStreak >= 3 && Math.abs(gestureTotalDx) >= 24 && peakVelocity >= 0.4;
        const outerPullDecaying = (rawOffsetPx < 0 || rawOffsetPx > maxOffset) && decayStreak >= 3;
        const crossedFullDistance = Math.abs(offsetPx - anchorPage * pageWidth) >= pageWidth * 0.85;

        if (momentumOnset || outerPullDecaying || crossedFullDistance) {
            commitGesture(dx);
            return;
        }

        clearTimer('idleCommit');
        idleCommitTimer = setTimeout(() => {
            idleCommitTimer = null;
            commitGesture(dx, true);
        }, IDLE_COMMIT_MS);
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
            if (shouldPreventHorizontalBackSwipe() && absX > absY) {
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
            handleVerticalWheel(e, dy, pageCount, pageWidth, nowMs);
            return;
        }

        handleHorizontalWheel(e, dx, pageCount, nowMs);
    }

    /** @param {number} pageIndex */
    function syncToPage(pageIndex) {
        if (destroyed) return;
        clearAllTimers();
        stopSpringLoop();
        const pageCount = Math.max(1, getPageCount());
        const pageWidth = safePageWidth();
        cachedPageWidth = pageWidth;
        anchorPage = clampPageIndex(pageIndex, pageCount);
        offsetPx = anchorPage * pageWidth;
        rawOffsetPx = offsetPx;
        axisLock = 'none';
        phase = 'idle';
    }

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        clearAllTimers();
        stopSpringLoop();
        velocitySamples = [];
    }

    return {
        handleWheel,
        syncToPage,
        isSwiping: () => phase !== 'idle',
        destroy
    };
}
