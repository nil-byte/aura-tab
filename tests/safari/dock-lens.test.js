import { describe, expect, it } from 'vitest';
import { bezelSlope, createDockLens, isLensSupported, lensDisplacement } from '../../scripts/domains/quicklinks/dock-lens.js';

describe('dock lens profile', () => {
    it('bends most at the outer edge and fades to flat glass inside the bezel', () => {
        expect(bezelSlope(0)).toBeGreaterThan(0.95);
        expect(bezelSlope(0.3)).toBeLessThan(bezelSlope(0.1));
        expect(bezelSlope(0.6)).toBeLessThan(bezelSlope(0.3));
        expect(bezelSlope(1)).toBe(0);
        expect(bezelSlope(2)).toBe(0);
    });

    it('pulls the backdrop towards the centre along each edge', () => {
        const [w, h, r, bezel] = [400, 80, 30, 20];
        const [lx] = lensDisplacement(2, 40, w, h, r, bezel);
        const [rx] = lensDisplacement(398, 40, w, h, r, bezel);
        const [, ty] = lensDisplacement(200, 2, w, h, r, bezel);
        const [, by] = lensDisplacement(200, 78, w, h, r, bezel);
        expect(lx).toBeGreaterThan(0.5);
        expect(rx).toBeLessThan(-0.5);
        expect(ty).toBeGreaterThan(0.5);
        expect(by).toBeLessThan(-0.5);
    });

    it('leaves the flat middle and the area outside the shape untouched', () => {
        expect(lensDisplacement(200, 40, 400, 80, 30, 20)).toEqual([0, 0]);
        expect(lensDisplacement(1, 1, 400, 80, 30, 20)).toEqual([0, 0]);
    });

    it('is off where SVG backdrop filters are unavailable (jsdom, Safari)', () => {
        expect(isLensSupported()).toBe(false);
        const lens = createDockLens(document.createElement('div'));
        expect(lens.active).toBe(false);
        expect(() => lens.setRestSize(100, 40, 10)).not.toThrow();
    });
});
