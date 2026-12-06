const DRAG_THRESHOLD_PX = 3;
const MIN_VISIBLE_AREA = 100;
const RESIZE_DIRECTIONS = {
    n: { cursor: 'ns-resize', vertical: -1, horizontal: 0 },
    s: { cursor: 'ns-resize', vertical: 1, horizontal: 0 },
    e: { cursor: 'ew-resize', vertical: 0, horizontal: 1 },
    w: { cursor: 'ew-resize', vertical: 0, horizontal: -1 },
    ne: { cursor: 'nesw-resize', vertical: -1, horizontal: 1 },
    nw: { cursor: 'nwse-resize', vertical: -1, horizontal: -1 },
    se: { cursor: 'nwse-resize', vertical: 1, horizontal: 1 },
    sw: { cursor: 'nesw-resize', vertical: 1, horizontal: -1 }
};

function parseTranslate(value) {
    if (!value || typeof value !== 'string') return { x: 0, y: 0 };
    const parts = value.trim().split(/\s+/);
    if (parts.length < 2) return { x: 0, y: 0 };
    const x = Number.parseFloat(parts[0]);
    const y = Number.parseFloat(parts[1]);
    return {
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0
    };
}

function parseDragVars(el) {
    if (!el) return { x: 0, y: 0 };
    const xRaw = el.style.getPropertyValue('--mac-window-drag-x');
    const yRaw = el.style.getPropertyValue('--mac-window-drag-y');
    const x = Number.parseFloat(String(xRaw).trim());
    const y = Number.parseFloat(String(yRaw).trim());
    return {
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0
    };
}

function setDragVars(el, x, y) {
    if (!el) return;
    el.style.setProperty('--mac-window-drag-x', `${x}px`);
    el.style.setProperty('--mac-window-drag-y', `${y}px`);
}

function resetDragVars(el) {
    if (!el) return;
    el.style.removeProperty('--mac-window-drag-x');
    el.style.removeProperty('--mac-window-drag-y');
}

export class WindowDragController {
    constructor(options) {
        this._window = options.window;
        this._handle = options.handle;
        this._onDragStart = options.onDragStart;
        this._onDragEnd = options.onDragEnd;
        this._onBringToFront = options.onBringToFront;
        this._clampToViewport = options.clampToViewport ?? true;
        this._draggingClass = options.draggingClass ?? 'is-user-dragging';
        this._excludeSelector =
            options.excludeSelector ??
            '.mac-window-controls, input, textarea, select, button, a, [contenteditable="true"]';

        this._destroyed = false;
        this._isDragging = false;
        this._activePointer = false;
        this._pointerId = null;
        this._startClientX = 0;
        this._startClientY = 0;
        this._baseX = 0;
        this._baseY = 0;
        this._x = 0;
        this._y = 0;
        this._prevBodyUserSelect = '';
        this._prevWindowCursor = '';
        this._windowFallbackBound = false;
        this._dragRafId = 0;
        this._hasPendingDragFrame = false;

        this._boundPointerDown = this._handlePointerDown.bind(this);
        this._boundPointerMove = this._handlePointerMove.bind(this);
        this._boundPointerEnd = this._handlePointerEnd.bind(this);

        this._init();
    }

    _init() {
        if (!this._window || !this._handle || this._destroyed) return;

        const initialVars = parseDragVars(this._window);
        const initialTranslate = parseTranslate(this._window.style.translate);
        this._x = initialVars.x || initialTranslate.x;
        this._y = initialVars.y || initialTranslate.y;
        setDragVars(this._window, this._x, this._y);
        this._window.style.translate = '';

        this._handle.addEventListener('pointerdown', this._boundPointerDown);
        this._handle.addEventListener('pointermove', this._boundPointerMove);
        this._handle.addEventListener('pointerup', this._boundPointerEnd);
        this._handle.addEventListener('pointercancel', this._boundPointerEnd);
        this._handle.addEventListener('lostpointercapture', this._boundPointerEnd);
    }

