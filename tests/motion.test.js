import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    createSpring,
    createWheelGesture,
    isHorizontalTrackpadWheel,
    projectDistance,
    rubberband
} from '../scripts/shared/motion.js';

function run(spring, fromMs, toMs, stepMs) {
    let result = null;
    for (let t = fromMs; t <= toMs; t += stepMs) result = spring.tick(t);
    return result;
}

describe('createSpring', () => {
    it('settles on the target', () => {
        const spring = createSpring(0, { response: 0.3, dampingRatio: 1 });
        spring.setTarget(100);
        const result = run(spring, 0, 2000, 16);
        expect(result.settled).toBe(true);
        expect(spring.value).toBe(100);
    });

    it('a critically damped spring does not overshoot', () => {
        const spring = createSpring(0, { response: 0.3, dampingRatio: 1 });
        spring.setTarget(100);
        let max = 0;
        for (let t = 0; t <= 1500; t += 16) max = Math.max(max, spring.tick(t).value);
        expect(max).toBeLessThanOrEqual(100.01);
    });

    it('an underdamped spring overshoots', () => {
        const spring = createSpring(0, { response: 0.3, dampingRatio: 0.5 });
        spring.setTarget(100);
        let max = 0;
        for (let t = 0; t <= 1500; t += 16) max = Math.max(max, spring.tick(t).value);
        expect(max).toBeGreaterThan(105);
    });

    it('moves the same at 60Hz and 120Hz', () => {
        const a = createSpring(0, { response: 0.4, dampingRatio: 0.9 });
        const b = createSpring(0, { response: 0.4, dampingRatio: 0.9 });
        a.setTarget(100);
        b.setTarget(100);
        run(a, 0, 200, 1000 / 60);
        run(b, 0, 200, 1000 / 120);
        expect(Math.abs(a.value - b.value)).toBeLessThan(2);
    });

    it('keeps velocity when retargeted and accepts a handed-off velocity', () => {
        const spring = createSpring(0, { response: 0.4, dampingRatio: 1 });
        spring.setTarget(0, { velocity: 2000 });
        spring.tick(0);
        const { value } = spring.tick(16);
        expect(value).toBeGreaterThan(0);
    });

    it('track() follows input directly and measures its velocity', () => {
        const spring = createSpring(0);
        spring.track(0, 0);
        spring.track(10, 10);
        expect(spring.value).toBe(10);
        expect(spring.velocity).toBeCloseTo(1000);
    });
});

describe('rubberband', () => {
    it('resists more the further it is pulled and never exceeds the dimension', () => {
        const small = rubberband(50, 1000);
        const large = rubberband(500, 1000);
        expect(small).toBeLessThan(50);
        expect(large).toBeLessThan(500);
        expect(large - small).toBeLessThan(450);
        expect(rubberband(1e9, 1000)).toBeLessThan(1000);
        expect(rubberband(-50, 1000)).toBeCloseTo(-small);
    });
});

describe('projectDistance', () => {
    it('projects further for faster flicks', () => {
        expect(projectDistance(1000)).toBeCloseTo(499, 0);
        expect(projectDistance(-2000)).toBeLessThan(projectDistance(-1000));
        expect(projectDistance(0)).toBe(0);
    });
});

describe('isHorizontalTrackpadWheel', () => {
    it('accepts pixel-mode horizontal swipes only', () => {
        expect(isHorizontalTrackpadWheel({ deltaMode: 0, deltaX: 6, deltaY: 1 })).toBe(true);
        expect(isHorizontalTrackpadWheel({ deltaMode: 0, deltaX: 0, deltaY: 100 })).toBe(false);
        expect(isHorizontalTrackpadWheel({ deltaMode: 1, deltaX: 3, deltaY: 0 })).toBe(false);
        expect(isHorizontalTrackpadWheel({ deltaMode: 0, deltaX: 6, deltaY: 0, ctrlKey: true })).toBe(false);
    });
});

describe('createWheelGesture', () => {
    afterEach(() => vi.useRealTimers());

    it('reports start, cumulative moves, and an end after the stream goes quiet', () => {
        vi.useFakeTimers();
        let clock = 0;
        const events = [];
        const gesture = createWheelGesture({
            now: () => clock,
            onStart: () => events.push('start'),
            onMove: (total) => events.push(total),
            onEnd: (total, velocity) => events.push(['end', total, velocity > 0])
        });
        for (const d of [5, 5, 5]) {
            clock += 16;
            gesture.push(d);
        }
        vi.advanceTimersByTime(100);
        expect(events).toEqual(['start', 5, 10, 15, ['end', 15, true]]);
    });

    it('ends on decaying momentum and swallows the rest of it', () => {
        vi.useFakeTimers();
        let clock = 0;
        const ends = [];
        const moves = [];
        const gesture = createWheelGesture({
            now: () => clock,
            onMove: (total) => moves.push(total),
            onEnd: (total) => ends.push(total)
        });
        for (const d of [20, 30, 30, 15, 10, 6, 4, 2, 1]) {
            clock += 16;
            gesture.push(d);
        }
        expect(ends).toHaveLength(1);
        expect(moves.length).toBeLessThan(9);
        vi.advanceTimersByTime(100);
        expect(ends).toHaveLength(1);
    });
});
