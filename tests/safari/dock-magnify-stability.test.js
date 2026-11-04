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

    it('should keep the icon under the pointer in place while the dock grows around it', async () => {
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
        // The surface stretches by exactly the growth, split around the pointer.
        expect(frame.insetLeft).toBeLessThan(0);
        expect(frame.insetRight).toBeLessThan(0);
        expect(-(frame.insetLeft + frame.insetRight)).toBeCloseTo(frame.growth, 6);

        dock._applyMagnifierFrame(frame);
        expect(dock.surface.style.left).toBe(`${frame.insetLeft.toFixed(2)}px`);
        expect(dock.surface.style.right).toBe(`${frame.insetRight.toFixed(2)}px`);

        const hovered = frame.slots.find((slot) => Math.abs(slot.center - cursorX) < 1e-6);
        expect(hovered.translate).toBeCloseTo(0, 6);

        // Near the end of the dock it extends outward on that side instead of shifting the
        // hovered icon away from the pointer.
        const edgeX = frame.slots[1].center;
        const edgeFrame = dock._computeMagnifierFrame(edgeX, 1);
        expect(edgeFrame.slots[1].translate).toBeCloseTo(0, 6);
        expect(Math.abs(edgeFrame.insetLeft)).toBeLessThan(Math.abs(edgeFrame.insetRight));

        const resting = dock._computeMagnifierFrame(cursorX, 0);
        expect(resting.growth).toBeCloseTo(0, 6);
        for (const slot of resting.slots) {
            expect(slot.scale).toBeCloseTo(1, 6);
            expect(slot.translate).toBeCloseTo(0, 6);
        }

        dock.destroy?.();
    });
});
describe('Dock liquid glass tone', () => {
    beforeEach(() => {
        mountDockDom();
    });

    afterEach(() => {
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    it('reads wallpaper brightness from the applied background colour', async () => {
        const { dock } = await freshDockWithMocks();
        const { colorLuminance } = await import('../../scripts/domains/quicklinks/dock.js');
        dock.init();

        expect(colorLuminance('#ffffff')).toBeCloseTo(1, 3);
        expect(colorLuminance('rgb(0, 0, 0)')).toBe(0);
        expect(colorLuminance('not a colour')).toBeNull();

        window.dispatchEvent(new CustomEvent('background:applied', { detail: { color: '#f2efe8' } }));
        expect(dock.container.dataset.backdropTone).toBe('light');
        window.dispatchEvent(new CustomEvent('background:applied', { detail: { color: 'rgb(20, 24, 40)' } }));
        expect(dock.container.dataset.backdropTone).toBe('dark');

        dock.destroy?.();
    });
});
