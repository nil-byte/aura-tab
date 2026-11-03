import { describe, expect, it } from 'vitest';
import { TOAST_ICONS } from '../../scripts/shared/toast.js';

function pathDFromSvgMarkup(markup) {
    const m = markup.match(/\sd="([^"]+)"/);
    return m ? m[1] : '';
}

describe('TOAST_ICONS', () => {
    it('defines four types with single path and viewBox 24', () => {
        expect(Object.keys(TOAST_ICONS).sort()).toEqual(['error', 'info', 'success', 'warning']);
        for (const key of Object.keys(TOAST_ICONS)) {
            const html = TOAST_ICONS[key];
            expect(html).toMatch(/viewBox="0 0 24 24"/);
            expect(html).toMatch(/stroke-width="1\.5"/);
            expect((html.match(/<path/g) || []).length).toBe(1);
            expect(pathDFromSvgMarkup(html).length).toBeGreaterThan(10);
        }
    });
});
