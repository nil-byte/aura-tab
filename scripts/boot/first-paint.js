(function bootstrapFirstPaint(global) {
    const API_KEY = '__AURA_FIRST_PAINT__';
    const STORAGE_KEY = 'aura:firstPaintColor';
    const SNAPSHOT_STORAGE_KEY = 'aura:firstPaintSnapshot';
    const FALLBACK_COLOR = '#1a1a2e';
    const SNAPSHOT_VERSION = 1;
    const SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
    const SAFE_STYLE_STRING = /^[a-zA-Z0-9%(),.\s/#-]+$/;

    function normalizeColor(input) {
        if (typeof input !== 'string') return null;
        const value = input.trim();
        if (!value) return null;

        if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
            return CSS.supports('color', value) ? value : null;
        }

        if (/^#(?:[\da-fA-F]{3}|[\da-fA-F]{4}|[\da-fA-F]{6}|[\da-fA-F]{8})$/.test(value)) {
            return value;
        }
        if (/^rgba?\(([^)]+)\)$/i.test(value)) {
            return value;
        }
        return null;
    }

    function readStoredColor() {
        try {
            if (typeof localStorage === 'undefined') return null;
            return localStorage.getItem(STORAGE_KEY);
        } catch {
            return null;
        }
    }

    function writeStoredColor(color) {
        const safeColor = normalizeColor(color);
        if (!safeColor) return false;

        try {
            if (typeof localStorage === 'undefined') return false;
            localStorage.setItem(STORAGE_KEY, safeColor);
            return true;
        } catch {
            return false;
        }
    }

    function normalizeStyleString(input, fallback) {
        if (typeof input !== 'string') return fallback;
        const value = input.trim();
        if (!value || value.length > 64) return fallback;
        return SAFE_STYLE_STRING.test(value) ? value : fallback;
    }

    function normalizePreviewDataUrl(input) {
        if (typeof input !== 'string') return null;
        const value = input.trim();
        if (!value || value.length > 2_000_000) return null;
        if (!value.startsWith('data:image/')) return null;
        return value;
    }

    function normalizeBlur(input) {
        if (input === null || input === undefined || input === '') return 0;
        const n = Number(input);
        if (!Number.isFinite(n)) return 0;
        return Math.min(50, Math.max(0, n));
    }

    function normalizeBrightness(input) {
        if (input === null || input === undefined || input === '') return 1;
        const n = Number(input);
        if (!Number.isFinite(n)) return 1;
        const ratio = n > 3 ? n / 100 : n;
        return Math.min(2, Math.max(0.2, ratio));
    }

    function normalizeOverlay(input) {
        if (input === null || input === undefined || input === '') return 0;
        const n = Number(input);
        if (!Number.isFinite(n)) return 0;
        return Math.min(1, Math.max(0, n));
    }

    function normalizeSnapshot(input) {
        if (!input || typeof input !== 'object') return null;

        const color = normalizeColor(input.color) || FALLBACK_COLOR;
        const previewDataUrl = normalizePreviewDataUrl(input.previewDataUrl);
        const size = normalizeStyleString(input.size, 'cover');
        const position = normalizeStyleString(input.position, '50% 50%');
        const repeat = normalizeStyleString(input.repeat, 'no-repeat');
        const imageKey =
            previewDataUrl && typeof input.imageKey === 'string' && input.imageKey.length <= 4096
                ? input.imageKey
                : null;
        const blur = normalizeBlur(input.blur);
        const brightness = normalizeBrightness(input.brightness);
        const overlay = normalizeOverlay(input.overlay);
        const tsRaw = Number(input.ts);
        const ts = Number.isFinite(tsRaw) && tsRaw > 0 ? tsRaw : Date.now();

        return {
            v: SNAPSHOT_VERSION,
            color,
            previewDataUrl,
            size,
            position,
            repeat,
            ...(imageKey ? { imageKey } : {}),
            blur,
            brightness,
            overlay,
            ts
        };
    }

    function readStoredSnapshot() {
        try {
            if (typeof localStorage === 'undefined') return null;
            const raw = localStorage.getItem(SNAPSHOT_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            const snapshot = normalizeSnapshot(parsed);
            if (!snapshot) return null;
            if (Date.now() - snapshot.ts > SNAPSHOT_MAX_AGE_MS) return null;
            return snapshot;
        } catch {
            return null;
        }
    }

    function writeStoredSnapshot(snapshot) {
        const normalized = normalizeSnapshot(snapshot);
        if (!normalized) return false;

        try {
            if (typeof localStorage === 'undefined') return false;
            localStorage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify(normalized));
            writeStoredColor(normalized.color);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Create a full-screen overlay div for the first-paint snapshot image.
     * Sits above #background-wrapper (z-index:-1) so it masks the wallpaper
     * system while loading. disarmFirstPaint() fades it out smoothly.
     */
    function createFirstPaintOverlay(snapshot) {
        if (typeof document === 'undefined') return;
        if (document.getElementById('first-paint-overlay')) return;

        const overlay = document.createElement('div');
        overlay.id = 'first-paint-overlay';
        overlay.style.cssText =
            'position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden';
        overlay.style.backgroundColor = snapshot.color || FALLBACK_COLOR;

        const image = document.createElement('div');
        image.className = 'first-paint-image';
        image.style.cssText =
            'position:absolute;inset:0;transform:scale(1.06);transform-origin:center';

        const blur = normalizeBlur(snapshot.blur);
        const brightness = normalizeBrightness(snapshot.brightness);
        if (blur > 0 || Math.abs(brightness - 1) > 0.001) {
            image.style.filter = `blur(${blur}px) brightness(${brightness})`;
        }

        if (snapshot.previewDataUrl) {
            image.style.backgroundImage = `url(${snapshot.previewDataUrl})`;
            image.style.backgroundSize = snapshot.size || 'cover';
            image.style.backgroundPosition = snapshot.position || '50% 50%';
            image.style.backgroundRepeat = snapshot.repeat || 'no-repeat';
        }
        overlay.appendChild(image);

        const scrimOpacity = normalizeOverlay(snapshot.overlay);
        if (scrimOpacity > 0) {
            const scrim = document.createElement('div');
            scrim.className = 'first-paint-scrim';
            const edge = scrimOpacity * 0.8;
            scrim.style.cssText = [
                'position:absolute',
                'inset:0',
                'pointer-events:none',
                `background:linear-gradient(to bottom,rgba(0,0,0,${edge}),rgba(0,0,0,${scrimOpacity}),rgba(0,0,0,${edge}))`
            ].join(';');
            overlay.appendChild(scrim);
        }

        document.documentElement.appendChild(overlay);
    }

    function applyColor(color, { armed = false } = {}) {
        if (typeof document === 'undefined') {
            return normalizeColor(color) || FALLBACK_COLOR;
        }

        const safeColor = normalizeColor(color) || FALLBACK_COLOR;
        const root = document.documentElement;
        root?.style?.setProperty('--solid-background', safeColor);
        if (root) {
            root.style.backgroundColor = safeColor;
            if (armed) {
                root.dataset.firstPaint = 'armed';
            }
        }

        if (document.body) {
            document.body.style.backgroundColor = safeColor;
        }

        return safeColor;
    }

    function applySnapshot(snapshot, { armed = false } = {}) {
        const normalized = normalizeSnapshot(snapshot);
        if (!normalized) {
            return applyColor(readStoredColor(), { armed });
        }

        const root = typeof document !== 'undefined' ? document.documentElement : null;
        if (root?.style) {
            root.style.setProperty('--bg-blur', `${normalized.blur}px`);
            root.style.setProperty('--bg-brightness', String(normalized.brightness));
            root.style.setProperty('--bg-overlay', String(normalized.overlay));
        }

        // Solid color still goes on html/body for fastest first paint
        const appliedColor = applyColor(normalized.color, { armed });

        // Snapshot image is rendered via a dedicated overlay div that sits
        // above #background-wrapper (z:-1). disarmFirstPaint() fades it out
        // smoothly instead of the jarring style removal on html/body.
        if (normalized.previewDataUrl) {
            createFirstPaintOverlay(normalized);
        }

        return appliedColor;
    }

    function armFirstPaint() {
        const root = typeof document !== 'undefined' ? document.documentElement : null;
        if (root?.dataset?.firstPaint === 'armed') {
            return (
                normalizeColor(root.style?.getPropertyValue('--solid-background')) || FALLBACK_COLOR
            );
        }
        const snapshot = readStoredSnapshot();
        if (snapshot) {
            return applySnapshot(snapshot, { armed: true });
        }
        return applyColor(readStoredColor(), { armed: true });
    }

    function applyFallbackColor(color) {
        const fallback = normalizeColor(color);
        if (!fallback || readStoredSnapshot() || normalizeColor(readStoredColor())) return;
        const root = document.documentElement;
        if (root.dataset.firstPaint === 'armed') {
            applyColor(fallback);
        } else {
            root.style.setProperty('--solid-background', fallback);
        }
    }

    function prefersReducedMotion() {
        try {
            return Boolean(
                typeof global.matchMedia === 'function' &&
                global.matchMedia('(prefers-reduced-motion: reduce)')?.matches
            );
        } catch {
            return false;
        }
    }

    function disarmFirstPaint() {
        if (typeof document === 'undefined') return;
        const root = document.documentElement;
        if (!root) return;

        // Clear html/body inline background-color — the CSS variable
        // --solid-background (already set to the correct value by applyColor)
        // takes over via body { background-color: var(--solid-background) },
        // so there is zero visual change.
        root.style.removeProperty('background-color');
        if (document.body) {
            document.body.style.removeProperty('background-color');
        }

        const overlay = document.getElementById('first-paint-overlay');
        if (!overlay) {
            // Pure-color mode — no overlay was created, done immediately.
            root.dataset.firstPaint = 'done';
            return;
        }

        // Enter 'disarming' phase — CSS still suppresses transitions inside
        // #background-wrapper so the wallpaper doesn't re-animate.
        root.dataset.firstPaint = 'disarming';

        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            try {
                overlay.remove();
            } catch {
                /* ignore */
            }
            root.dataset.firstPaint = 'done';
        };

        const transition = prefersReducedMotion()
            ? 'opacity 120ms ease-out'
            : 'opacity 220ms cubic-bezier(0.4, 0, 0.2, 1)';

        // Wait one frame so the browser applies the new data-first-paint
        // attribute (disarming) before starting the overlay fade-out.
        requestAnimationFrame(() => {
            overlay.style.transition = transition;
            overlay.style.opacity = '0';

            overlay.addEventListener(
                'transitionend',
                (e) => {
                    if (e.propertyName === 'opacity') cleanup();
                },
                { once: true }
            );

            // Safety net: ensure cleanup even if transitionend never fires
            // (e.g. prefers-reduced-motion, timing edge cases).
            setTimeout(cleanup, 320);
        });
    }

    function persistFirstPaintColor(color) {
        return writeStoredColor(color);
    }

    function persistFirstPaintSnapshot(snapshot) {
        return writeStoredSnapshot(snapshot);
    }

    function updateFirstPaintFilters(filters = {}) {
        const snapshot = readStoredSnapshot();
        if (!snapshot) return false;
        return writeStoredSnapshot({
            ...snapshot,
            ...(filters.blur !== undefined ? { blur: filters.blur } : {}),
            ...(filters.brightness !== undefined ? { brightness: filters.brightness } : {}),
            ...(filters.overlay !== undefined ? { overlay: filters.overlay } : {}),
            ts: Date.now()
        });
    }

    const api = {
        STORAGE_KEY,
        SNAPSHOT_STORAGE_KEY,
        FALLBACK_COLOR,
        normalizeColor,
        normalizeSnapshot,
        readStoredSnapshot,
        armFirstPaint,
        applyFallbackColor,
        disarmFirstPaint,
        persistFirstPaintColor,
        persistFirstPaintSnapshot,
        updateFirstPaintFilters
    };

    global[API_KEY] = api;
    api.armFirstPaint();
})(globalThis);
