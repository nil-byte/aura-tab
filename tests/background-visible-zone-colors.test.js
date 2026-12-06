import { afterEach, expect, it, vi } from 'vitest';
import { backgroundApplyMethods } from '../scripts/domains/backgrounds/background-apply.js';
import { getZoneColors } from '../scripts/domains/backgrounds/smart-crop.js';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute('style');
    delete document.documentElement.dataset.topTone;
    delete document.documentElement.dataset.clockTone;
    delete document.documentElement.dataset.bottomTone;
});

// A portrait with a white upper half and a dark lower half.
function bandedPortrait() {
    const image = { naturalWidth: 400, naturalHeight: 800 };
    let top = 0;
    let height = image.naturalHeight;
    const drawImage = vi.fn((...args) => {
        if (args.length === 9) {
            top = args[2];
            height = args[4];
        }
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage,
        getImageData() {
            const pixels = new Uint8ClampedArray(12 * 12 * 4);
            for (let y = 0; y < 12; y++) {
                const value = top + ((y + 0.5) / 12) * height < 400 ? 255 : 16;
                pixels.fill(value, y * 48, (y + 1) * 48);
            }
            return { data: pixels };
        }
    });
    return { image, drawImage };
}

it.each([
    ['50% 0%', 0, '#ffffff'],
    [undefined, 300, '#888888'],
    ['50% 100%', 600, '#101010']
])('samples the visible cover rectangle at %s', (position, y, color) => {
    const { image, drawImage } = bandedPortrait();
    const actual = getZoneColors(image, { size: 'cover', position, width: 800, height: 400 });
    expect(actual).toEqual({
        top: y === 300 ? '#ffffff' : color,
        center: color,
        bottom: y === 300 ? '#101010' : color,
        overall: color
    });
    expect(drawImage).toHaveBeenCalledWith(image, 0, y, 400, 200, 0, 0, 12, 12);
});

it.each([
    undefined,
    { size: 'contain', position: '50% 100%', width: 800, height: 400 },
    { size: 'cover', position: '50% 100%', width: 0, height: 0 }
])(
    'keeps full-image sampling for default, non-cover, or unmeasurable geometry (%j)',
    (geometry) => {
        const { image, drawImage } = bandedPortrait();
        expect(getZoneColors(image, geometry)).toEqual({
            top: '#ffffff',
            center: '#888888',
            bottom: '#101010',
            overall: '#888888'
        });
        expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 12, 12);
    }
);

it.each(['decoded primary', 'already decoded primary'])(
    'uses the layer geometry when mounting a %s',
    async (path) => {
        const { image } = bandedPortrait();
        class LoadedImage {
            complete = true;
            naturalWidth = image.naturalWidth;
            naturalHeight = image.naturalHeight;

            set src(_url) {
                queueMicrotask(() => this.onload?.());
            }
        }
        vi.stubGlobal('Image', LoadedImage);
        const commit = vi.fn();
        const system = {
            ...backgroundApplyMethods,
            settings: { type: 'files' },
            mediaContainer: { clientWidth: 800, clientHeight: 400 },
            _commitBackgroundLayer: commit
        };
        const url = 'data:image/png;base64,fixture';
        const background = {
            urls: { full: url, small: url },
            position: { size: 'cover', x: '50%', y: '100%' }
        };
        const options =
            path === 'already decoded primary'
                ? { predecodedUrl: url, predecodedImg: new LoadedImage() }
                : { renderMode: 'single-stage' };

        await system._applyBackgroundInternal(background, options);

        expect(commit).toHaveBeenCalledOnce();
        expect(commit.mock.calls[0][0].style.backgroundPosition).toBe('50% 100%');
        expect(commit.mock.calls[0][4]).toEqual({
            top: '#101010',
            center: '#101010',
            bottom: '#101010',
            overall: '#101010'
        });
    }
);

it('publishes tones from the displayed cover position when a mounted layer supplies the image', () => {
    const { image } = bandedPortrait();
    const element = document.createElement('div');
    element.style.backgroundSize = 'cover';
    element.style.backgroundPosition = '50% 100%';
    Object.defineProperties(element, {
        clientWidth: { value: 800 },
        clientHeight: { value: 400 }
    });
    const listener = vi.fn();
    window.addEventListener('background:applied', listener);
    try {
        backgroundApplyMethods._emitBackgroundApplied.call({}, { element, sourceImg: image });
        expect(listener).toHaveBeenCalledOnce();
        expect(listener.mock.calls[0][0].detail.zones.top).toBe('#101010');
        expect(document.documentElement.dataset.topTone).toBe('dark');
    } finally {
        window.removeEventListener('background:applied', listener);
    }
});
