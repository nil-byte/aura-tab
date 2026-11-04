/**
 * Trackpad wheel gesture recognition: start, 1:1 movement, momentum and end.
 *
 * Ported from xiel/wheel-gestures (MIT, https://github.com/xiel/wheel-gestures), the recogniser
 * behind Embla Carousel's wheel plugin. Browsers do not say when fingers leave a Mac trackpad; the
 * OS keeps sending "momentum" wheel events that decay exponentially. Pairs of events are merged
 * into velocity samples, and momentum is recognised only when the last five velocity ratios all
 * fall in a steady-decay band (0.6–0.96). A finger merely slowing down is too irregular to match,
 * and a sudden larger delta during momentum means the user touched down again.
 */

const ACC_FACTOR_MIN = 0.6;
const ACC_FACTOR_MAX = 0.96;
const EVENTS_TO_MERGE = 2;
const EVENTS_TO_ANALYZE = 5;
const DELTA_MAX_ABS = 700;
const LINE_HEIGHT = 16 * 1.125;
const DECAY = 0.996;

/** Distance a flick would travel (px), from a velocity in px/ms (wheel-gestures' projection). */
export function projectWheelVelocity(velocityPxMs, decay = DECAY) {
    return (velocityPxMs * decay) / (1 - decay);
}

function normalizeDelta(event) {
    const unit = [1, LINE_HEIGHT, globalThis.innerHeight || 800][event.deltaMode] || 1;
    // Positive = content moves right/down (finger direction), like a drag.
    const clamp = (v) => Math.max(-DELTA_MAX_ABS, Math.min(DELTA_MAX_ABS, v));
    return [clamp(-event.deltaX * unit), clamp(-event.deltaY * unit)];
}

function createState() {
    return {
        isStarted: false,
        isMomentum: false,
        startPublished: false,
        movement: [0, 0],
        velocity: [0, 0],
        lastAbsDelta: 0,
        toMerge: [],
        lastPoint: null,
        accelerationFactors: [],
        endTimeout: 400
    };
}

/**
 * @param {(state: {
 *   delta: [number, number], movement: [number, number], velocity: [number, number],
 *   isStart: boolean, isMomentum: boolean, isEnding: boolean, wasMomentum: boolean
 * }) => void} onWheel
 */
export function createWheelGestures(onWheel) {
    let state = createState();
    let endTimer = null;
    let previousMomentum = false;

    function publish(extra) {
        const event = {
            delta: [0, 0],
            movement: state.movement,
            velocity: state.velocity,
            isStart: false,
            isEnding: false,
            isMomentum: state.isMomentum,
            wasMomentum: previousMomentum,
            ...extra
        };
        previousMomentum = event.isMomentum;
        onWheel(event);
    }

    function start() {
        state = createState();
        state.isStarted = true;
        previousMomentum = false;
    }

    function end() {
        if (!state.isStarted) return;
        publish({ isEnding: true });
        state.isStarted = false;
        state.isMomentum = false;
    }

    function scheduleEnd() {
        clearTimeout(endTimer);
        endTimer = setTimeout(end, state.endTimeout);
    }

    function updateVelocity(point) {
        const previous = state.lastPoint;
        state.lastPoint = point;
        if (!previous) return;
        const dt = point.t - previous.t;
        if (!(dt > 0)) return;
        const velocity = point.d.map((d) => d / dt);
        state.accelerationFactors.push(velocity.map((v, i) => v / (state.velocity[i] || 1)));
        state.velocity = velocity;
        // Wait a little longer than the current event spacing before calling the gesture over.
        let timeout = Math.ceil(dt / 10) * 10 * 1.2;
        if (!state.isMomentum) timeout = Math.max(100, timeout * 2);
        state.endTimeout = Math.min(1000, Math.round(timeout));
    }

    function detectMomentum() {
        if (state.accelerationFactors.length < EVENTS_TO_ANALYZE) return;
        const recent = state.accelerationFactors.slice(-EVENTS_TO_ANALYZE);
        state.accelerationFactors = recent;
        const decaying = recent.every((factors) => {
            const sameRate = factors[0] < 1 && factors[0] === factors[1];
            const inBand = factors.every((f) => f === 0 || (f >= ACC_FACTOR_MIN && f <= ACC_FACTOR_MAX));
            return sameRate || inBand;
        });
        if (decaying) state.isMomentum = true;
    }

    return {
        /** Feed a native WheelEvent. */
        feed(event) {
            const delta = normalizeDelta(event);
            const absMax = Math.max(Math.abs(delta[0]), Math.abs(delta[1]));
            if (!state.isStarted) {
                start();
            } else if (state.isMomentum && absMax > Math.max(2, state.lastAbsDelta * 2)) {
                // Fingers back on the trackpad during momentum: a new gesture.
                end();
                start();
            }
            state.movement = [state.movement[0] + delta[0], state.movement[1] + delta[1]];
            state.lastAbsDelta = absMax;
            state.toMerge.push({ d: delta, t: event.timeStamp });
            if (state.toMerge.length === EVENTS_TO_MERGE) {
                const merged = {
                    d: [
                        state.toMerge[0].d[0] + state.toMerge[1].d[0],
                        state.toMerge[0].d[1] + state.toMerge[1].d[1]
                    ],
                    t: (state.toMerge[0].t + state.toMerge[1].t) / 2
                };
                state.toMerge.length = 0;
                updateVelocity(merged);
                if (!state.isMomentum) detectMomentum();
            } else if (!state.startPublished) {
                state.velocity = delta.map((d) => d / state.endTimeout);
            }
            publish({ delta, isStart: !state.startPublished });
            state.startPublished = true;
            scheduleEnd();
        },
        cancel() {
            clearTimeout(endTimer);
            endTimer = null;
            state = createState();
        }
    };
}
