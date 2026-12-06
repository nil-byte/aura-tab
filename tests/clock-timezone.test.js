import { expect, it, vi } from 'vitest';
import { setStorageData } from './setup.js';

it('keeps the time and date on the same local day after a system time zone change', async () => {
    vi.useFakeTimers();
    const previousTZ = process.env.TZ;
    let state;
    try {
        process.env.TZ = 'Asia/Shanghai';
        vi.setSystemTime(new Date('2026-12-06T01:00:00Z'));
        setStorageData({ clockFormat: '24', dateFormat: 'en', showSeconds: true }, 'sync');
        document.body.innerHTML = '<div id="clock"></div><div id="date"></div>';
        const clock = document.getElementById('clock');
        const date = document.getElementById('date');
        const { initClock } = await import('../scripts/domains/clock.js');
        state = await initClock();
        expect(clock.textContent).toBe('9:00:00');
        expect(date.textContent).toBe('Sunday, December 06');

        process.env.TZ = 'America/Los_Angeles';
        await vi.advanceTimersByTimeAsync(1000);
        expect(clock.textContent).toBe('17:00:01');
        expect(date.textContent).toBe('Saturday, December 05');
    } finally {
        state?.destroy();
        if (previousTZ === undefined) delete process.env.TZ;
        else process.env.TZ = previousTZ;
        vi.useRealTimers();
    }
});
