import { beforeEach, describe, expect, it } from 'vitest';
import {
    blurActiveElementWithin,
    findFocusableFallback,
    restoreFocus
} from '../../scripts/shared/focus-restoration.js';

describe('focus-restoration', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    it('restoreFocus should fall back when previous active element is disconnected or disabled', () => {
        const previous = document.createElement('button');
        previous.disabled = true;

        const fallback = document.createElement('button');
        fallback.type = 'button';
        fallback.id = 'fallback';
        document.body.appendChild(fallback);

        const restored = restoreFocus(previous);

        expect(restored).toBe(true);
        expect(document.activeElement).toBe(fallback);
    });

    it('findFocusableFallback should skip elements inside excludeRoot', () => {
        const excludeRoot = document.createElement('div');
        const excludedButton = document.createElement('button');
        excludedButton.type = 'button';
        excludeRoot.appendChild(excludedButton);

        const safeButton = document.createElement('button');
        safeButton.type = 'button';
        safeButton.id = 'safe';

        document.body.append(excludeRoot, safeButton);

        expect(findFocusableFallback(excludeRoot)).toBe(safeButton);
    });

    it('findFocusableFallback should skip elements under nested aria-hidden ancestors', () => {
        const hiddenAncestor = document.createElement('div');
        hiddenAncestor.setAttribute('aria-hidden', 'true');
        const nested = document.createElement('div');
        const hiddenButton = document.createElement('button');
        hiddenButton.type = 'button';
        nested.appendChild(hiddenButton);
        hiddenAncestor.appendChild(nested);

        const visibleButton = document.createElement('button');
        visibleButton.type = 'button';
        visibleButton.id = 'visible';

        document.body.append(hiddenAncestor, visibleButton);

        expect(findFocusableFallback()).toBe(visibleButton);
    });

    it('blurActiveElementWithin should return false when active element is already outside root', () => {
        const root = document.createElement('div');
        const inside = document.createElement('button');
        inside.type = 'button';
        root.appendChild(inside);

        const outside = document.createElement('button');
        outside.type = 'button';
        document.body.append(root, outside);
        outside.focus();

        expect(blurActiveElementWithin(root)).toBe(false);
        expect(document.activeElement).toBe(outside);
    });
});
