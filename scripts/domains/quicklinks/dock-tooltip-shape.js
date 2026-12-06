const SVG_NS = 'http://www.w3.org/2000/svg';

const DEFAULT_TAIL_WIDTH = 22;
const DEFAULT_TAIL_HEIGHT = 7.5;

let nextShapeId = 0;

function fmt(n) {
    return Number(n.toFixed(2));
}

function createSvgElement(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
        el.setAttribute(key, String(value));
    }
    return el;
}

function createGradient(id, className, stopCount) {
    const grad = createSvgElement('linearGradient', {
        id,
        class: className,
        x1: '0',
        y1: '0',
        x2: '0',
        y2: '1'
    });
    for (let i = 0; i < stopCount; i += 1) {
        grad.appendChild(createSvgElement('stop', { offset: '0%', 'stop-color': 'transparent' }));
    }
    return grad;
}

function applyGradientStops(gradEl, stops) {
    if (!gradEl) return;
    const stopEls = gradEl.querySelectorAll('stop');
    for (let i = 0; i < stops.length; i += 1) {
        const stopEl = stopEls[i];
        const [offset, color] = stops[i];
        if (!stopEl) continue;
        stopEl.setAttribute('offset', offset);
        stopEl.setAttribute('stop-color', color);
    }
}

function pct(px, totalH) {
    const ratio = totalH > 0 ? Math.max(0, Math.min(1, px / totalH)) : 0;
    return `${(ratio * 100).toFixed(2)}%`;
}

function computeRimStopSets(height, tailHeight, direction) {
    const totalH = height + tailHeight;
    if (direction === 'up') {
        const yPillTop = tailHeight;
        const yUpper = tailHeight + height * 0.24;
        const yGlowUpper = tailHeight + height * 0.22;
        const yMid = tailHeight + height * 0.5;
        const yLower = tailHeight + height * 0.76;
        const yGlowLower = tailHeight + height * 0.78;

        return {
            rimStops: [
                ['0%', 'rgba(255, 255, 255, 0.25)'],
                [pct(yPillTop, totalH), 'rgba(255, 255, 255, 0.21)'],
                [pct(yUpper, totalH), 'rgba(255, 255, 255, 0.10)'],
                [pct(yMid, totalH), 'rgba(255, 255, 255, 0.055)'],
                [pct(yLower, totalH), 'rgba(255, 255, 255, 0.11)'],
                ['100%', 'rgba(255, 255, 255, 0.23)']
            ],
            glowStops: [
                ['0%', 'rgba(255, 255, 255, 0.22)'],
                [pct(yPillTop, totalH), 'rgba(255, 255, 255, 0.18)'],
                [pct(yGlowUpper, totalH), 'rgba(255, 255, 255, 0.06)'],
                [pct(yMid, totalH), 'rgba(255, 255, 255, 0.015)'],
                [pct(yGlowLower, totalH), 'rgba(255, 255, 255, 0.05)'],
                ['100%', 'rgba(255, 255, 255, 0.19)']
            ]
        };
    }

    const yUpper = height * 0.24;
    const yGlowUpper = height * 0.22;
    const yMid = height * 0.5;
    const yGlowLower = height * 0.78;
    const yLower = height * 0.76;
    const yPillBottom = height;

    return {
        rimStops: [
            ['0%', 'rgba(255, 255, 255, 0.23)'],
            [pct(yUpper, totalH), 'rgba(255, 255, 255, 0.11)'],
            [pct(yMid, totalH), 'rgba(255, 255, 255, 0.055)'],
            [pct(yLower, totalH), 'rgba(255, 255, 255, 0.10)'],
            [pct(yPillBottom, totalH), 'rgba(255, 255, 255, 0.21)'],
            ['100%', 'rgba(255, 255, 255, 0.25)']
        ],
        glowStops: [
            ['0%', 'rgba(255, 255, 255, 0.19)'],
            [pct(yGlowUpper, totalH), 'rgba(255, 255, 255, 0.05)'],
            [pct(yMid, totalH), 'rgba(255, 255, 255, 0.015)'],
            [pct(yGlowLower, totalH), 'rgba(255, 255, 255, 0.06)'],
            [pct(yPillBottom, totalH), 'rgba(255, 255, 255, 0.18)'],
            ['100%', 'rgba(255, 255, 255, 0.22)']
        ]
    };
}

/**
 * Builds a closed SVG path for a full-pill tooltip seamlessly joined to a smooth macOS Tahoe beak.
 * @param {object} params
 * @param {number} params.width
 * @param {number} params.height
 * @param {number} [params.tailWidth=22]
 * @param {number} [params.tailHeight=7.5]
 * @param {'down' | 'up'} [params.direction='down']
 * @param {number} [params.inset=0]
 * @returns {string}
 */