    _attachWindowFallback() {
        if (this._windowFallbackBound) return;
        this._windowFallbackBound = true;
        window.addEventListener('pointermove', this._boundPointerMove);
        window.addEventListener('pointerup', this._boundPointerEnd);
        window.addEventListener('pointercancel', this._boundPointerEnd);
    }

    _detachWindowFallback() {
        if (!this._windowFallbackBound) return;
        this._windowFallbackBound = false;
        window.removeEventListener('pointermove', this._boundPointerMove);
        window.removeEventListener('pointerup', this._boundPointerEnd);
        window.removeEventListener('pointercancel', this._boundPointerEnd);
    }

    _handlePointerDown(event) {
        if (this._destroyed || !this._window || this._activePointer) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (typeof event.button === 'number' && event.button !== 0) return;
        const target = event.target;
        if (target?.closest?.(this._excludeSelector)) return;

        this._activePointer = true;
        this._pointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
        this._startClientX = event.clientX ?? 0;
        this._startClientY = event.clientY ?? 0;

        const current = parseDragVars(this._window);
        this._baseX = current.x;
        this._baseY = current.y;
        this._x = current.x;
        this._y = current.y;

        let hasCapture = false;
        if (this._pointerId !== null && typeof this._handle?.setPointerCapture === 'function') {
            try {
                this._handle.setPointerCapture(this._pointerId);
                hasCapture = true;
            } catch {
                hasCapture = false;
            }
        }
        if (!hasCapture) {
            this._attachWindowFallback();
        }
    }

    _beginDrag() {
        if (!this._window || this._destroyed) return;
        this._onBringToFront?.();
        this._isDragging = true;
        this._window.classList.add(this._draggingClass);
        this._prevWindowCursor = this._window.style.cursor;
        this._prevBodyUserSelect = document.body.style.userSelect;
        this._window.style.cursor = 'grabbing';
        document.body.style.userSelect = 'none';
        this._onDragStart?.();
    }

    _handlePointerMove(event) {
        if (this._destroyed || !this._window || !this._activePointer) return;
        if (
            this._pointerId !== null &&
            typeof event.pointerId === 'number' &&
            event.pointerId !== this._pointerId
        ) {
            return;
        }

        const dx = (event.clientX ?? 0) - this._startClientX;
        const dy = (event.clientY ?? 0) - this._startClientY;

        if (!this._isDragging) {
            if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
            this._beginDrag();
            if (!this._window || this._destroyed) return;
        }

        this._x = this._baseX + dx;
        this._y = this._baseY + dy;

        if (typeof requestAnimationFrame !== 'function') {
            setDragVars(this._window, this._x, this._y);
            return;
        }

        if (!this._dragRafId) {
            setDragVars(this._window, this._x, this._y);
            this._hasPendingDragFrame = false;
            this._dragRafId = requestAnimationFrame(() => {
                this._dragRafId = 0;
                if (!this._destroyed && this._window && this._hasPendingDragFrame) {
                    this._hasPendingDragFrame = false;
                    setDragVars(this._window, this._x, this._y);
                }
            });
        } else {
            this._hasPendingDragFrame = true;
        }
    }

    _handlePointerEnd(event) {
        if (!this._activePointer) return;
        if (
            this._pointerId !== null &&
            typeof event?.pointerId === 'number' &&
            event.pointerId !== this._pointerId
        ) {
            return;
        }

        const releasedPointerId = this._pointerId;
        this._activePointer = false;
        this._pointerId = null;
        this._detachWindowFallback();

        if (this._dragRafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._dragRafId);
            this._dragRafId = 0;
        }

        if (
            releasedPointerId !== null &&
            typeof this._handle?.releasePointerCapture === 'function'
        ) {
            try {
                this._handle.releasePointerCapture(releasedPointerId);
            } catch {
                /* release may fail if capture was already lost */
            }
        }

