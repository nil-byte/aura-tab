import { describe, expect, it } from 'vitest';
import { resolvePagerTarget } from '../scripts/domains/quicklinks/launchpad-pager.js';

const width = 1000;
const pageCount = 4;

describe('resolvePagerTarget', () => {
    it('returns to the start page after a short, slow drag', () => {
        expect(resolvePagerTarget({ startPage: 1, offset: -1100, velocity: 0, width, pageCount })).toBe(1);
    });

    it('turns the page once dragged past halfway', () => {
        expect(resolvePagerTarget({ startPage: 1, offset: -1600, velocity: 0, width, pageCount })).toBe(2);
        expect(resolvePagerTarget({ startPage: 1, offset: -400, velocity: 0, width, pageCount })).toBe(0);
    });

    it('turns the page on a quick flick even when barely moved', () => {
        expect(resolvePagerTarget({ startPage: 1, offset: -1080, velocity: -1500, width, pageCount })).toBe(2);
        expect(resolvePagerTarget({ startPage: 1, offset: -920, velocity: 1500, width, pageCount })).toBe(0);
    });

    it('moves at most one page per gesture', () => {
        expect(resolvePagerTarget({ startPage: 0, offset: -900, velocity: -20000, width, pageCount })).toBe(1);
    });

    it('stays inside the first and last page', () => {
        expect(resolvePagerTarget({ startPage: 0, offset: 200, velocity: 3000, width, pageCount })).toBe(0);
        expect(resolvePagerTarget({ startPage: 3, offset: -3200, velocity: -3000, width, pageCount })).toBe(3);
    });
});
