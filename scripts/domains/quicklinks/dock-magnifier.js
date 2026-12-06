import { createSvelteSpring } from '../../shared/animation.js';
import { resolveBackdropTone } from '../../shared/color.js';
import { syncDockTooltipBubble } from './dock-tooltip-shape.js';

const MAGNIFIER_DEFAULTS = {
    maxScale: 1.35,
    influenceRatioFallback: 6,
    curveGamma: 2.2,
    leaveDelayMs: 48,
    tooltipWarmupMs: 110,
    tooltipCooldownMs: 140,
    separatorWeight: 0.35,
    zIndexBase: 1000,
    zIndexScale: 100
};

function readPx(style, prop, fallback) {
    const raw = style.getPropertyValue(prop).trim();
    if (!raw) return fallback;
    const val = parseFloat(raw);
    if (!Number.isFinite(val)) return fallback;
    return val;
}

function readNumber(style, prop, fallback) {
    const raw = style.getPropertyValue(prop).trim();
    if (!raw) return fallback;
    const val = parseFloat(raw);
    return Number.isFinite(val) ? val : fallback;
}

/** Dock fisheye magnifier spring physics, backdrop tone, and liquid-glass sync methods. */
export const DOCK_MAGNIFIER_METHODS = {
    _prefersReducedMotion() {
        try {
            return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
        } catch {
            return false;
        }
    },

    _setupMagnifier() {
        if (!this.container || this._magnifierBound || this.isDestroyed) return;
        this._magnifierBound = true;
        const cancelPendingLeave = () => {
            this._timers.clearTimeout('magnifierLeaveDelay');
        };
        const cancelTooltipWarmup = () => {
            this._timers.clearTimeout('tooltipWarmup');
        };
        const cancelTooltipCooldown = () => {
            this._timers.clearTimeout('tooltipCooldown');
        };
        const scheduleTooltipWarmup = () => {
            if (this.isDestroyed || !this.container) return;
            if (this._dragState?.isDragging) return;
            cancelTooltipCooldown();
            if (this.container.dataset.tooltipInstant === 'true') return;
            if (this._timers.hasTimeout('tooltipWarmup')) return;
            this._timers.setTimeout(
                'tooltipWarmup',
                () => {
                    if (this.isDestroyed || !this.container || this._dragState?.isDragging) return;
                    this.container.dataset.tooltipInstant = 'true';
                },
                MAGNIFIER_DEFAULTS.tooltipWarmupMs
            );
        };
        const handlePointerMove = (e) => {
            if (this.isDestroyed) return;
            if (this._prefersReducedMotion()) return;
            if (this.container?.classList.contains('magnify-off')) return;
            if (this.container?.dataset.position === 'top') return;
            const clientX = e.clientX;
            if (!Number.isFinite(clientX)) return;
            cancelPendingLeave();
            this._magnifierCleanupAfterSettle = false;
            this._hoverX = clientX;
            if (this.container && !this.container.classList.contains('magnifying')) {
                this.container.classList.add('magnifying');
            }
            this._timers.requestAnimationFrame('magnifierMeasure', () => {
                this._updateMagnifierTargets();
            });
        };
        this._events.add(this.container, 'mouseenter', () => {
            if (this.isDestroyed) return;
            if (this.container?.classList.contains('magnify-off')) return;
            if (this.container?.dataset.position === 'top') return;
            cancelPendingLeave();
            this._magnifierCleanupAfterSettle = false;
            this._scheduleMagnifierAnchorRefresh();
        });
        this._events.add(this.container, 'mouseover', (e) => {
            if (this.isDestroyed || !this.container) return;
            const itemEl = e.target?.closest?.('.quicklink-item');
            if (itemEl) {
                this._syncTooltipBubbleForItem(itemEl);
                scheduleTooltipWarmup();
            }
        });
        this._events.add(this.container, 'focusin', (e) => {
            if (this.isDestroyed || !this.container) return;
            const itemEl = e.target?.closest?.('.quicklink-item');
            if (itemEl) {
                this._syncTooltipBubbleForItem(itemEl);
            }
        });
        this._events.add(this.container, 'mousemove', handlePointerMove);
        const handlePointerLeave = () => {
            cancelTooltipWarmup();
            cancelTooltipCooldown();
            if (!this.isDestroyed && this.container) {
                this._timers.setTimeout(
                    'tooltipCooldown',
                    () => {
                        if (this.isDestroyed || !this.container) return;
                        delete this.container.dataset.tooltipInstant;
                    },
                    MAGNIFIER_DEFAULTS.tooltipCooldownMs
                );
            }
            if (this.isDestroyed || this._magnifierLocked) return;
            if (this._dragState?.isDragging) return;
            cancelPendingLeave();
            this._timers.setTimeout(
                'magnifierLeaveDelay',
                () => {
                    if (this.isDestroyed || this._magnifierLocked) return;
                    if (this._dragState?.isDragging) return;
                    this._hoverX = null;
                    if (this.container?.dataset.position === 'top') {
                        this._clearTopMagnifier();
                        this.container.classList.remove('magnifying');
                    } else {
                        this._magnifierCleanupAfterSettle = true;
                        this._updateMagnifierTargets();
                    }
                },
                MAGNIFIER_DEFAULTS.leaveDelayMs
            );
        };
        this._events.add(this.container, 'mouseleave', handlePointerLeave);
        this._events.add(
            window,
            'resize',
            () => {
                this._magnifierParams = null;
                this._magnifierWidthInterpolator = null;
                this._cachedSurfaceRadius = null;
                this._scheduleMagnifierAnchorRefresh();
                this._timers.requestAnimationFrame('glassSync', () => this._syncGlass());
            },
            { passive: true }
        );
    },

    _clearTopMagnifier() {
        for (const el of this._collectMagnifierElements()) {
            el.style.removeProperty('--top-fisheye-scale');
            el.style.removeProperty('--top-fisheye-x');
            el.style.removeProperty('--top-fisheye-y');
        }
    },

    _updateMagnifierTargets() {
        if (this.container?.dataset.position === 'top') return;
        if (this.isDestroyed || !this.container) return;
        if (this._prefersReducedMotion()) return;
        if (this._magnifierLocked) {
            return;
        }
        const elements = this._collectMagnifierElements();
        if (elements.length === 0) return;
        if (!this._magnifierParams || !this._magnifierWidthInterpolator) {
            const style = getComputedStyle(this.container);
            const baseIconSize = readPx(style, '--ql-icon-size', 48);
            const baseRadius = readPx(style, '--ql-icon-radius', baseIconSize * 0.22);
            const baseWidth = baseIconSize * 1.2;
            const baseRadiusRatio = baseIconSize > 0 ? baseRadius / baseIconSize : 0.22;
            const influenceDistance = readPx(
                style,
                '--ql-magnify-influence',
                baseWidth * MAGNIFIER_DEFAULTS.influenceRatioFallback
            );
            const cssMaxScale = readNumber(
                style,
                '--ql-magnify-scale-max',
                MAGNIFIER_DEFAULTS.maxScale
            );
            const maxScale = Math.min(2.5, Math.max(1, cssMaxScale));
            this._magnifierParams = {
                baseIconSize,
                baseWidth,
                baseRadiusRatio,
                maxScale
            };
            this._magnifierWidthInterpolator = this._createMacOsWidthInterpolator(
                baseWidth,
                maxScale,
                influenceDistance
            );
        }
        const { baseWidth, maxScale } = this._magnifierParams;
        if (maxScale <= 1.001) {
            this._magnifierCleanupAfterSettle = true;
        } else if (this._hoverX !== null) {
            this._magnifierCleanupAfterSettle = false;
        }
        const hoverX = this._hoverX;
        for (const el of elements) {
            if (!el.isConnected) continue;
            const spring = this._getOrCreateMagnifierSpring(el, baseWidth);
            const anchorX = this._getMagnifierAnchorCenter(el);
            const rawTargetWidth =
                hoverX === null ? baseWidth : this._magnifierWidthInterpolator(hoverX - anchorX);
            const weight = this._getMagnifierWeight(el);
            const targetWidth = baseWidth + (rawTargetWidth - baseWidth) * weight;
            spring.setTarget(targetWidth);
        }
        const currentSet = new Set(elements);
        for (const [el] of this._magnifierSprings) {
            if (!currentSet.has(el)) {
                this._magnifierSprings.delete(el);
            }
        }
        for (const [el] of this._magnifierAnchorCenters) {
            if (!currentSet.has(el)) {
                this._magnifierAnchorCenters.delete(el);
            }
        }
        this._startMagnifierAnimationLoop();
    },

    _collectMagnifierElements() {
        const elements = [];
        if (this.launchpadBtn) {
            elements.push(this.launchpadBtn);
        }
        if (this.macSettingsDockBtn) {
            elements.push(this.macSettingsDockBtn);
        }
        if (this.list) {
            const items = this.list.querySelectorAll('.quicklink-item');
            for (const item of items) {
                if (item instanceof HTMLElement) elements.push(item);
            }
        }
        if (this.addBtn) {
            const addWrapper = this.addBtn.closest('.quicklinks-add-wrapper') || this.addBtn;
            if (addWrapper instanceof HTMLElement) elements.push(addWrapper);
        }
        if (this.container) {
            const separators = this.container.querySelectorAll('.dock-separator');
            for (const sep of separators) {
                if (sep instanceof HTMLElement) elements.push(sep);
            }
        }
        const fallback = document.querySelector('.quicklink-item.sortable-fallback');
        if (fallback instanceof HTMLElement) {
            elements.push(fallback);
        }
        return elements;
    },

    _centerX(el) {
        const rect = el.getBoundingClientRect();
        return rect.left + rect.width / 2;
    },

    _scheduleMagnifierAnchorRefresh() {
        if (this.isDestroyed || !this.container) return;
        this._timers.requestAnimationFrame('magnifierAnchorRefresh', () => {
            this._refreshMagnifierAnchorCenters();
        });
    },

    _refreshMagnifierAnchorCenters(elements = null) {
        if (this.isDestroyed) return;
        const targets = Array.isArray(elements) ? elements : this._collectMagnifierElements();
        const nextAnchors = new Map();
        for (const el of targets) {
            if (!(el instanceof HTMLElement) || !el.isConnected) continue;
            nextAnchors.set(el, this._centerX(el));
        }
        this._magnifierAnchorCenters = nextAnchors;
    },

    _getMagnifierAnchorCenter(el) {
        if (!(el instanceof HTMLElement)) return 0;
        if (this._isDynamicMagnifierAnchor(el)) {
            const measuredNow = this._centerX(el);
            this._magnifierAnchorCenters.set(el, measuredNow);
            return measuredNow;
        }
        const cached = this._magnifierAnchorCenters.get(el);
        if (typeof cached === 'number') {
            return cached;
        }
        const measured = this._centerX(el);
        this._magnifierAnchorCenters.set(el, measured);
        return measured;
    },

    _isDynamicMagnifierAnchor(el) {
        if (!(el instanceof HTMLElement)) return false;
        return el.classList.contains('sortable-fallback');
    },

    _getMagnifierWeight(el) {
        if (el?.classList?.contains('dock-separator')) {
            return MAGNIFIER_DEFAULTS.separatorWeight;
        }
        return 1;
    },

    _createMacOsWidthInterpolator(baseWidth, maxScale, influenceDistance) {
        const safeBaseWidth = Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : 1;
        const safeMaxScale = Math.min(2.5, Math.max(1, Number.isFinite(maxScale) ? maxScale : 1));
        const radius =
            Number.isFinite(influenceDistance) && influenceDistance > 0
                ? influenceDistance
                : safeBaseWidth * MAGNIFIER_DEFAULTS.influenceRatioFallback;
        const amplitude = Math.max(0, safeBaseWidth * (safeMaxScale - 1));
        const gamma = MAGNIFIER_DEFAULTS.curveGamma;
        return (distanceFromAnchor) => {
            if (amplitude <= 0) return safeBaseWidth;
            const distance = Math.abs(distanceFromAnchor);
            if (!Number.isFinite(distance) || distance >= radius) {
                return safeBaseWidth;
            }
            const normalized = distance / radius;
            const cosine = Math.cos((Math.PI / 2) * normalized);
            const gain = Math.pow(Math.max(0, cosine), gamma);
            return safeBaseWidth + amplitude * gain;
        };
    },

    _getOrCreateMagnifierSpring(el, baseWidth) {
        let spring = this._magnifierSprings.get(el);
        if (!spring) {
            spring = createSvelteSpring(baseWidth, {
                stiffness: 0.18,
                damping: 0.74,
                precision: 0.01
            });
            this._magnifierSprings.set(el, spring);
        }
        return spring;
    },

    _startMagnifierAnimationLoop() {
        if (this._magnifierAnimating) return;
        this._magnifierAnimating = true;
        this._timers.requestAnimationFrame('magnifierAnim', (now) => {
            this._tickMagnifier(now);
        });
    },

    _tickMagnifier(now) {
        if (this.isDestroyed || !this.container || !this._magnifierParams) {
            this._magnifierAnimating = false;
            return;
        }
        // Phase 1 (READ): Sample clean previous-frame container rect before any style mutations.
        const preRect = this.container.getBoundingClientRect();
        this._syncGlass(preRect);

        // Phase 2 (WRITE): Apply spring icon dimensions, skipping settled items below epsilon.
        const { baseIconSize, baseWidth, baseRadiusRatio } = this._magnifierParams;
        const lastWritten = (this._magnifierLastWritten ??= new WeakMap());
        let allSettled = true;
        for (const [el, spring] of this._magnifierSprings) {
            if (!el.isConnected) {
                this._magnifierSprings.delete(el);
                lastWritten.delete(el);
                continue;
            }
            const { value, settled } = spring.tick(now);
            if (!settled) allSettled = false;
            const scale = baseWidth > 0 ? value / baseWidth : 1;
            const iconSize = baseIconSize * scale;
            const radius = iconSize * baseRadiusRatio;
            const nextZIndex =
                scale > 1.001
                    ? `${MAGNIFIER_DEFAULTS.zIndexBase + Math.round(scale * MAGNIFIER_DEFAULTS.zIndexScale)}`
                    : '';

            const prev = lastWritten.get(el);
            if (prev && Math.abs(prev.iconSize - iconSize) < 0.015 && prev.zIndex === nextZIndex) {
                continue;
            }
            lastWritten.set(el, { iconSize, zIndex: nextZIndex });

            el.style.setProperty('--ql-icon-size', `${iconSize.toFixed(3)}px`);
            el.style.setProperty('--ql-icon-radius', `${radius.toFixed(3)}px`);
            if (el.style.zIndex !== nextZIndex) {
                el.style.zIndex = nextZIndex;
            }
        }
        if (!allSettled) {
            this._timers.requestAnimationFrame('magnifierAnim', (t) => this._tickMagnifier(t));
            return;
        }
        this._magnifierAnimating = false;
        if (this._magnifierCleanupAfterSettle) {
            this._magnifierCleanupAfterSettle = false;
            if (this.container?.classList.contains('magnifying')) {
                this.container.classList.remove('magnifying');
            }
            this._clearMagnifierInlineOverrides();
            this._magnifierParams = null;
            this._magnifierWidthInterpolator = null;
        }
        this._timers.requestAnimationFrame('glassSync', () => this._syncGlass());
    },

    _resolveDockBackdropColor() {
        const position = this.container?.dataset?.position === 'top' ? 'top' : 'bottom';
        if (this._backdropZones) {
            return (
                this._backdropZones[position] ||
                this._backdropZones.overall ||
                this._backdropColor ||
                ''
            );
        }
        try {
            const styles = getComputedStyle(document.documentElement);
            return (
                styles.getPropertyValue(`--ct-wallpaper-color-${position}`).trim() ||
                this._backdropColor ||
                styles.getPropertyValue('--ct-wallpaper-color').trim()
            );
        } catch {
            return this._backdropColor || '';
        }
    },

    _applyBackdropTone(color, overlayAlpha) {
        this._backdropColor = color || '';
        if (!this.container) return;
        if (!Number.isFinite(overlayAlpha)) {
            try {
                overlayAlpha =
                    parseFloat(
                        document.documentElement?.style?.getPropertyValue('--bg-overlay') ||
                            getComputedStyle(document.documentElement).getPropertyValue(
                                '--bg-overlay'
                            )
                    ) || 0;
            } catch {
                overlayAlpha = 0;
            }
        }
        const tone = resolveBackdropTone(color, { threshold: 0.45, overlayAlpha });
        if (tone) {
            this.container.dataset.backdropTone = tone;
        } else {
            delete this.container.dataset.backdropTone;
        }
    },

    /**
     * Keeps the liquid glass in step with the Dock's box: the specular rim follows the pointer,
     * and the lens map (dock-lens.js) is rebuilt at rest or stretched while the Dock magnifies.
     */
    _syncGlass(prefetchedRect = null) {
        if (!this.container || !this.surface) return;
        const rect = prefetchedRect || this.container.getBoundingClientRect();
        const width = rect.width || this.container.offsetWidth;
        const height = rect.height || this.container.offsetHeight;
        if (this._hoverX !== null && rect.width > 0) {
            const ratio = Math.min(1, Math.max(0, (this._hoverX - rect.left) / rect.width));
            this.surface.style.setProperty('--glass-light-x', `${(ratio * 100).toFixed(1)}%`);
        } else {
            this.surface.style.removeProperty('--glass-light-x');
        }
        if (!this._lens?.active || !(width > 0) || !(height > 0)) return;
        if (this.container.classList.contains('magnifying')) {
            this._lens.setLiveSize(width, height);
        } else {
            if (this._cachedSurfaceRadius == null) {
                this._cachedSurfaceRadius =
                    Number.parseFloat(getComputedStyle(this.surface).borderTopLeftRadius) || 0;
            }
            this._lens.setRestSize(width, height, this._cachedSurfaceRadius);
        }
        this._lens.setViewportOrigin(rect.left, rect.top);
    },

    _resetMagnifierImmediate() {
        if (!this.container) return;
        this._clearTopMagnifier();
        this._hoverX = null;
        this._magnifierAnimating = false;
        this._magnifierCleanupAfterSettle = false;
        if (this.container.classList.contains('magnifying')) {
            this.container.classList.remove('magnifying');
        }
        this._timers.cancelAnimationFrame('magnifierAnim');
        this._timers.cancelAnimationFrame('magnifierMeasure');
        this._timers.cancelAnimationFrame('magnifierAfterDrag');
        this._timers.cancelAnimationFrame('magnifierAnchorRefresh');
        this._timers.cancelAnimationFrame('tooltipBubbleWarm');
        this._timers.clearTimeout('magnifierLeaveDelay');
        this._timers.clearTimeout('tooltipWarmup');
        this._timers.clearTimeout('tooltipCooldown');
        delete this.container.dataset.tooltipInstant;
        const style = getComputedStyle(this.container);
        const baseIconSize = readPx(style, '--ql-icon-size', 48);
        const baseWidth = baseIconSize * 1.2;
        for (const [, spring] of this._magnifierSprings) {
            spring.snap(baseWidth);
        }
        this._clearMagnifierInlineOverrides();
        this._magnifierParams = null;
        this._magnifierWidthInterpolator = null;
        this._timers.requestAnimationFrame('glassSync', () => this._syncGlass());
    },

    _syncTooltipBubbleForItem(itemEl) {
        if (this.isDestroyed || !(itemEl instanceof HTMLElement)) return;
        const titleEl = itemEl.querySelector('.quicklink-title');
        if (!(titleEl instanceof HTMLElement)) return;
        const direction = this.container?.dataset.position === 'top' ? 'up' : 'down';
        syncDockTooltipBubble(titleEl, { direction });
    },

    _syncAllTooltipBubbles() {
        if (this.isDestroyed || !this.list) return;
        const direction = this.container?.dataset.position === 'top' ? 'up' : 'down';
        const titleEls = [];
        for (const itemEl of this.list.querySelectorAll('.quicklink-item')) {
            const titleEl = itemEl.querySelector('.quicklink-title');
            if (titleEl instanceof HTMLElement) {
                titleEls.push(titleEl);
            }
        }
        if (titleEls.length === 0) return;

        // Read pass: sample shared CSS variables once and measure all boxes before mutating DOM.
        const sharedStyle =
            typeof getComputedStyle === 'function' ? getComputedStyle(titleEls[0]) : null;
        const tailWidth = sharedStyle ? readPx(sharedStyle, '--ql-tooltip-caret-w', 22) : undefined;
        const tailHeight = sharedStyle
            ? readPx(sharedStyle, '--ql-tooltip-caret-h', 7.5)
            : undefined;
        const measurements = titleEls.map((titleEl) => ({
            titleEl,
            width: Math.round(titleEl.offsetWidth),
            height: Math.round(titleEl.offsetHeight)
        }));

        // Write pass
        for (const { titleEl, width, height } of measurements) {
            if (width <= 0 || height <= 0) continue;
            syncDockTooltipBubble(titleEl, { direction, width, height, tailWidth, tailHeight });
        }
    },

    _clearMagnifierInlineOverrides() {
        this._magnifierLastWritten = new WeakMap();
        for (const el of this._collectMagnifierElements()) {
            el.style.removeProperty('--ql-icon-size');
            el.style.removeProperty('--ql-icon-radius');
            el.style.removeProperty('--ql-font-size');
            el.style.removeProperty('width');
            el.style.removeProperty('height');
            el.style.zIndex = '';
        }
    }
};
