import { store } from "./store.js";
import { readCssVarMs, readCssVarString } from "../../shared/dom.js";
import {
  createItemElement as createLaunchpadItem,
  updateItemIcon as updateLaunchpadIcon,
  updateItemTitle as updateLaunchpadTitle,
} from "./icon-renderer.js";
import { prefersReducedMotion } from "../../shared/motion.js";

const launchpadGridMethods = {
  _applyGridDensityValues(columns, rows) {
    if (!this._dom.container) return;

    if (Number.isFinite(columns) && columns > 0) {
      this._dom.container.style.setProperty(
        "--lp-grid-columns",
        String(columns),
      );
      const maxWidth = columns * 150;
      this._dom.container.style.setProperty("--lp-max-width", `${maxWidth}px`);
    }

    if (Number.isFinite(rows) && rows > 0) {
      this._dom.container.style.setProperty("--lp-grid-rows", String(rows));
    }
  },

  _syncConfigFromCss() {
    if (!this._dom.container) return;

    const style = getComputedStyle(this._dom.container);

    const durationFast = readCssVarMs("--duration-fast", 150);
    const durationNormal = readCssVarMs("--duration-normal", 250);
    const pageTransitionDuration = readCssVarMs(
      "--launchpad-page-transition-duration",
      durationNormal,
    );
    const durationSortable = readCssVarMs("--duration-sortable", 200);
    const easeSortable = readCssVarString(
      "--ease-sortable",
      "cubic-bezier(0.25, 1, 0.5, 1)",
    );

    this._config.MOTION.justDraggedLockMs = durationFast;
    this._config.MOTION.searchDebounceMs = durationFast;
    this._config.MOTION.deferredRerenderMs = durationNormal;
    this._config.MOTION.postDragCleanupMs = durationNormal;
    this._config.MOTION.pageAnimationMs = pageTransitionDuration;
    this._config.SORTABLE.animationMs = durationSortable;
    this._config.SORTABLE.easing = easeSortable;

    const rawCols = style.getPropertyValue("--lp-grid-columns").trim();
    const cols = Number.parseInt(rawCols, 10);
    if (Number.isFinite(cols) && cols > 0) {
      this._gridColumns = cols;
    }

    const rawRows = style.getPropertyValue("--lp-grid-rows").trim();
    const rows = Number.parseInt(rawRows, 10);
    if (Number.isFinite(rows) && rows > 0) {
      this._gridRows = rows;
    }

    this._config.PAGINATION.itemsPerPage = this.getItemsPerPage();

    if (typeof store.setPageSizeHint === "function") {
      store.setPageSizeHint(this._config.PAGINATION.itemsPerPage);
    }
  },

  getItemsPerPage() {
    return this._gridColumns * this._gridRows;
  },

  _updateItemIncremental(item) {
    if (!item || !item._id) return;

    if (this._dom.pagesContainer) {
      this._updateItemElementById(this._dom.pagesContainer, item);
    }

    if (this._state.isSearching && this._dom.searchResults) {
      this._updateItemElementById(this._dom.searchResults, item);
    }
  },

  _updateItemElementById(container, item) {
    const itemEl = container.querySelector(
      `.launchpad-item[data-id="${item._id}"]`,
    );
    if (!itemEl) return;

    updateLaunchpadTitle(itemEl, item, "launchpad");
    updateLaunchpadIcon(itemEl, item, "launchpad");
  },

  _deleteItemIncremental(itemId) {
    if (!itemId) return;

    const elementsToRemove = [];

    if (this._dom.pagesContainer) {
      const el = this._dom.pagesContainer.querySelector(
        `.launchpad-item[data-id="${itemId}"]`,
      );
      if (el) elementsToRemove.push(el);
    }

    if (this._state.isSearching && this._dom.searchResults) {
      const el = this._dom.searchResults.querySelector(
        `.launchpad-item[data-id="${itemId}"]`,
      );
      if (el) elementsToRemove.push(el);
    }

    if (elementsToRemove.length === 0) return;

    for (const itemEl of elementsToRemove) {
      itemEl.style.transition =
        "opacity var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out)";
      itemEl.style.opacity = "0";
      itemEl.style.transform = "scale(0.8)";
    }

    const timerName = `deleteItem_${itemId}`;
    this._timers.setTimeout(
      timerName,
      () => {
        if (this._state.isDestroyed || !this._state.isOpen) return;

        for (const el of elementsToRemove) {
          if (el.isConnected) {
            el.remove();
          }
        }

        this._cleanupEmptyPagesIncremental();
      },
      this._config.MOTION.deleteAnimationMs,
    );
  },

  _cleanupEmptyPagesIncremental() {
    if (!this._dom.pagesContainer || this._state.isDestroyed) return;

    const pages = Array.from(
      this._dom.pagesContainer.querySelectorAll(".launchpad-page"),
    );
    const pageCount = pages.length;

    for (let i = pageCount - 1; i > 0; i--) {
      const pageEl = pages[i];
      const items = pageEl.querySelectorAll(".launchpad-item");

      if (items.length === 0) {
        this._gridSortableManager.destroyForPage(pageEl);
        pageEl.remove();
      }
    }

    if (!this._state.isSearching) {
      this._renderIndicator();
    }

    if (!this._state.isSearching) {
      const remainingPages =
        this._dom.pagesContainer.querySelectorAll(".launchpad-page").length;
      if (this._state.currentPage >= remainingPages) {
        this._goToPage(Math.max(0, remainingPages - 1), { animate: false });
      }
    }
  },

  _handleResize() {
    this._scheduleLayoutResync("resize");
  },

  _scheduleLayoutResync(reason = "unknown", _retryCount = 0) {
    if (this._state.isDestroyed || !this._state.isOpen) return;

    this._timers.setTimeout(
      "layoutResync",
      () => {
        if (this._state.isDestroyed || !this._state.isOpen) return;

        if (this._dragState?.isDragging) {
          if (_retryCount >= 10) {
            console.warn(
              "[Launchpad] Layout resync aborted: drag state appears stuck, forcing reset",
            );
            this._dragState.reset();
          } else {
            this._timers.setTimeout(
              "layoutResync",
              () => this._scheduleLayoutResync(reason, _retryCount + 1),
              200,
            );
            return;
          }
        }

        const before = this._config.PAGINATION.itemsPerPage;
        this._syncConfigFromCss();
        const after = this._config.PAGINATION.itemsPerPage;

        if (before === after) return;

        if (this._state.isSearching) {
          this._needsRerenderAfterSearch = true;
          return;
        }

        this._rerenderPages();
      },
      120,
    );
  },

  _renderPages() {
    if (!this._dom.pagesContainer || this._state.isDestroyed) return;

    this._gridSortableManager.destroyAll();

    const pageCount = store.getPageCount();
    this._dom.pagesContainer.classList.toggle("paginated", pageCount > 1);

    const fragment = document.createDocumentFragment();

    for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
      const pageItems = store.getPage(pageIndex);
      const pageEl = this._createPageElement(pageItems, pageIndex);
      fragment.appendChild(pageEl);
    }

    this._dom.pagesContainer.replaceChildren(fragment);
    this._updatePageActiveState();
    this._initSortables();
  },

  _createPageElement(items, pageIndex) {
    const page = document.createElement("div");
    page.className = "launchpad-page";
    page.dataset.page = String(pageIndex);

    const fragment = document.createDocumentFragment();

    if (Array.isArray(items)) {
      for (const item of items) {
        if (item) {
          fragment.appendChild(this._createItemElement(item));
        }
      }
    }

    page.appendChild(fragment);
    return page;
  },

  _createItemElement(item) {
    // Folder items use dedicated renderer from launchpad-folder mixin
    if (item.type === "folder") return this._createFolderElement(item);
    return createLaunchpadItem(item, {
      classPrefix: "launchpad",
      tagName: "div",
      tabIndex: true,
    });
  },

  _rerenderPages() {
    if (this._state.isDestroyed || !this._state.isOpen) return;

    const currentPage = this._state.currentPage;
    this._renderPages();
    this._renderIndicator();

    const maxPage = Math.max(0, store.getPageCount() - 1);
    this._goToPage(Math.min(currentPage, maxPage), { force: true });
  },

  _updatePageActiveState() {
    if (!this._dom.pagesContainer) return;

    const pages = this._dom.pagesContainer.querySelectorAll(".launchpad-page");
    pages.forEach((page) => {
      const pageIndex = Number.parseInt(page.dataset.page, 10);
      const isActive =
        Number.isFinite(pageIndex) && pageIndex === this._state.currentPage;

      page.classList.toggle("active", isActive);
      if (isActive) {
        page.setAttribute("aria-current", "page");
      } else {
        page.removeAttribute("aria-current");
      }
    });
  },

  _pagesScroller() {
    return this._dom.pagesWrapper || null;
  },

  _pageWidth() {
    const firstPage = this._dom.pagesContainer?.querySelector(".launchpad-page");
    const scroller = this._pagesScroller();
    return firstPage?.offsetWidth || scroller?.clientWidth || this._dom.pagesContainer?.clientWidth || 0;
  },

  /**
   * Pages live in a native horizontal scroller with CSS scroll-snap, so trackpad and touch swipes
   * get the platform's own finger tracking, momentum, snap prediction and edge bounce.
   * Programmatic paging scrolls the same scroller.
   */
  _scrollToPage(pageIndex, { animate = true } = {}) {
    const scroller = this._pagesScroller();
    if (!scroller) return;
    const left = pageIndex * this._pageWidth();
    const smooth = animate && !prefersReducedMotion();
    this._programmaticScroll = smooth ? { target: pageIndex } : null;
    if (typeof scroller.scrollTo === "function") {
      scroller.scrollTo({ left, behavior: smooth ? "smooth" : "instant" });
    } else {
      scroller.scrollLeft = left;
    }
  },

  /** Keep currentPage, page states and dots in step with the scroll position. */
  _handlePagesScroll() {
    if (this._state.isDestroyed || !this._state.isOpen) return;
    this._timers.requestAnimationFrame("pagesScrollSync", () => {
      const scroller = this._pagesScroller();
      const width = this._pageWidth();
      if (!scroller || !(width > 0)) return;
      const pageCount = store.getPageCount();
      const position = scroller.scrollLeft / width;
      this._applyPageDepth(position);
      const nearest = Math.min(
        Math.max(0, pageCount - 1),
        Math.max(0, Math.round(position)),
      );
      const pending = this._programmaticScroll;
      if (pending) {
        // Don't flicker through intermediate pages during a programmatic scroll.
        if (nearest !== pending.target) return;
        this._programmaticScroll = null;
      }
      if (nearest === this._state.currentPage) return;
      this._state.currentPage = nearest;
      this._updatePageActiveState();
      this._updateIndicator();
    });
  },

  /**
   * Neighbouring pages dim and shrink with their distance from the centre, tied directly to the
   * scroll position so they never lag behind a swipe.
   */
  _applyPageDepth(position) {
    const pagesContainer = this._dom.pagesContainer;
    if (!pagesContainer?.classList.contains("paginated")) return;
    if (!this._pageDepth) {
      const style = getComputedStyle(pagesContainer);
      this._pageDepth = {
        opacity:
          Number.parseFloat(style.getPropertyValue("--launchpad-page-inactive-opacity")) || 1,
        scale:
          Number.parseFloat(style.getPropertyValue("--launchpad-page-inactive-scale")) || 1,
      };
    }
    const { opacity, scale } = this._pageDepth;
    for (const page of pagesContainer.querySelectorAll(".launchpad-page")) {
      const index = Number.parseInt(page.dataset.page, 10);
      if (!Number.isFinite(index)) continue;
      const distance = Math.min(1, Math.abs(index - position));
      page.style.opacity = (1 - (1 - opacity) * distance).toFixed(3);
      page.style.transform = `scale(${(1 - (1 - scale) * distance).toFixed(4)})`;
    }
  },

  _goToPage(pageIndex, { force = false, animate = true } = {}) {
    if (this._state.isDestroyed) return;

    const pageCount = store.getPageCount();
    if (pageCount <= 0) {
      console.warn("[Launchpad] No pages available");
      return;
    }

    const normalizedIndex = ((pageIndex % pageCount) + pageCount) % pageCount;

    if (
      !force &&
      normalizedIndex === this._state.currentPage &&
      pageIndex >= 0 &&
      pageIndex < pageCount
    ) {
      return;
    }

    this._state.currentPage = normalizedIndex;
    this._updatePageActiveState();
    // Wrapping round (last ↔ first) scrolls back across the pages.
    this._scrollToPage(normalizedIndex, { animate });

    this._updateIndicator();
  },

  _renderIndicator() {
    if (!this._dom.indicator) return;

    const pageCount = store.getPageCount();

    this._dom.indicator.replaceChildren();

    if (pageCount <= 1) return;

    const fragment = document.createDocumentFragment();

    for (let i = 0; i < pageCount; i++) {
      const dot = document.createElement("span");
      dot.className = `page-dot ${i === this._state.currentPage ? "active" : ""}`;
      dot.dataset.pageIndex = String(i);
      fragment.appendChild(dot);
    }

    this._dom.indicator.replaceChildren(fragment);
  },

  _updateIndicator() {
    if (!this._dom.indicator) return;

    const dots = this._dom.indicator.querySelectorAll(".page-dot");
    dots.forEach((dot, index) => {
      dot.classList.toggle("active", index === this._state.currentPage);
    });
  },

  _handleWheel(e) {
    if (
      this._state.isDestroyed ||
      !this._state.isOpen ||
      this._dragState.isDragging ||
      this._state.isSearching
    )
      return;

    // Horizontal input (trackpad swipes, sideways wheels) scrolls the pages natively with
    // scroll-snap; only vertical wheels are turned into whole-page flips here. The listener is
    // passive, so nothing is prevented: the pages cannot scroll vertically anyway.
    const absX = Math.abs(e.deltaX);
    const absY = Math.abs(e.deltaY);
    if (absX >= absY) return;
    if (absY < this._config.WHEEL_THRESHOLD) return;

    const pageCount = store.getPageCount();
    if (pageCount <= 1) return;

    this._timers.clearTimeout("gestureEnd");
    this._timers.setTimeout(
      "gestureEnd",
      () => {
        this._gestureState.hasTriggered = false;
      },
      this._config.GESTURE_END_TIMEOUT,
    );

    if (this._gestureState.hasTriggered) return;

    this._gestureState.hasTriggered = true;

    this._goToPage(this._state.currentPage + (e.deltaY > 0 ? 1 : -1));
  },
};

export function installLaunchpadGridMethods(Launchpad) {
  Object.assign(Launchpad.prototype, launchpadGridMethods);
}
