const SVG_NS = 'http://www.w3.org/2000/svg';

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

/**
 * Builds a closed SVG path for a full-pill tooltip seamlessly joined to a smooth macOS Tahoe beak.
 * @param {object} params
 * @param {number} params.width
 * @param {number} params.height
 * @param {number} [params.tailWidth=20]
 * @param {number} [params.tailHeight=6]
 * @param {'down' | 'up'} [params.direction='down']
 * @param {number} [params.inset=0]
 * @returns {string}
 */
export function buildTooltipBubblePath({
    width,
    height,
    tailWidth = 20,
    tailHeight = 6,
    direction = 'down',
    inset = 0
}) {
    const w = Math.max(24, Number(width) || 0);
    const h = Math.max(16, Number(height) || 0);
    const tw = Math.max(12, Number(tailWidth) || 20);
    const th = Math.max(4, Number(tailHeight) || 6);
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
    const c1 = halfTail * 0.54;
    const c2 = halfTail * 0.24;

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
    tailWidth = 20,
    tailHeight = 6,
    direction = 'down'
}) {
    const w = Math.max(24, Number(width) || 0);
    const h = Math.max(16, Number(height) || 0);
    const th = Math.max(4, Number(tailHeight) || 6);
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
        const sheenId = `dock-tip-sheen-${nextShapeId}`;
        const rimId = `dock-tip-rim-${nextShapeId}`;

        rimSvg = createSvgElement('svg', {
            class: 'quicklink-title-rim',
            'aria-hidden': 'true',
            'data-sheen-id': sheenId,
            'data-rim-id': rimId
        });

        const defs = createSvgElement('defs');
        const sheenGrad = createSvgElement('linearGradient', {
            id: sheenId,
            x1: '0',
            y1: '0',
            x2: '0',
            y2: '1'
        });
        sheenGrad.append(
            createSvgElement('stop', {
                offset: '0%',
                'stop-color': 'rgba(255, 255, 255, 0.16)'
            }),
            createSvgElement('stop', {
                offset: '52%',
                'stop-color': 'rgba(255, 255, 255, 0.03)'
            }),
            createSvgElement('stop', {
                offset: '100%',
                'stop-color': 'rgba(255, 255, 255, 0)'
            })
        );

        const rimGrad = createSvgElement('linearGradient', {
            id: rimId,
            x1: '0',
            y1: '0',
            x2: '0',
            y2: '1'
        });
        rimGrad.append(
            createSvgElement('stop', {
                offset: '0%',
                'stop-color': 'rgba(255, 255, 255, 0.56)'
            }),
            createSvgElement('stop', {
                offset: '48%',
                'stop-color': 'rgba(255, 255, 255, 0.22)'
            }),
            createSvgElement('stop', {
                offset: '100%',
                'stop-color': 'rgba(255, 255, 255, 0.36)'
            })
        );

        defs.append(sheenGrad, rimGrad);

        const outerHairline = createSvgElement('path', {
            class: 'quicklink-title-rim-outer',
            fill: 'none',
            stroke: 'rgba(0, 0, 0, 0.12)',
            'stroke-width': '1'
        });
        const innerSheen = createSvgElement('path', {
            class: 'quicklink-title-rim-sheen',
            fill: `url(#${sheenId})`,
            stroke: 'none'
        });
        const specularStroke = createSvgElement('path', {
            class: 'quicklink-title-rim-stroke',
            fill: 'none',
            stroke: `url(#${rimId})`,
            'stroke-width': '1.15'
        });

        rimSvg.append(defs, outerHairline, innerSheen, specularStroke);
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
        outerHairline: rimSvg.querySelector('.quicklink-title-rim-outer'),
        innerSheen: rimSvg.querySelector('.quicklink-title-rim-sheen'),
        specularStroke: rimSvg.querySelector('.quicklink-title-rim-stroke')
    };
}

/**
 * Measures a Dock tooltip element and updates its seamless Liquid Glass SVG backdrop & rim layers.
 * @returns {boolean} True when geometry was measured and applied; false if layout box is not ready.
 */
export function syncDockTooltipBubble(titleEl, { direction = 'down', tailWidth, tailHeight } = {}) {
    if (!(titleEl instanceof HTMLElement)) return false;

    if (Math.round(titleEl.offsetWidth) <= 0 || Math.round(titleEl.offsetHeight) <= 0) {
        return false;
    }

    const layers = ensureBubbleLayers(titleEl);
    const width = Math.round(titleEl.offsetWidth);
    const height = Math.round(titleEl.offsetHeight);
    if (width <= 0 || height <= 0) return false;

    const style = typeof getComputedStyle === 'function' ? getComputedStyle(titleEl) : null;
    const tw = Number.isFinite(tailWidth)
        ? tailWidth
        : readCssPx(style, '--ql-tooltip-caret-w', 20);
    const th = Number.isFinite(tailHeight)
        ? tailHeight
        : readCssPx(style, '--ql-tooltip-caret-h', 6);
    const dir = direction === 'up' ? 'up' : 'down';
    const key = `${width}x${height}|${tw}x${th}|${dir}`;

    if (titleEl.dataset.bubbleKey === key && titleEl.dataset.bubbleReady === 'true') {
        return true;
    }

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
    const outerPath = buildTooltipBubblePath({
        width,
        height,
        tailWidth: tw,
        tailHeight: th,
        direction: dir,
        inset: 0.4
    });
    const innerPath = buildTooltipBubblePath({
        width,
        height,
        tailWidth: tw,
        tailHeight: th,
        direction: dir,
        inset: 0.75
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
        outerHairline,
        innerSheen,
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
    shadowCaster?.setAttribute('d', outerPath);

    backdropEl.style.setProperty('--ql-tooltip-mask', maskUrl);

    rimSvg.setAttribute('viewBox', viewBox);
    outerHairline?.setAttribute('d', outerPath);
    innerSheen?.setAttribute('d', innerPath);
    specularStroke?.setAttribute('d', innerPath);

    titleEl.dataset.bubbleReady = 'true';
    titleEl.dataset.bubbleKey = key;
    return true;
}
