import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWheelGestures, projectWheelVelocity } from '../scripts/shared/wheel-gestures.js';

function feedAll(gestures, deltas, { start = 0, step = 16 } = {}) {
    let t = start;
    for (const d of deltas) {
        t += step;
        gestures.feed({ deltaX: d, deltaY: 0, deltaMode: 0, timeStamp: t });
    }
    return t;
}

describe('wheel gesture recognition', () => {
    afterEach(() => vi.useRealTimers());

    it('does not mistake a finger slowing down for momentum', () => {
        vi.useFakeTimers();
        const states = [];
        const gestures = createWheelGestures((s) => states.push(s));
        // Irregular speed changes while the finger stays down.
        feedAll(gestures, [6, 12, 20, 26, 28, 24, 18, 13, 9, 7, 6, 6, 8, 12, 16, 18, 14, 9, 6, 4]);
        expect(states.some((s) => s.isMomentum)).toBe(false);
        expect(states[0].isStart).toBe(true);
        expect(states.at(-1).movement[0]).toBeLessThan(0);
    });

    it('recognises an exponentially decaying tail as momentum', () => {
        vi.useFakeTimers();
        const states = [];
        const gestures = createWheelGestures((s) => states.push(s));
        const finger = [8, 18, 30, 36, 34];
        const momentum = [];
        let d = 34;
        for (let i = 0; i < 40; i++) {
            d *= 0.92;
            momentum.push(Math.max(1, Math.round(d)));
        }
        feedAll(gestures, [...finger, ...momentum]);
        const firstMomentum = states.findIndex((s) => s.isMomentum);
        expect(firstMomentum).toBeGreaterThan(finger.length);
        expect(firstMomentum).toBeLessThan(finger.length + 20);
        expect(states[firstMomentum].wasMomentum).toBe(false);
    });

    it('ends after the stream goes quiet', () => {
        vi.useFakeTimers();
        const states = [];
        const gestures = createWheelGestures((s) => states.push(s));
        feedAll(gestures, [10, 10, 10, 10]);
        vi.advanceTimersByTime(1100);
        expect(states.at(-1).isEnding).toBe(true);
    });

    it('treats a strong delta during momentum as a new touch', () => {
        vi.useFakeTimers();
        const states = [];
        const gestures = createWheelGestures((s) => states.push(s));
        const tail = [];
        let d = 40;
        for (let i = 0; i < 20; i++) tail.push(Math.round((d *= 0.9)));
        const t = feedAll(gestures, [20, 40, 40, ...tail]);
        expect(states.at(-1).isMomentum).toBe(true);
        feedAll(gestures, [30], { start: t });
        const restart = states.findIndex((s, i) => i > 0 && s.isStart);
        expect(restart).toBeGreaterThan(0);
        expect(states[restart - 1].isEnding).toBe(true);
    });

    it('projects further for faster releases', () => {
        expect(projectWheelVelocity(1)).toBeCloseTo(249, 0);
        expect(projectWheelVelocity(-2)).toBeLessThan(projectWheelVelocity(-1));
    });
});
