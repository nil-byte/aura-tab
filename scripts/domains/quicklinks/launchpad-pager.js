/**
 * Launchpad paging, powered by Embla Carousel (scripts/libs, MIT).
 *
 * Embla moves the pages with its own drag physics (mouse, touch, pen) and its official
 * wheel-gestures plugin handles Mac trackpads: it recognises when the fingers lift from the
 * momentum stream, releases with the gesture's velocity and ignores the rest of the momentum.
 * Drags that start on an app icon are left to SortableJS. Discrete paging (wheel, keys, dots)
 * goes through scrollTo, so every page change uses the same animation and can be interrupted.
 */
import EmblaCarousel from '../../libs/embla-carousel.esm.js';
import { WheelGesturesPlugin } from '../../libs/embla-carousel-wheel-gestures.esm.js';
import { prefersReducedMotion } from '../../shared/motion.js';

const EMBLA_OPTIONS = Object.freeze({
    align: 'start',
    containScroll: false,
    skipSnaps: false,
    // Lower is faster; Embla's default (25) feels slow for full-screen pages.
    duration: 20,
    dragThreshold: 6,
    slides: '.launchpad-page'
});

/** Drags starting on these are not page swipes. */
const NON_PAGING_TARGETS = '.launchpad-item, .launchpad-indicator, .launchpad-search-bar, .launchpad-folder';

const pagerMethods = {
    _pagerMount() {
        const viewport = this._dom.pagesWrapper;
        const container = this._dom.pagesContainer;
        if (!viewport || !container || this._embla) return;
        // Embla needs these; without them (non-browser hosts) paging falls back to plain transforms.
        const win = viewport.ownerDocument?.defaultView;
        if (typeof win?.matchMedia !== 'function' || typeof win?.ResizeObserver !== 'function') return;
        this._embla = EmblaCarousel(viewport, {
            ...EMBLA_OPTIONS,
            container,
            startIndex: this._state.currentPage,
            duration: prefersReducedMotion() ? 1 : EMBLA_OPTIONS.duration,
            watchDrag: (_api, event) =>
                !this._state.isSearching &&
                !this._dragState?.isDragging &&
                !event.target.closest?.(NON_PAGING_TARGETS)
        }, [WheelGesturesPlugin({ forceWheelAxis: 'x' })]);

        this._embla
            .on('select', () => this._pagerSyncSelection())
            .on('scroll', () => this._pagerApplyDepth())
            .on('reInit', () => this._pagerApplyDepth());
        this._pagerApplyDepth();
    },

    _pagerUnmount() {
        this._embla?.destroy();
        this._embla = null;
        for (const page of this._dom.pagesContainer?.querySelectorAll('.launchpad-page') || []) {
            page.style.removeProperty('opacity');
            page.style.removeProperty('transform');
        }
    },

    _pagerSyncSelection() {
        const index = this._embla?.selectedScrollSnap();
        if (!Number.isInteger(index) || index === this._state.currentPage) return;
        this._state.currentPage = index;
        this._updatePageActiveState();
        this._updateIndicator();
    },

    _pagerApplyDepth() {
        const embla = this._embla;
        if (!embla) return;
        const snaps = embla.scrollSnapList();
        if (snaps.length < 2) return;
        this._applyPageDepth(embla.scrollProgress() * (snaps.length - 1));
    },

    /** Animate (or jump) to a page. */
    _pagerAnimateTo(pageIndex, { animate = true } = {}) {
        if (this._embla) {
            this._embla.scrollTo(pageIndex, !animate);
            return;
        }
        // Not mounted (closed Launchpad, tests): place the pages directly.
        const container = this._dom.pagesContainer;
        if (container) container.style.transform = `translate3d(${-pageIndex * 100}%, 0, 0)`;
    },

    _pagerCancel() {
        this._pagerUnmount();
    }
};

export function installLaunchpadPagerMethods(Launchpad) {
    Object.assign(Launchpad.prototype, pagerMethods);
}
