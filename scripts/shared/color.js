function readRgb(value) {
    const text = String(value ?? '').trim();
    const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
        const digits = hex[1].length === 3 ? hex[1].replace(/./g, '$&$&') : hex[1];
        return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16));
    }

    const rgb = text.match(/^rgba?\(([^()]*)\)$/i);
    if (!rgb) return null;
    const args = rgb[1].trim();
    const legacy = args.includes(',');
    const [channels, ...alpha] = legacy ? [args] : args.split('/');
    const parts = legacy ? channels.split(',') : channels.trim().split(/\s+/);
    if (legacy && parts.length === 4) alpha.push(parts.pop());
    if (parts.length !== 3 || alpha.length > 1) return null;
    const number = /^[+-]?(?:\d+|\d*\.\d+)%?$/;
    if (![...parts, ...alpha].every((part) => number.test(part.trim()))) return null;
    return parts.map((part) => {
        const channel = parseFloat(part) * (part.trim().endsWith('%') ? 255 / 100 : 1);
        return Math.max(0, Math.min(255, channel));
    });
}

function luminance(rgb, scale) {
    const [r, g, b] = rgb.map((value) => {
        const c = (value / 255) * scale;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Relative luminance of the RGB channels, or null for an unrecognized color. */
export function colorLuminance(value) {
    const rgb = readRgb(value);
    return rgb && luminance(rgb, 1);
}

/** Composite the black overlay in sRGB before calculating the displayed luminance. */
export function resolveBackdropTone(color, { threshold = 0.45, overlayAlpha = 0 } = {}) {
    const rgb = readRgb(color);
    if (!rgb) return null;
    const alpha = Number.isFinite(overlayAlpha) ? Math.max(0, Math.min(1, overlayAlpha)) : 0;
    return luminance(rgb, 1 - alpha) > threshold ? 'light' : 'dark';
}