export function buildTooltipBubblePath({
    width,
    height,
    tailWidth = DEFAULT_TAIL_WIDTH,
    tailHeight = DEFAULT_TAIL_HEIGHT,
    direction = 'down',
    inset = 0
}) {
    const w = Math.max(24, Number(width) || 0);
    const h = Math.max(16, Number(height) || 0);
    const tw = Math.max(12, Number(tailWidth) || DEFAULT_TAIL_WIDTH);
    const th = Math.max(4, Number(tailHeight) || DEFAULT_TAIL_HEIGHT);
    const totalH = h + th;
    const isUp = direction === 'up';
    const y = (rawY) => (isUp ? fmt(totalH - rawY) : fmt(rawY));
    const sweep = isUp ? 0 : 1;

    const x0 = inset;
    const x1 = w - inset;
    const py0 = inset;
    const py1 = h - inset;
    const innerW = Math.max(4, x1 - x0);
    const innerH = Math.max(4, py1 - py0);
    const r = Math.min(innerH / 2, innerW / 2);
    const cx = w / 2;
    const flatHalf = Math.max(0, innerW / 2 - r);
    const halfTail = Math.min(tw / 2, Math.max(Math.min(6, flatHalf), flatHalf));
    const tipY = totalH - inset;
    const c1 = halfTail * 0.52;
    const c2 = halfTail * 0.28;

    return [
        `M ${fmt(x0 + r)} ${y(py0)}`,
        `H ${fmt(x1 - r)}`,
        `A ${fmt(r)} ${fmt(r)} 0 0 ${sweep} ${fmt(x1 - r)} ${y(py1)}`,
        `H ${fmt(cx + halfTail)}`,
        `C ${fmt(cx + c1)} ${y(py1)} ${fmt(cx + c2)} ${y(tipY)} ${fmt(cx)} ${y(tipY)}`,
        `C ${fmt(cx - c2)} ${y(tipY)} ${fmt(cx - c1)} ${y(py1)} ${fmt(cx - halfTail)} ${y(py1)}`,
        `H ${fmt(x0 + r)}`,
        `A ${fmt(r)} ${fmt(r)} 0 0 ${sweep} ${fmt(x0 + r)} ${y(py0)}`,
        'Z'
    ].join(' ');
}

/**
 * Encodes the tooltip silhouette path as a CSS `url("data:image/svg+xml,...")` mask value.
 */