        if (!this._isDragging || !this._window || this._destroyed) {
            this._hasPendingDragFrame = false;
            return;
        }
        if (this._hasPendingDragFrame) {
            this._hasPendingDragFrame = false;
            setDragVars(this._window, this._x, this._y);
        }
        this._cleanupDragState();
        this._onDragEnd?.();
        if (this._clampToViewport) {
            this._applyClamping();
        }
    }

    _cleanupDragState() {
        if (!this._window) return;
        this._isDragging = false;
        this._window.classList.remove(this._draggingClass);
        this._window.style.cursor = this._prevWindowCursor;
        document.body.style.userSelect = this._prevBodyUserSelect;
        this._prevWindowCursor = '';
        this._prevBodyUserSelect = '';
    }

    _applyClamping() {
        if (!this._window) return;
        const rect = this._window.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;

        const current =
            Number.isFinite(this._x) && Number.isFinite(this._y)
                ? { x: this._x, y: this._y }
                : parseDragVars(this._window);

        let newX = current.x;
        let newY = current.y;

        // Keep at least MIN_VISIBLE_AREA inside the viewport horizontally and the title bar reachable vertically.
        if (rect.right < MIN_VISIBLE_AREA) {
            newX += MIN_VISIBLE_AREA - rect.right;
        }

        if (rect.left > vw - MIN_VISIBLE_AREA) {
            newX -= rect.left - (vw - MIN_VISIBLE_AREA);
        }

        if (rect.top < 0) {
            newY += 0 - rect.top;
        }

        if (rect.top > vh - MIN_VISIBLE_AREA) {
            newY -= rect.top - (vh - MIN_VISIBLE_AREA);
        }

        if (newX !== current.x || newY !== current.y) {
            setDragVars(this._window, newX, newY);
            this._x = newX;
            this._y = newY;
        }
    }

    resetPosition() {
        if (this._window) {
            resetDragVars(this._window);
            this._window.style.translate = '';
            this._x = 0;
            this._y = 0;
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (this._dragRafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._dragRafId);
            this._dragRafId = 0;
        }
        this._hasPendingDragFrame = false;
        if (this._isDragging) this._cleanupDragState();
        this._detachWindowFallback();

        if (this._pointerId !== null && typeof this._handle?.releasePointerCapture === 'function') {
            try {
                this._handle.releasePointerCapture(this._pointerId);
            } catch {
                /* release may fail if capture was already lost */
            }
        }
        this._activePointer = false;
        this._pointerId = null;

        if (this._handle) {
            this._handle.removeEventListener('pointerdown', this._boundPointerDown);
            this._handle.removeEventListener('pointermove', this._boundPointerMove);
            this._handle.removeEventListener('pointerup', this._boundPointerEnd);
            this._handle.removeEventListener('pointercancel', this._boundPointerEnd);
            this._handle.removeEventListener('lostpointercapture', this._boundPointerEnd);
        }

        this._window = null;
        this._handle = null;
    }
}

export class WindowResizeController {
    constructor(options) {
        this._window = options.window;
        this._handles = options.handles;
        this._minWidth = options.minWidth ?? 400;
        this._minHeight = options.minHeight ?? 300;
        this._maxWidth = options.maxWidth ?? Infinity;
        this._maxHeight = options.maxHeight ?? Infinity;
        this._onResizeStart = options.onResizeStart;
        this._onResizeEnd = options.onResizeEnd;
        this._onBringToFront = options.onBringToFront;
        this._resizingClass = options.resizingClass ?? 'is-resizing';

        this._isResizing = false;
        this._pointerId = null;
        this._direction = null;
        this._start = { x: 0, y: 0, width: 0, height: 0 };
        this._latestClient = { x: 0, y: 0 };
        this._rafId = 0;
        this._captureEl = null;

        this._pointerDownByHandle = new Map();
        this._destroyed = false;

        this._handlePointerDown = this._handlePointerDown.bind(this);
        this._handlePointerMove = this._handlePointerMove.bind(this);
        this._handlePointerUp = this._handlePointerUp.bind(this);

        this._init();
    }

    _init() {
        if (!this._window || !this._handles) return;
        this._handles.forEach((handle) => {
            const onPointerDown = (e) => this._handlePointerDown(e, handle.dataset.resize);
            this._pointerDownByHandle.set(handle, onPointerDown);
            handle.addEventListener('pointerdown', onPointerDown);
            handle.addEventListener('pointermove', this._handlePointerMove);
            handle.addEventListener('pointerup', this._handlePointerUp);
            handle.addEventListener('pointercancel', this._handlePointerUp);
        });
        window.addEventListener('pointerup', this._handlePointerUp);
        window.addEventListener('pointercancel', this._handlePointerUp);
    }

