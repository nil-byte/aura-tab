/**
 * Direct-manipulation paging for Launchpad.
 *
 * Trackpad swipes and mouse drags move the pages 1:1, rubber-band past the first/last page,
 * and on release a velocity-projected target is chosen and reached with a spring that inherits
 * the gesture's speed. Discrete paging (mouse wheel, keys, dots) keeps using _goToPage.
 */
import { store } from './store.js';
import {
    createSpring,
    createWheelGesture,
    isHorizontalTrackpadWheel,
    projectDistance,
    prefersReducedMotion,
    rubberband
} from '../../shared/motion.js';

const PAGER = Object.freeze({
    dragThresholdPx: 6,
    settleSpring: { response: 0.42, dampingRatio: 0.9, precision: 0.5 },
    wheelQuietMs: 90
});

/**
 * Chooses the page a gesture should land on. A flick moves at most one page from where it began.
 * @param {{ startPage: number, offset: number, velocity: number, width: number, pageCount: number }} gesture
 *   offset/velocity are the pages' translateX in px and px/s.
 */
export function resolvePagerTarget({ startPage, offset, velocity, width, pageCount }) {
    if (!(width > 0) || pageCount <= 0) return Math.max(0, startPage);
    const projected = offset + projectDistance(velocity);
    const nearest = Math.round(-projected / width);
    const oneStep = Math.min(startPage + 1, Math.max(startPage - 1, nearest));
    return Math.min(pageCount - 1, Math.max(0, oneStep));
}

function readTranslateX(el, fallback) {
    try {
        const transform = getComputedStyle(el).transform;
        if (!transform || transform === 'none' || typeof DOMMatrixReadOnly !== 'function') return fallback;
        const x = new DOMMatrixReadOnly(transform).m41;
        return Number.isFinite(x) ? x : fallback;
    } catch {
        return fallback;
    }
}