export function buildTooltipMaskDataUrl({
    width,
    height,
    tailWidth = DEFAULT_TAIL_WIDTH,
    tailHeight = DEFAULT_TAIL_HEIGHT,
    direction = 'down'
}) {
    const w = Math.max(24, Number(width) || 0);
    const h = Math.max(16, Number(height) || 0);
    const th = Math.max(4, Number(tailHeight) || DEFAULT_TAIL_HEIGHT);
    const totalH = h + th;
    const d = buildTooltipBubblePath({
        width: w,
        height: h,
        tailWidth,
        tailHeight: th,
        direction,
        inset: 0
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${totalH}"><path d="${d}" fill="black"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

function readCssPx(style, prop, fallback) {
    const raw = style?.getPropertyValue?.(prop)?.trim();
    if (!raw) return fallback;
    const val = Number.parseFloat(raw);
    return Number.isFinite(val) && val > 0 ? val : fallback;
}

function ensureBubbleLayers(titleEl) {
    let textEl = titleEl.querySelector(':scope > .quicklink-title-text');
    if (!textEl) {
        const label = titleEl.textContent || '';
        textEl = document.createElement('span');
        textEl.className = 'quicklink-title-text';
        textEl.textContent = label;
        titleEl.replaceChildren(textEl);
    }

    let shadowSvg = titleEl.querySelector(':scope > .quicklink-title-shadow');
    let shadowMask = shadowSvg?.querySelector('.quicklink-title-shadow-mask') || null;
    let shadowMaskBg = shadowSvg?.querySelector('.quicklink-title-shadow-mask-bg') || null;
    let shadowHole = shadowSvg?.querySelector('.quicklink-title-shadow-hole') || null;
    let shadowCaster = shadowSvg?.querySelector('.quicklink-title-shadow-caster') || null;
    if (!shadowSvg) {
        nextShapeId += 1;
        const cutoutId = `dock-tip-cutout-${nextShapeId}`;

        shadowSvg = createSvgElement('svg', {
            class: 'quicklink-title-shadow',
            'aria-hidden': 'true'
        });

        const defs = createSvgElement('defs');
        shadowMask = createSvgElement('mask', {
            id: cutoutId,
            class: 'quicklink-title-shadow-mask',
            maskUnits: 'userSpaceOnUse',
            maskContentUnits: 'userSpaceOnUse'
        });
        shadowMaskBg = createSvgElement('rect', {
            class: 'quicklink-title-shadow-mask-bg',
            fill: 'white'
        });
        shadowHole = createSvgElement('path', {
            class: 'quicklink-title-shadow-hole',
            fill: 'black'
        });
        shadowMask.append(shadowMaskBg, shadowHole);
        defs.appendChild(shadowMask);

        const shadowMaskedGroup = createSvgElement('g', {
            class: 'quicklink-title-shadow-masked',
            mask: `url(#${cutoutId})`
        });
        shadowCaster = createSvgElement('path', {
            class: 'quicklink-title-shadow-caster',
            fill: '#000'
        });
        shadowMaskedGroup.appendChild(shadowCaster);

        shadowSvg.append(defs, shadowMaskedGroup);
        titleEl.prepend(shadowSvg);
    }

    let backdropEl = titleEl.querySelector(':scope > .quicklink-title-backdrop');
    if (!backdropEl) {
        backdropEl = document.createElement('span');
        backdropEl.className = 'quicklink-title-backdrop';
        backdropEl.setAttribute('aria-hidden', 'true');
        shadowSvg.after(backdropEl);
    }

    let rimSvg = titleEl.querySelector(':scope > .quicklink-title-rim');
    if (!rimSvg) {
        nextShapeId += 1;
        const clipId = `dock-tip-clip-${nextShapeId}`;
        const glowFilterId = `dock-tip-glow-filter-${nextShapeId}`;
        const glowGradId = `dock-tip-glow-${nextShapeId}`;
        const rimGradId = `dock-tip-rim-${nextShapeId}`;

        rimSvg = createSvgElement('svg', {
            class: 'quicklink-title-rim',
            'aria-hidden': 'true',
            'data-clip-id': clipId,
            'data-glow-id': glowGradId,
            'data-rim-id': rimGradId
        });

        const defs = createSvgElement('defs');

        const rimClip = createSvgElement('clipPath', {
            id: clipId,
            class: 'quicklink-title-rim-clip'
        });
        const rimClipPath = createSvgElement('path', {
            class: 'quicklink-title-rim-clip-path'
        });
        rimClip.appendChild(rimClipPath);

        const glowFilter = createSvgElement('filter', {
            id: glowFilterId,
            filterUnits: 'objectBoundingBox',
            x: '-15%',
            y: '-15%',
            width: '130%',
            height: '130%'
        });
        glowFilter.appendChild(
            createSvgElement('feGaussianBlur', {
                stdDeviation: '0.75'
            })
        );

        const glowGrad = createGradient(glowGradId, 'quicklink-title-glow-grad', 6);
        const rimGrad = createGradient(rimGradId, 'quicklink-title-rim-grad', 6);

        defs.append(rimClip, glowFilter, glowGrad, rimGrad);

        // Apply clip-path on the group so the inner Gaussian blur is trimmed flush to the silhouette.
        const innerGroup = createSvgElement('g', {
            class: 'quicklink-title-rim-inner',
            'clip-path': `url(#${clipId})`
        });
        const innerGlow = createSvgElement('path', {
            class: 'quicklink-title-rim-glow',
            fill: 'none',
            stroke: `url(#${glowGradId})`,
            'stroke-width': '1.6',
            filter: `url(#${glowFilterId})`
        });
        const specularStroke = createSvgElement('path', {
            class: 'quicklink-title-rim-stroke',
            fill: 'none',
            stroke: `url(#${rimGradId})`,
            'stroke-width': '1.0'
        });
        innerGroup.append(innerGlow, specularStroke);

        rimSvg.append(defs, innerGroup);
        backdropEl.after(rimSvg);
    }

    return {
        shadowSvg,
        shadowMask,
        shadowMaskBg,
        shadowHole,
        shadowCaster,
        backdropEl,
        rimSvg,
        rimClipPath: rimSvg.querySelector('.quicklink-title-rim-clip-path'),
        glowGrad: rimSvg.querySelector('.quicklink-title-glow-grad'),
        rimGrad: rimSvg.querySelector('.quicklink-title-rim-grad'),
        innerGlow: rimSvg.querySelector('.quicklink-title-rim-glow'),
        specularStroke: rimSvg.querySelector('.quicklink-title-rim-stroke')
    };
}

/**
 * Measures a Dock tooltip element and updates its seamless Liquid Glass SVG backdrop & rim layers.
 * @param {HTMLElement} titleEl
 * @param {{ direction?: 'up' | 'down', tailWidth?: number, tailHeight?: number, width?: number, height?: number }} [options]
 * @returns {boolean} True when geometry was measured and applied; false if layout box is not ready.
 */
export function syncDockTooltipBubble(
    titleEl,
    { direction = 'down', tailWidth, tailHeight, width: preWidth, height: preHeight } = {}
) {
    if (!(titleEl instanceof HTMLElement)) return false;

    const width = Number.isFinite(preWidth)
        ? Math.round(preWidth)
        : Math.round(titleEl.offsetWidth);
    const height = Number.isFinite(preHeight)
        ? Math.round(preHeight)
        : Math.round(titleEl.offsetHeight);
    if (width <= 0 || height <= 0) {
        return false;
    }

    const needsStyleLookup = !Number.isFinite(tailWidth) || !Number.isFinite(tailHeight);
    const style =
        needsStyleLookup && typeof getComputedStyle === 'function'
            ? getComputedStyle(titleEl)
            : null;
    const tw = Number.isFinite(tailWidth)
        ? tailWidth
        : readCssPx(style, '--ql-tooltip-caret-w', DEFAULT_TAIL_WIDTH);
    const th = Number.isFinite(tailHeight)
        ? tailHeight
        : readCssPx(style, '--ql-tooltip-caret-h', DEFAULT_TAIL_HEIGHT);
    const dir = direction === 'up' ? 'up' : 'down';
    const key = `${width}x${height}|${tw}x${th}|${dir}`;

    if (titleEl.dataset.bubbleKey === key && titleEl.dataset.bubbleReady === 'true') {
        return true;
    }

    const layers = ensureBubbleLayers(titleEl);

    const totalH = height + th;
    const viewBox = `0 0 ${width} ${totalH}`;
    const fullPath = buildTooltipBubblePath({
        width,
        height,
        tailWidth: tw,
        tailHeight: th,
        direction: dir,
        inset: 0
    });
    const shadowPath = buildTooltipBubblePath({
        width,
        height,
        tailWidth: tw,
        tailHeight: th,
        direction: dir,
        inset: 0.5
    });
    const innerPath = buildTooltipBubblePath({
        width,
        height,
        tailWidth: tw,
        tailHeight: th,
        direction: dir,
        inset: 0.5
    });
    const glowPath = buildTooltipBubblePath({
        width,
        height,
        tailWidth: tw,
        tailHeight: th,
        direction: dir,
        inset: 1.0
    });
    const maskUrl = buildTooltipMaskDataUrl({
        width,
        height,
        tailWidth: tw,
        tailHeight: th,
        direction: dir
    });

    const {
        shadowSvg,
        shadowMask,
        shadowMaskBg,
        shadowHole,
        shadowCaster,
        backdropEl,
        rimSvg,
        rimClipPath,
        glowGrad,
        rimGrad,
        innerGlow,
        specularStroke
    } = layers;

    const shadowPad = 64;
    const maskX = String(-shadowPad);
    const maskY = String(-shadowPad);
    const maskWidth = String(width + shadowPad * 2);
    const maskHeight = String(totalH + shadowPad * 2);

    shadowSvg.setAttribute('viewBox', viewBox);
    if (shadowMask) {
        shadowMask.setAttribute('x', maskX);
        shadowMask.setAttribute('y', maskY);
        shadowMask.setAttribute('width', maskWidth);
        shadowMask.setAttribute('height', maskHeight);
    }
    if (shadowMaskBg) {
        shadowMaskBg.setAttribute('x', maskX);
        shadowMaskBg.setAttribute('y', maskY);
        shadowMaskBg.setAttribute('width', maskWidth);
        shadowMaskBg.setAttribute('height', maskHeight);
    }
    shadowHole?.setAttribute('d', fullPath);
    shadowCaster?.setAttribute('d', shadowPath);

    backdropEl.style.setProperty('--ql-tooltip-mask', maskUrl);

    const { rimStops, glowStops } = computeRimStopSets(height, th, dir);
    applyGradientStops(rimGrad, rimStops);
    applyGradientStops(glowGrad, glowStops);

    rimSvg.setAttribute('viewBox', viewBox);
    rimClipPath?.setAttribute('d', fullPath);
    innerGlow?.setAttribute('d', glowPath);
    specularStroke?.setAttribute('d', innerPath);

    titleEl.dataset.bubbleReady = 'true';
    titleEl.dataset.bubbleKey = key;
    return true;
}
