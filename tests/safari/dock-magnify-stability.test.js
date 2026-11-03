import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { freshDockWithMocks, mountDockDom } from './dock-test-helpers.js';

describe('Dock magnifier stability', () => {
    beforeEach(() => {
        mountDockDom();
    });

    afterEach(() => {
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    it('should keep stable frames with cached anchor centers under repeated hover updates', async () => {
        const { dock } = await freshDockWithMocks();
        dock.init();

        const item = document.querySelector('.quicklink-item[data-id="id-1"]');
        expect(item).toBeTruthy();

        dock._refreshMagnifierAnchorCenters();

        let rectReadCount = 0;
        item.getBoundingClientRect = () => {
            rectReadCount += 1;
            return { left: 100, width: 100, top: 0, right: 200, bottom: 50, height: 50, x: 100, y: 0, toJSON() { return {}; } };
        };

        dock._hoverX = 180;
        dock._updateMagnifierTargets();
        const first = dock._computeMagnifierFrame(180, 1).slots.find((slot) => slot.el === item);
        const second = dock._computeMagnifierFrame(180, 1).slots.find((slot) => slot.el === item);

        expect(rectReadCount).toBe(0);
        expect(second.scale).toBeCloseTo(first.scale, 6);
        expect(second.translate).toBeCloseTo(first.translate, 6);

        dock.destroy?.();
    });

    it('should apply lower magnification weight to separators than icon items', async () => {
        const { dock } = await freshDockWithMocks();
        dock.init();

        const item = document.querySelector('.quicklink-item[data-id="id-1"]');
        const separator = document.querySelector('.dock-separator');
        expect(item).toBeTruthy();
        expect(separator).toBeTruthy();

        const anchorX = 220;
        dock._magnifierAnchorCenters = new Map([
            [item, anchorX],
            [separator, anchorX]
        ]);

        dock._hoverX = anchorX;
        dock._updateMagnifierTargets();
        const { slots } = dock._computeMagnifierFrame(anchorX, 1);
        const itemScale = slots.find((slot) => slot.el === item)?.scale;
        const separatorScale = slots.find((slot) => slot.el === separator)?.scale;

        expect(itemScale).toBeGreaterThan(separatorScale);
        expect(separatorScale).toBeGreaterThan(1);

        dock.destroy?.();
    });

    it('should grow the dock symmetrically and push neighbours away from the pointer', async () => {
        const { dock } = await freshDockWithMocks();
        dock.init();

        const elements = dock._collectMagnifierElements();
        dock._magnifierAnchorCenters = new Map(elements.map((el, index) => [el, 100 + index * 60]));
        const cursorX = 100 + Math.floor(elements.length / 2) * 60;

        dock._hoverX = cursorX;
        dock._updateMagnifierTargets();
        const frame = dock._computeMagnifierFrame(cursorX, 1);

        expect(frame.growth).toBeGreaterThan(0);
        const left = frame.slots[0];
        const right = frame.slots[frame.slots.length - 1];
        expect(left.translate).toBeLessThan(0);
        expect(right.translate).toBeGreaterThan(0);
        // Edge slots move outward by half the total growth, adjusted by their own size change.
        expect(-left.translate).toBeLessThanOrEqual(frame.growth / 2 + 1e-6);
        expect(right.translate).toBeLessThanOrEqual(frame.growth / 2 + 1e-6);

        dock._applyMagnifierFrame(frame);
        expect(dock.surface.style.left).toBe(`${(-frame.growth / 2).toFixed(2)}px`);
        expect(dock.surface.style.right).toBe(`${(-frame.growth / 2).toFixed(2)}px`);

        const resting = dock._computeMagnifierFrame(cursorX, 0);
        expect(resting.growth).toBeCloseTo(0, 6);
        for (const slot of resting.slots) {
            expect(slot.scale).toBeCloseTo(1, 6);
            expect(slot.translate).toBeCloseTo(0, 6);
        }

        dock.destroy?.();
    });
});