const pagerMethods = {
    _pager() {
        if (!this._pagerState) {
            this._pagerState = {
                tracking: false,
                startPage: 0,
                startOffset: 0,
                offset: 0,
                width: 0,
                pageCount: 0,
                spring: createSpring(0, PAGER.settleSpring),
                wheel: null
            };
            this._pagerState.wheel = createWheelGesture({
                quietMs: PAGER.wheelQuietMs,
                onStart: () => this._pagerBegin(),
                onMove: (total) => this._pagerMove(total),
                onEnd: (total, velocity) => this._pagerEnd(velocity)
            });
        }
        return this._pagerState;
    },

    _pagerCanTrack() {
        return (
            !this._state.isDestroyed &&
            this._state.isOpen &&
            !this._state.isSearching &&
            !this._dragState?.isDragging &&
            Boolean(this._dom.pagesContainer) &&
            store.getPageCount() > 1
        );
    },

    /** @returns {boolean} true when the wheel event was consumed as a tracking gesture */
    _pagerHandleWheel(e) {
        const pager = this._pager();
        if (!pager.wheel.active && !isHorizontalTrackpadWheel(e)) return false;
        if (!pager.wheel.active && !this._pagerCanTrack()) return false;
        e.preventDefault();
        pager.wheel.push(-e.deltaX);
        return true;
    },

    _pagerBegin() {
        const pager = this._pager();
        const pagesContainer = this._dom.pagesContainer;
        if (!pagesContainer) return;
        this._timers.cancelAnimationFrame('pagerSettle');
        this._timers.clearTimeout('pageAnimation');
        this._timers.cancelAnimationFrame('pageWrapStart');
        this._removePageWrapClone?.();
        pager.width = pagesContainer.clientWidth || this._dom.pagesWrapper?.clientWidth || 0;
        pager.pageCount = store.getPageCount();
        pager.startPage = this._state.currentPage;
        const restOffset = -pager.startPage * pager.width;
        // Pick up mid-transition so a new swipe interrupts the previous one seamlessly.
        pager.startOffset = readTranslateX(pagesContainer, restOffset);
        pager.offset = pager.startOffset;
        pager.tracking = true;
        pagesContainer.classList.remove('animating', 'jumping', 'looping');
        pagesContainer.classList.add('tracking');
        this._pagerApply(pager.offset);
    },

    _pagerMove(total) {
        const pager = this._pager();
        if (!pager.tracking) return;
        const minOffset = -(pager.pageCount - 1) * pager.width;
        let offset = pager.startOffset + total;
        if (offset > 0) offset = rubberband(offset, pager.width);
        else if (offset < minOffset) offset = minOffset + rubberband(offset - minOffset, pager.width);
        pager.offset = offset;
        this._pagerApply(offset);
    },

    _pagerEnd(velocity) {
        const pager = this._pager();
        if (!pager.tracking) return;
        pager.tracking = false;
        const target = resolvePagerTarget({
            startPage: pager.startPage,
            offset: pager.offset,
            velocity,
            width: pager.width,
            pageCount: pager.pageCount
        });
        this._pagerSettle(target, velocity);
    },

    _pagerSettle(targetPage, velocity = 0) {
        const pager = this._pager();
        const pagesContainer = this._dom.pagesContainer;
        if (!pagesContainer) return;
        if (targetPage !== this._state.currentPage) {
            this._state.currentPage = targetPage;
            this._updatePageActiveState();
            this._updateIndicator();
        }
        const targetOffset = -targetPage * pager.width;
        const spring = pager.spring;
        spring.snap(pager.offset);
        spring.setTarget(targetOffset, { velocity });
        if (prefersReducedMotion()) {
            this._pagerFinish(targetPage);
            return;
        }
        const step = (now) => {
            if (this._state.isDestroyed || this._dom.pagesContainer !== pagesContainer) return;
            const { value, settled } = spring.tick(now);
            pager.offset = value;
            this._pagerApply(value);
            if (settled) {
                this._pagerFinish(targetPage);
                return;
            }
            this._timers.requestAnimationFrame('pagerSettle', step);
        };
        this._timers.requestAnimationFrame('pagerSettle', step);
    },

    _pagerFinish(targetPage) {
        const pagesContainer = this._dom.pagesContainer;
        if (!pagesContainer) return;
        this._timers.cancelAnimationFrame('pagerSettle');
        pagesContainer.classList.remove('tracking');
        this._pagerClearPageStyles();
        // Back to percentage offsets so the layout stays correct on resize.
        this._setPageTransform(-targetPage * 100, { animate: false });
    },

    /** Stop any in-flight tracking or settle (used before discrete navigation). */
    _pagerCancel() {
        const pager = this._pagerState;
        if (!pager) return;
        const wasActive = pager.tracking || this._dom.pagesContainer?.classList.contains('tracking');
        pager.tracking = false;
        pager.wheel.cancel();
        this._timers.cancelAnimationFrame('pagerSettle');
        if (wasActive && this._dom.pagesContainer) {
            this._dom.pagesContainer.classList.remove('tracking');
            this._pagerClearPageStyles();
        }
    },

    _pagerApply(offset) {
        const pagesContainer = this._dom.pagesContainer;
        if (!pagesContainer) return;
        pagesContainer.style.transform = `translate3d(${offset.toFixed(2)}px, 0, 0)`;
        if (!pagesContainer.classList.contains('paginated')) return;
        const pager = this._pager();
        if (!(pager.width > 0)) return;
        // Neighbouring pages fade and shrink with their distance from the centre, as on macOS.
        const style = getComputedStyle(pagesContainer);
        const inactiveOpacity = Number.parseFloat(style.getPropertyValue('--launchpad-page-inactive-opacity')) || 0;
        const inactiveScale = Number.parseFloat(style.getPropertyValue('--launchpad-page-inactive-scale')) || 1;
        const position = -offset / pager.width;
        for (const page of pagesContainer.querySelectorAll('.launchpad-page:not(.wrap-clone)')) {
            const index = Number.parseInt(page.dataset.page, 10);
            if (!Number.isFinite(index)) continue;
            const distance = Math.min(1, Math.abs(index - position));
            page.style.opacity = (1 - (1 - inactiveOpacity) * distance).toFixed(3);
            page.style.transform = `scale(${(1 - (1 - inactiveScale) * distance).toFixed(4)})`;
        }
    },

    _pagerClearPageStyles() {
        for (const page of this._dom.pagesContainer?.querySelectorAll('.launchpad-page') || []) {
            page.style.removeProperty('opacity');
            page.style.removeProperty('transform');
        }
    },

    /** Mouse drag on empty space pages like a trackpad swipe. */
    _pagerPointerDown(e) {
        if (e.pointerType !== 'mouse' || e.button !== 0) return;
        if (e.target.closest?.('.launchpad-item, .launchpad-indicator, .launchpad-search-bar, .launchpad-folder')) return;
        if (!this._pagerCanTrack()) return;
        const startX = e.clientX;
        const startY = e.clientY;
        const pointerId = e.pointerId;
        let dragging = false;
        let lastMoveAt = e.timeStamp;
        const tracker = createSpring(0);
        tracker.track(0, e.timeStamp);

        const move = (ev) => {
            if (ev.pointerId !== pointerId) return;
            const dx = ev.clientX - startX;
            const dy = ev.clientY - startY;
            if (!dragging) {
                if (Math.abs(dx) < PAGER.dragThresholdPx || Math.abs(dx) < Math.abs(dy)) return;
                dragging = true;
                try { this._dom.pagesWrapper?.setPointerCapture?.(pointerId); } catch { /* not capturable */ }
                this._pagerBegin();
            }
            tracker.track(dx, ev.timeStamp);
            lastMoveAt = ev.timeStamp;
            this._pagerMove(dx);
        };
        const finish = (ev) => {
            if (ev.pointerId !== pointerId) return;
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            if (!dragging) return;
            // A drag is not a background click (which would close Launchpad).
            window.addEventListener('click', (click) => {
                click.stopPropagation();
                click.preventDefault();
            }, { capture: true, once: true });
            // Holding still before letting go means "place", not "flick".
            const releasedRecently = ev.timeStamp - lastMoveAt < 80;
            this._pagerEnd(releasedRecently ? tracker.velocity : 0);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
    }
};

export function installLaunchpadPagerMethods(Launchpad) {
    Object.assign(Launchpad.prototype, pagerMethods);
}
