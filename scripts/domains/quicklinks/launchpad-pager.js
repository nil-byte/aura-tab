/**
 * Launchpad paging engine.
 *
 * Pages are moved with a transform driven by one spring, the way Embla Carousel does it, rather
 * than by native CSS scroll-snap: Chrome's snap animation cannot be tuned and feels sluggish on
 * Mac trackpads. Trackpad swipes (recognised by wheel-gestures.js), mouse and touch drags move the
 * pages 1:1, at most one page per gesture, with rubber banding at the first/last page. Release
 * hands the gesture's velocity to the spring, which settles on a velocity-projected page; the
 * trackpad's remaining momentum events are ignored. Discrete paging (wheel, keys, dots) animates
 * with the same spring, so every page change feels the same and any of them can be interrupted.
 */
import { store } from './store.js';
import { createSpring, prefersReducedMotion, projectDistance, rubberband } from '../../shared/motion.js';
import { createWheelGestures } from '../../shared/wheel-gestures.js';

const PAGER = Object.freeze({
    // Critically damped: lands quickly without bouncing past the page.
    spring: { response: 0.28, dampingRatio: 1, precision: 0.3 },
    dragThresholdPx: 6,
    releaseStillMs: 80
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

const pagerMethods = {
    _pager() {
        if (!this._pagerState) {
            this._pagerState = {
                offset: 0,
                spring: createSpring(0, PAGER.spring),
                drag: null,
                wheel: createWheelGestures((state) => this._pagerOnWheelGesture(state))
            };
        }
        return this._pagerState;
    },

    _pagerCanDrag() {
        return (
            !this._state.isDestroyed &&
            this._state.isOpen &&
            !this._state.isSearching &&
            !this._dragState?.isDragging &&
            Boolean(this._dom.pagesContainer) &&
            store.getPageCount() > 1
        );
    },

    /** Paint the pages at a translateX offset (px). */
    _pagerSetOffset(offset) {
        const pager = this._pager();
        pager.offset = offset;
        const pagesContainer = this._dom.pagesContainer;
        if (!pagesContainer) return;
        pagesContainer.style.transform = `translate3d(${offset.toFixed(2)}px, 0, 0)`;
        const width = this._pageWidth();
        if (width > 0) this._applyPageDepth(-offset / width);
    },

    _pagerStop() {
        this._timers.cancelAnimationFrame('pagerSettle');
        this._dom.pagesContainer?.classList.remove('moving');
    },

    /** Animate (or jump) to a page; keeps any velocity the pages already have. */
    _pagerAnimateTo(pageIndex, { animate = true, velocity } = {}) {
        const pager = this._pager();
        const target = -pageIndex * this._pageWidth();
        this._pagerStop();
        if (!animate || prefersReducedMotion() || !(this._pageWidth() > 0)) {
            pager.spring.snap(target);
            this._pagerSetOffset(target);
            return;
        }
        const spring = pager.spring;
        spring.snap(pager.offset);
        spring.setTarget(target, { velocity: Number.isFinite(velocity) ? velocity : 0 });
        this._dom.pagesContainer?.classList.add('moving');
        const step = (now) => {
            if (this._state.isDestroyed) return;
            const { value, settled } = spring.tick(now);
            this._pagerSetOffset(value);
            if (settled) {
                this._dom.pagesContainer?.classList.remove('moving');
                return;
            }
            this._timers.requestAnimationFrame('pagerSettle', step);
        };
        this._timers.requestAnimationFrame('pagerSettle', step);
    },

    _pagerBeginDrag() {
        const pager = this._pager();
        // Interrupt a settle in flight: the pages continue from where they are.
        this._pagerStop();
        pager.drag = {
            startOffset: pager.offset,
            startPage: this._state.currentPage,
            width: this._pageWidth(),
            pageCount: store.getPageCount()
        };
        this._dom.pagesContainer?.classList.add('moving');
    },

    /** @param {number} movement px moved since the drag began (positive = towards the previous page) */
    _pagerDragTo(movement) {
        const drag = this._pager().drag;
        if (!drag) return;
        const { width, startOffset, pageCount } = drag;
        // One page per gesture, like Launchpad.
        const limited = Math.max(-width, Math.min(width, movement));
        const min = -(pageCount - 1) * width;
        let offset = startOffset + limited;
        if (offset > 0) offset = rubberband(offset, width);
        else if (offset < min) offset = min + rubberband(offset - min, width);
        this._pagerSetOffset(offset);
    },

    /** @param {number} velocity px/s along the drag direction */
    _pagerRelease(velocity) {
        const pager = this._pager();
        const drag = pager.drag;
        if (!drag) return;
        pager.drag = null;
        const target = resolvePagerTarget({
            startPage: drag.startPage,
            offset: pager.offset,
            velocity,
            width: drag.width,
            pageCount: drag.pageCount
        });
        if (target !== this._state.currentPage) {
            this._state.currentPage = target;
            this._updatePageActiveState();
            this._updateIndicator();
        }
        this._pagerAnimateTo(target, { velocity });
    },

    /** Stop any drag or settle (e.g. when Launchpad closes). */
    _pagerCancel() {
        const pager = this._pagerState;
        if (!pager) return;
        pager.drag = null;
        pager.wheel.cancel();
        this._pagerStop();
    },

    /** @returns {boolean} true when the wheel event belongs to a horizontal trackpad gesture */
    _pagerHandleWheel(e) {
        const pager = this._pager();
        const horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
        if (!pager.drag && !horizontal) return false;
        if (horizontal) e.preventDefault(); // also keeps Chrome's back/forward swipe away
        pager.wheel.feed(e);
        return true;
    },

    _pagerOnWheelGesture(state) {
        const pager = this._pager();
        const [dx, dy] = state.delta;
        const horizontal = Math.abs(dx) > Math.abs(dy);
        if (!pager.drag && !state.isMomentum && !state.isEnding && horizontal && this._pagerCanDrag()) {
            this._pagerBeginDrag();
            pager.wheelOrigin = state.movement[0] - dx;
        }
        if (!pager.drag) return;
        const released = state.isMomentum && !state.wasMomentum;
        if ((state.isEnding && !state.isMomentum) || released) {
            this._pagerRelease(state.velocity[0] * 1000);
            return;
        }
        this._pagerDragTo(state.movement[0] - (pager.wheelOrigin || 0));
    },

    /** Mouse and touch drags on empty space page like a trackpad swipe. */
    _pagerPointerDown(e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (e.target.closest?.('.launchpad-item, .launchpad-indicator, .launchpad-search-bar, .launchpad-folder')) return;
        if (!this._pagerCanDrag()) return;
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
                this._pagerBeginDrag();
                this._dom.pagesWrapper?.classList.add('dragging');
            }
            tracker.track(dx, ev.timeStamp);
            lastMoveAt = ev.timeStamp;
            this._pagerDragTo(dx);
        };
        const finish = (ev) => {
            if (ev.pointerId !== pointerId) return;
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            if (!dragging) return;
            this._dom.pagesWrapper?.classList.remove('dragging');
            // A drag is not a background click (which would close Launchpad).
            window.addEventListener('click', (click) => {
                click.stopPropagation();
                click.preventDefault();
            }, { capture: true, once: true });
            // Holding still before letting go means "place", not "flick".
            const velocity = ev.timeStamp - lastMoveAt < PAGER.releaseStillMs ? tracker.velocity : 0;
            this._pagerRelease(velocity);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
    }
};

export function installLaunchpadPagerMethods(Launchpad) {
    Object.assign(Launchpad.prototype, pagerMethods);
}
