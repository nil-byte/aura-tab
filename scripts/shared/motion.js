/**
 * Motion primitives shared by the Dock and Launchpad.
 *
 * Springs are described the way Apple's UIKit/SwiftUI springs are: a `response`
 * (seconds for one undamped oscillation) and a `dampingRatio` (1 = critically damped,
 * < 1 overshoots). They are time-based, so they feel the same at 60Hz and 120Hz,
 * and can be retargeted mid-flight without losing velocity.
 *
 * References: WWDC18 "Designing Fluid Interfaces"; Nathan Gitter, "Building Fluid Interfaces".
 */

const MAX_FRAME_MS = 64;
const STEP_MS = 4;

function finite(value, fallback = 0) {
    return Number.isFinite(value) ? value : fallback;
}

/**
 * @param {number} initial
 * @param {{response?: number, dampingRatio?: number, precision?: number}} [options]
 */
export function createSpring(initial, options = {}) {
    let value = finite(initial);
    let target = value;
    let velocity = 0; // units per second
    let lastTime = null;
    let stiffness = 0;
    let damping = 0;
    let precision = 0.01;

    function configure({ response = 0.35, dampingRatio = 1, precision: p = 0.01 } = {}) {
        const safeResponse = Math.max(0.016, finite(response, 0.35));
        stiffness = Math.pow((2 * Math.PI) / safeResponse, 2);
        damping = (4 * Math.PI * Math.max(0, finite(dampingRatio, 1))) / safeResponse;
        precision = Math.max(1e-6, finite(p, 0.01));
    }

    function isSettled() {
        return Math.abs(target - value) < precision && Math.abs(velocity) < precision * 10;
    }

    configure(options);

    return {
        get value() { return value; },
        get target() { return target; },
        get velocity() { return velocity; },
        configure,
        /** Retarget; pass `velocity` (units/s) to hand off a gesture's momentum. */
        setTarget(next, { velocity: v } = {}) {
            target = finite(next, target);
            if (Number.isFinite(v)) velocity = v;
        },
        /** Jump to a value with no motion. */
        snap(next) {
            value = finite(next, value);
            target = value;
            velocity = 0;
            lastTime = null;
        },
        /** Follow input directly (e.g. a finger), remembering its velocity. */
        track(next, now) {
            const v = finite(next, value);
            if (lastTime !== null && Number.isFinite(now) && now > lastTime) {
                velocity = ((v - value) / (now - lastTime)) * 1000;
            }
            value = v;
            target = v;
            lastTime = Number.isFinite(now) ? now : lastTime;
        },
        /** Advance to `now` (ms, e.g. rAF timestamp). */
        tick(now) {
            if (!Number.isFinite(now)) return { value, velocity, settled: isSettled() };
            if (lastTime === null) {
                lastTime = now;
                return { value, velocity, settled: isSettled() };
            }
            let remaining = Math.min(MAX_FRAME_MS, Math.max(0, now - lastTime));
            lastTime = now;
            // Fixed sub-steps keep stiff springs stable regardless of frame rate.
            while (remaining > 0) {
                const step = Math.min(STEP_MS, remaining) / 1000;
                const force = -stiffness * (value - target) - damping * velocity;
                velocity += force * step;
                value += velocity * step;
                remaining -= STEP_MS;
            }
            const settled = isSettled();
            if (settled) {
                value = target;
                velocity = 0;
            }
            return { value, velocity, settled };
        }
    };
}

/**
 * iOS-style rubber banding: the further past the edge, the less it moves.
 * @param {number} offset distance past the boundary (signed)
 * @param {number} dimension size of the scrolling viewport along the axis
 */
export function rubberband(offset, dimension, constant = 0.55) {
    const d = Math.max(1, finite(dimension, 1));
    const x = Math.abs(finite(offset));
    const result = (1 - 1 / ((x * constant) / d + 1)) * d;
    return Math.sign(offset) * result;
}

/**
 * Where a flick would come to rest (UIScrollView deceleration).
 * @param {number} velocity units per second
 */
export function projectDistance(velocity, decelerationRate = 0.998) {
    const rate = Math.min(0.9999, Math.max(0, finite(decelerationRate, 0.998)));
    return (finite(velocity) / 1000) * rate / (1 - rate);
}

/**
 * Whether a wheel event is a horizontal trackpad swipe (pixel deltas, mostly sideways).
 * Mouse wheels and vertical scrolling keep their discrete behaviour.
 * @param {WheelEvent} event
 */
export function isHorizontalTrackpadWheel(event) {
    if (!event || event.ctrlKey || event.metaKey) return false;
    if (event.deltaMode !== 0) return false;
    const absX = Math.abs(event.deltaX);
    return absX > 0 && absX >= Math.abs(event.deltaY);
}

/**
 * Turns a stream of trackpad wheel events into begin / move / end callbacks.
 *
 * macOS keeps sending decaying "momentum" deltas after the fingers lift. Those are detected
 * (a sustained drop from the peak delta) and treated as the end of the gesture, so the UI can
 * hand off to a spring instead of being dragged along by synthetic events. Events are then
 * swallowed until the stream goes quiet.
 *
 * @param {{
 *   onStart?: () => void,
 *   onMove?: (total: number, delta: number) => void,
 *   onEnd?: (total: number, velocity: number) => void,
 *   quietMs?: number,
 *   now?: () => number
 * }} handlers
 */
export function createWheelGesture({ onStart, onMove, onEnd, quietMs = 90, now = () => performance.now() } = {}) {
    let active = false;
    let swallowing = false;
    let total = 0;
    let peak = 0;
    let decayCount = 0;
    let lastAbs = 0;
    let lastEventAt = -Infinity;
    let timer = null;
    const samples = [];

    function velocity() {
        const t = now();
        const recent = samples.filter((s) => t - s.t <= 100);
        if (recent.length < 2) return 0;
        const span = recent[recent.length - 1].t - recent[0].t;
        if (span <= 0) return 0;
        const distance = recent.slice(1).reduce((sum, s) => sum + s.d, 0);
        return (distance / span) * 1000;
    }

    function finish() {
        if (!active) return;
        active = false;
        swallowing = true;
        const v = velocity();
        samples.length = 0;
        onEnd?.(total, v);
    }

    function scheduleQuiet() {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            finish();
            swallowing = false;
        }, quietMs);
    }

    return {
        get active() { return active; },
        /** Feed a signed delta (e.g. -event.deltaX). Returns false if the event was swallowed. */
        push(delta) {
            const d = finite(delta);
            const t = now();
            const gap = t - lastEventAt;
            lastEventAt = t;
            if (swallowing && gap < quietMs) {
                scheduleQuiet();
                return false;
            }
            swallowing = false;
            if (!active) {
                active = true;
                total = 0;
                peak = 0;
                decayCount = 0;
                lastAbs = 0;
                samples.length = 0;
                onStart?.();
            }
            const abs = Math.abs(d);
            if (abs > peak) peak = abs;
            decayCount = abs < lastAbs && abs < peak * 0.6 ? decayCount + 1 : 0;
            lastAbs = abs;
            total += d;
            samples.push({ t, d });
            if (samples.length > 20) samples.shift();
            onMove?.(total, d);
            scheduleQuiet();
            if (peak > 4 && decayCount >= 3) {
                finish();
            }
            return true;
        },
        cancel() {
            if (timer) clearTimeout(timer);
            timer = null;
            active = false;
            swallowing = false;
            samples.length = 0;
        }
    };
}

export function prefersReducedMotion() {
    try {
        return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    } catch {
        return false;
    }
}
