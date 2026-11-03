/**
 * Liquid-glass edge refraction for the Dock surface (Chromium only).
 *
 * The rim of the glass is modelled as a convex squircle bezel (height y = ⁴√(1-(1-x)⁴), after
 * kube.io's "Liquid Glass in the Browser"). Its slope bends the backdrop towards the centre, which
 * reads as a thick lens at the edges while the middle stays flat. The bend is encoded in a
 * displacement map (R = x, G = y, 128 = none) and applied with an SVG filter in `backdrop-filter`,
 * so it refracts the browser's real backdrop (wallpaper, overlay, brightness) with no copy to keep
 * in sync. Safari cannot use SVG filters as backdrop filters and keeps the plain glass.
 */
import { IS_SAFARI } from '../../platform/target.js';

export const LENS_FILTER_ID = 'aura-dock-lens';

const LENS = Object.freeze({
    bezelRatio: 0.42,     // bezel width relative to the corner radius
    maxBezelPx: 22,
    scalePx: 18,          // strongest displacement, at the steepest part of the rim
    mapResolution: 1      // map pixels per CSS pixel (the filter stretches it)
});

/**
 * How strongly the bezel bends light at x ∈ [0, 1] (0 = outer edge, 1 = where the flat top starts):
 * the sine of the surface normal's tilt, so it saturates at the edge and fades smoothly inwards.
 */
export function bezelSlope(x) {
    const t = Math.min(1, Math.max(0, x));
    if (t >= 1) return 0;
    const u = 1 - t;
    // d/dx (1 - u⁴)^¼ = u³ (1 - u⁴)^(-¾)
    const slope = Math.pow(u, 3) * Math.pow(Math.max(1e-6, 1 - Math.pow(u, 4)), -0.75);
    return slope / Math.sqrt(1 + slope * slope);
}

/**
 * Displacement at a point of a rounded rectangle, in [-1, 1] per axis, pointing inwards.
 * @returns {[number, number]}
 */
export function lensDisplacement(px, py, width, height, radius, bezel) {
    const r = Math.min(radius, width / 2, height / 2);
    // Signed distance to the rounded rectangle and its outward normal.
    const qx = Math.abs(px - width / 2) - (width / 2 - r);
    const qy = Math.abs(py - height / 2) - (height / 2 - r);
    let nx;
    let ny;
    let inside;
    if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy) || 1;
        nx = qx / len;
        ny = qy / len;
        inside = r - Math.hypot(qx, qy);
    } else if (qx > qy) {
        nx = 1;
        ny = 0;
        inside = r - qx;
    } else {
        nx = 0;
        ny = 1;
        inside = r - qy;
    }
    if (inside <= 0 || inside >= bezel) return [0, 0];
    const strength = bezelSlope(inside / bezel);
    const sx = px < width / 2 ? -1 : 1;
    const sy = py < height / 2 ? -1 : 1;
    // Sample from further inside the glass: pull pixels towards the centre.
    return [-nx * sx * strength, -ny * sy * strength];
}

function buildMapDataUrl(width, height, radius) {
    const w = Math.max(2, Math.round(width * LENS.mapResolution));
    const h = Math.max(2, Math.round(height * LENS.mapResolution));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const image = ctx.createImageData(w, h);
    const bezel = Math.min(LENS.maxBezelPx, radius * LENS.bezelRatio + 6) * LENS.mapResolution;
    const r = radius * LENS.mapResolution;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const [dx, dy] = lensDisplacement(x + 0.5, y + 0.5, w, h, r, bezel);
            const i = (y * w + x) * 4;
            image.data[i] = Math.round(128 + dx * 127);
            image.data[i + 1] = Math.round(128 + dy * 127);
            image.data[i + 2] = 128;
            image.data[i + 3] = 255;
        }
    }
    ctx.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
}

export function isLensSupported() {
    if (IS_SAFARI) return false;
    try {
        if (globalThis.matchMedia?.('(prefers-reduced-transparency: reduce)').matches) return false;
        return Boolean(globalThis.CSS?.supports?.('backdrop-filter', `url(#${LENS_FILTER_ID})`));
    } catch {
        return false;
    }
}

/**
 * Adds the lens to a glass element. The map is rebuilt for the resting size; while the Dock
 * magnifies, the same map is stretched to the live size (only the side bezels widen briefly).
 * @param {HTMLElement} host element whose backdrop-filter references the lens
 */
export function createDockLens(host) {
    if (!host || !isLensSupported()) {
        return { active: false, setRestSize() {}, setLiveSize() {}, destroy() {} };
    }
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.position = 'absolute';
    svg.style.pointerEvents = 'none';
    const filter = document.createElementNS(SVG_NS, 'filter');
    filter.id = LENS_FILTER_ID;
    // Region in element-box units (always covers the glass); primitives in px so `scale` and the
    // map size are real pixels.
    filter.setAttribute('filterUnits', 'objectBoundingBox');
    filter.setAttribute('primitiveUnits', 'userSpaceOnUse');
    filter.setAttribute('color-interpolation-filters', 'sRGB');
    filter.setAttribute('x', '0');
    filter.setAttribute('y', '0');
    filter.setAttribute('width', '1');
    filter.setAttribute('height', '1');
    const map = document.createElementNS(SVG_NS, 'feImage');
    map.setAttribute('x', '0');
    map.setAttribute('y', '0');
    map.setAttribute('preserveAspectRatio', 'none');
    map.setAttribute('result', 'lensMap');
    const displace = document.createElementNS(SVG_NS, 'feDisplacementMap');
    displace.setAttribute('in', 'SourceGraphic');
    displace.setAttribute('in2', 'lensMap');
    displace.setAttribute('scale', String(LENS.scalePx));
    displace.setAttribute('xChannelSelector', 'R');
    displace.setAttribute('yChannelSelector', 'G');
    filter.append(map, displace);
    svg.append(filter);
    document.body.appendChild(svg);

    let restKey = '';
    const setSize = (width, height) => {
        const w = `${Math.max(1, width).toFixed(1)}`;
        const h = `${Math.max(1, height).toFixed(1)}`;
        map.setAttribute('width', w);
        map.setAttribute('height', h);
    };

    return {
        active: true,
        setRestSize(width, height, radius) {
            if (!(width > 0) || !(height > 0)) return;
            const key = `${Math.round(width)}x${Math.round(height)}r${Math.round(radius)}`;
            if (key !== restKey) {
                const url = buildMapDataUrl(width, height, radius);
                if (!url) return;
                restKey = key;
                map.setAttribute('href', url);
            }
            setSize(width, height);
        },
        setLiveSize(width, height) {
            if (restKey) setSize(width, height);
        },
        destroy() {
            svg.remove();
        }
    };
}
