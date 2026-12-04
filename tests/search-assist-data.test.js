import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SearchAssist } from '../scripts/domains/search-assist.js';
import { browserServices } from '../scripts/platform/browser-services.js';
import { EventListenerManager } from '../scripts/platform/lifecycle.js';

const template = new DOMParser().parseFromString(readFileSync('newtab.html', 'utf8'), 'text/html');
let events;
let assist;
let input;

function mount(search) {
    const container = template.querySelector('#searchContainer').cloneNode(true);
    document.body.replaceChildren(container);
    container.classList.add('show');
    container.removeAttribute('inert');
    input = container.querySelector('#searchInput');
    events = new EventListenerManager();
    assist = new SearchAssist({ container, input, events, search });
}

async function type(value) {
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await vi.runAllTimersAsync();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    assist.destroy();
    events.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.replaceChildren();
});

it('keeps address and file path input local while ordinary queries reach the suggestion provider', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify([{ phrase: '中文 搜索' }])));
    vi.stubGlobal('fetch', fetch);
    mount(browserServices.search);
    assist.setOnline(true);
    for (const address of [
        '例子。测试/资料',
        'example．test/docs',
        'example｡test/docs',
        'example.c',
        '/Users/alex/Documents',
        String.raw`\\fileserver\team`
    ]) {
        await type(address);
        expect(fetch, address).not.toHaveBeenCalled();
    }
    await type('中文 3.14');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(url.origin).toBe('https://duckduckgo.com');
    expect(url.searchParams.get('q')).toBe('中文 3.14');
    expect(options.credentials).toBe('omit');
    expect(assist.list.textContent).toContain('中文 搜索');
});

it('distinguishes history destinations with matching titles across ports and hash routes', async () => {
    const destinations = [
        'https://example.test:8443/app#/inbox',
        'https://example.test:9443/app#/archive'
    ];
    mount({
        historyAvailable: true,
        hasHistoryAccess: async () => true,
        findHistory: async () => destinations.map((url) => ({ title: 'Dashboard', url }))
    });
    assist.historyButton.click();
    await vi.runAllTimersAsync();
    const details = assist.list.querySelectorAll('.search-assist-row-detail');
    expect(Array.from(details, (detail) => detail.textContent)).toEqual([
        'example.test:8443/app#/inbox',
        'example.test:9443/app#/archive'
    ]);
});

it('removes stale suggestions if the provider rejects the next lookup', async () => {
    const suggest = vi.fn().mockResolvedValueOnce(['apple pie']).mockRejectedValueOnce(new Error());
    mount({ suggestionsAvailable: true, suggest });
    assist.setOnline(true);
    await type('apple');
    expect(assist.list.textContent).toContain('apple pie');
    await type('orange');
    expect(assist.panel.hidden).toBe(true);
    expect(assist.list.children).toHaveLength(0);
    expect(assist.list.hasAttribute('aria-busy')).toBe(false);
});
