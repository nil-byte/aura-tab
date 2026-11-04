/**
 * Mouse-drag paging for Launchpad.
 *
 * Trackpad and touch swipes are handled natively by the pages scroller (CSS scroll-snap), which
 * gives real finger tracking, momentum and snap prediction. A mouse cannot scroll sideways, so
 * dragging empty space with it moves the same scroller 1:1 with snapping paused, then releases to a
 * velocity-projected page.
 */
import { store } from './store.js';
import { createSpring, projectDistance } from '../../shared/motion.js';

const PAGER = Object.freeze({
    dragThresholdPx: 6,
    releaseStillMs: 80
});

/**
 * Chooses the page a gesture should land on. A flick moves at most one page from where it began.
 * @param {{ startPage: number, offset: number, velocity: number, width: number, pageCount: number }} gesture
 *   offset/velocity are the pages' translateX in px and px/s (i.e. minus the scroll position).
 */
export function resolvePagerTarget({ startPage, offset, velocity, width, pageCount }) {
    if (!(width > 0) || pageCount <= 0) return Math.max(0, startPage);
    const projected = offset + projectDistance(velocity);
    const nearest = Math.round(-projected / width);
    const oneStep = Math.min(startPage + 1, Math.max(startPage - 1, nearest));
    return Math.min(pageCount - 1, Math.max(0, oneStep));
}

const pagerMethods = {
    _pagerCanTrack() {
        return (
            !this._state.isDestroyed &&
            this._state.isOpen &&
            !this._state.isSearching &&
            !this._dragState?.isDragging &&
            Boolean(this._pagesScroller?.()) &&
            store.getPageCount() > 1
        );
    },

    _pagerPointerDown(e) {
        if (e.pointerType !== 'mouse' || e.button !== 0) return;
        if (e.target.closest?.('.launchpad-item, .launchpad-indicator, .launchpad-search-bar, .launchpad-folder')) return;
        if (!this._pagerCanTrack()) return;
        const scroller = this._pagesScroller();
        const startX = e.clientX;
        const startY = e.clientY;
        const startScroll = scroller.scrollLeft;
        const startPage = this._state.currentPage;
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
                this._programmaticScroll = null;
                // Snapping would fight the pointer; it comes back on release.
                scroller.classList.add('dragging');
            }
            tracker.track(dx, ev.timeStamp);
            lastMoveAt = ev.timeStamp;
            scroller.scrollLeft = startScroll - dx;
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
            const velocity = ev.timeStamp - lastMoveAt < PAGER.releaseStillMs ? tracker.velocity : 0;
            const target = resolvePagerTarget({
                startPage,
                offset: -scroller.scrollLeft,
                velocity,
                width: this._pageWidth(),
                pageCount: store.getPageCount()
            });
            scroller.classList.remove('dragging');
            this._goToPage(target, { force: true });
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
    }
};

export function installLaunchpadPagerMethods(Launchpad) {
    Object.assign(Launchpad.prototype, pagerMethods);
}
