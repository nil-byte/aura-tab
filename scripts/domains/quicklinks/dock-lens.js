/**
 * Liquid-glass edge refraction for the Dock surface.
 *
 * The rim of the glass is modelled as a convex squircle bezel (height y = ⁴√(1-(1-x)⁴), after
 * kube.io's "Liquid Glass in the Browser"). Its slope bends the view towards the centre, which
 * reads as a thick lens at the edges while the middle stays flat. The bend is encoded in a
 * displacement map (R = x, G = y, 128 = none).
 *
 * The map is applied with a plain CSS `filter` to a copy of the wallpaper placed inside the glass
 * and aligned with the real one (the --ct-wallpaper-* variables the background system publishes).
 * Filtering our own layer instead of using `backdrop-filter: url()` keeps Chromium from mixing a
 * stale backdrop snapshot into the magnifying icons, and keeps the filter region as small as the Dock.
 */
import { IS_SAFARI } from '../../platform/target.js';

const LENS_FILTER_ID = 'aura-dock-lens';

const LENS = Object.freeze({
    bezelRatio: 0.75, // bezel width relative to the corner radius
    maxBezelPx: 30,
    scalePx: 32, // strongest displacement, at the steepest part of the rim
    mapResolution: 1 // map pixels per CSS pixel (the filter stretches it)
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

const MAP_CACHE_LIMIT = 8;
const mapDataUrlCache = new Map();
const NEUTRAL_RGBA_U32 = new Uint32Array(new Uint8ClampedArray([128, 128, 128, 255]).buffer)[0];

function buildMapDataUrl(width, height, radius) {
    const w = Math.max(2, Math.round(width * LENS.mapResolution));
    const h = Math.max(2, Math.round(height * LENS.mapResolution));
    const bezel = Math.min(LENS.maxBezelPx, radius * LENS.bezelRatio + 6) * LENS.mapResolution;
    const r = radius * LENS.mapResolution;
    const cacheKey = `${w}x${h}r${Math.round(r * 10)}`;
    if (mapDataUrlCache.has(cacheKey)) {
        const cached = mapDataUrlCache.get(cacheKey);
        mapDataUrlCache.delete(cacheKey);
        mapDataUrlCache.set(cacheKey, cached);
        return cached;
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const image = ctx.createImageData(w, h);
    const data = image.data;
    new Uint32Array(data.buffer).fill(NEUTRAL_RGBA_U32);

    const bezelSpan = Math.min(Math.ceil(bezel) + 1, Math.ceil(Math.max(w, h) / 2));
    const leftStop = Math.min(bezelSpan, w);
    const rightStart = Math.max(bezelSpan, w - bezelSpan);

    const paintPixel = (x, y) => {
        const [dx, dy] = lensDisplacement(x + 0.5, y + 0.5, w, h, r, bezel);
        if (dx === 0 && dy === 0) return;
        const i = (y * w + x) * 4;
        data[i] = Math.round(128 + dx * 127);
        data[i + 1] = Math.round(128 + dy * 127);
    };

    for (let y = 0; y < h; y++) {
        if (y < bezelSpan || y >= h - bezelSpan) {
            for (let x = 0; x < w; x++) paintPixel(x, y);
        } else {
            for (let x = 0; x < leftStop; x++) paintPixel(x, y);
            for (let x = rightStart; x < w; x++) paintPixel(x, y);
        }
    }
    ctx.putImageData(image, 0, 0);
    const url = canvas.toDataURL('image/png');
    if (mapDataUrlCache.size >= MAP_CACHE_LIMIT) {
        const oldestKey = mapDataUrlCache.keys().next().value;
        if (oldestKey !== undefined) mapDataUrlCache.delete(oldestKey);
    }
    mapDataUrlCache.set(cacheKey, url);
    return url;
}

export function isLensSupported() {
    // WebKit renders SVG filters on the CPU; keep Safari on the plain (CSS) glass.
    if (IS_SAFARI) return false;
    try {
        if (globalThis.matchMedia?.('(prefers-reduced-transparency: reduce)').matches) return false;
        return Boolean(globalThis.CSS?.supports?.('filter', `url(#${LENS_FILTER_ID})`));
    } catch {
        return false;
    }
}

/**
 * Builds the optics inside a glass element: a clipped, filtered layer holding a viewport-sized
 * copy of the wallpaper. The map is rebuilt for the resting size; while the Dock magnifies it is
 * stretched to the live size (only the side bezels widen briefly).
 * @param {HTMLElement} host the glass surface (positioned, rounded)
 */
export function createDockLens(host) {
    const inactive = {
        active: false,
        setRestSize() {},
        setLiveSize() {},
        setViewportOrigin() {},
        destroy() {}
    };
    if (!host || !isLensSupported()) return inactive;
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

    const optics = document.createElement('div');
    optics.className = 'dock-glass-optics';
    optics.setAttribute('aria-hidden', 'true');
    const scene = document.createElement('div');
    scene.className = 'dock-glass-scene';
    optics.appendChild(scene);
    host.prepend(optics);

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
        /** Where the glass's top-left corner is in the viewport, so the wallpaper copy lines up. */
        setViewportOrigin(x, y) {
            scene.style.transform = `translate3d(${(-x).toFixed(2)}px, ${(-y).toFixed(2)}px, 0)`;
        },
        destroy() {
            optics.remove();
            svg.remove();
        }
    };
}
