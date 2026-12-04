import { expect, it } from 'vitest';
import { colorLuminance, resolveBackdropTone } from '../scripts/shared/color.js';

it('uses the displayed RGB channels after the black overlay is composited', () => {
    expect(resolveBackdropTone('#fff', { threshold: 0.14, overlayAlpha: 0.8 })).toBe('dark');
    expect(resolveBackdropTone('#fff', { threshold: 0.14, overlayAlpha: 0 })).toBe('light');
});

it('accepts complete RGB colors and clamps out-of-range channels', () => {
    expect(colorLuminance('rgb(999, 255, 255)')).toBeCloseTo(1);
    expect(colorLuminance('rgba(128, 128, 128, 1)')).toBeCloseTo(colorLuminance('#808080'));
    expect(colorLuminance('rgb(128 128 128)')).toBeCloseTo(colorLuminance('#808080'));
    expect(colorLuminance('rgb(255, 255, 255oops')).toBeNull();
});