    _handlePointerDown(e, direction) {
        if (!this._window || this._destroyed || (typeof e.button === 'number' && e.button !== 0))
            return;
        if (!direction || !RESIZE_DIRECTIONS[direction]) return;

        e.preventDefault();
        e.stopPropagation();
        this._onBringToFront?.();
        this._isResizing = true;
        this._pointerId = typeof e.pointerId === 'number' ? e.pointerId : null;
        this._direction = direction;

        const rect = this._window.getBoundingClientRect();
        this._start.x = e.clientX;
        this._start.y = e.clientY;
        this._start.width = rect.width;
        this._start.height = rect.height;
        this._latestClient.x = e.clientX;
        this._latestClient.y = e.clientY;

        this._window.classList.add(this._resizingClass);
        document.body.style.cursor = RESIZE_DIRECTIONS[direction].cursor;
        document.body.style.userSelect = 'none';

        this._captureEl = e.currentTarget ?? e.target ?? null;
        try {
            this._captureEl?.setPointerCapture?.(e.pointerId);
        } catch {
            /* pointer capture may fail if element is detached */
        }
        this._onResizeStart?.();
    }

    _handlePointerMove(e) {
        if (!this._isResizing || !this._window || this._destroyed) return;
        if (
            this._pointerId !== null &&
            typeof e.pointerId === 'number' &&
            e.pointerId !== this._pointerId
        )
            return;

        this._latestClient.x = e.clientX;
        this._latestClient.y = e.clientY;
        if (this._rafId) return;
        this._rafId = requestAnimationFrame(() => {
            this._rafId = 0;
            this._applyResize();
        });
    }

    _handlePointerUp(e) {
        if (!this._isResizing) return;
        if (
            this._pointerId !== null &&
            typeof e?.pointerId === 'number' &&
            e.pointerId !== this._pointerId
        )
            return;
        if (this._rafId) {
            cancelAnimationFrame(this._rafId);
            this._rafId = 0;
            if (!this._destroyed && e?.type === 'pointerup') this._applyResize();
        }
        this._isResizing = false;
        if (this._window) this._window.classList.remove(this._resizingClass);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        try {
            if (this._pointerId !== null) this._captureEl?.releasePointerCapture?.(this._pointerId);
        } catch {
            /* release may fail if capture was already lost */
        }
        this._direction = null;
        this._pointerId = null;
        this._captureEl = null;
        this._onResizeEnd?.();
        e?.preventDefault?.();
    }

    _applyResize() {
        if (!this._window || !this._direction || this._destroyed) return;
        const dir = RESIZE_DIRECTIONS[this._direction];
        if (!dir) return;

        const deltaX = this._latestClient.x - this._start.x;
        const deltaY = this._latestClient.y - this._start.y;
        let newWidth = this._start.width + deltaX * dir.horizontal;
        let newHeight = this._start.height + deltaY * dir.vertical;

        newWidth = Math.max(this._minWidth, Math.min(this._maxWidth, newWidth));
        newHeight = Math.max(this._minHeight, Math.min(this._maxHeight, newHeight));

        this._window.style.width = `${newWidth}px`;
        this._window.style.height = `${newHeight}px`;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (this._isResizing) this._handlePointerUp(null);
        if (this._handles) {
            this._handles.forEach((handle) => {
                const onPointerDown = this._pointerDownByHandle.get(handle);
                if (onPointerDown) handle.removeEventListener('pointerdown', onPointerDown);
                handle.removeEventListener('pointermove', this._handlePointerMove);
                handle.removeEventListener('pointerup', this._handlePointerUp);
                handle.removeEventListener('pointercancel', this._handlePointerUp);
            });
        }
        this._pointerDownByHandle.clear();
        window.removeEventListener('pointerup', this._handlePointerUp);
        window.removeEventListener('pointercancel', this._handlePointerUp);
        this._window = null;
        this._handles = null;
        this._captureEl = null;
    }
}
