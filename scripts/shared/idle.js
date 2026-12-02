/**
 * Runs non-essential work after the new tab has painted its wallpaper, in an idle period.
 * requestIdleCallback alone is not enough: the main thread is often idle while the wallpaper is
 * still decoding, i.e. before anything is on screen.
 */
const FIRST_PAINT_FALLBACK_MS = 2500;
const IDLE_TIMEOUT_MS = 2000;

let painted = false;
const waiting = [];

function flush() {
    if (painted) return;
    painted = true;
    for (const task of waiting.splice(0)) schedule(task);
}

function schedule(task) {
    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => task(), { timeout: IDLE_TIMEOUT_MS });
    } else {
        setTimeout(task, 0);
    }
}

if (typeof window !== 'undefined') {
    window.addEventListener(
        'background:applied',
        () => {
            // Two frames: the wallpaper frame has been presented, not just committed.
            requestAnimationFrame(() => requestAnimationFrame(flush));
        },
        { once: true }
    );
    setTimeout(flush, FIRST_PAINT_FALLBACK_MS);
}

export function afterFirstPaint(task) {
    if (painted) schedule(task);
    else waiting.push(task);
}
