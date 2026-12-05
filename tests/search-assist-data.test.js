import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SearchAssist } from '../scripts/domains/search-assist.js';
import { browserServices } from '../scripts/platform/browser-services.js';
import { EventListenerManager } from '../scripts/platform/lifecycle.js';

const template = new DOMParser().parseFromString(readFileSync('newtab.html', 'utf8'), 'text/html');
let events;
let assist;
let input;

function mount(search, options = {}) {
    const container = template.querySelector('#searchContainer').cloneNode(true);
    document.body.replaceChildren(container);
    container.classList.add('show');
    container.removeAttribute('inert');
    input = container.querySelector('#searchInput');
    events = new EventListenerManager();
    assist = new SearchAssist({ container, input, events, search, ...options });
}

async function type(value) {
    edit(value);
    await vi.runAllTimersAsync();
}

function edit(value) {
    input.value = value;
    input.dispatchEvent(new Event('input'));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    assist?.destroy();
    events?.destroy();
    assist = null;
    events = null;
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
        'contact user@example.test',
        'open (https://example.test/private)',
        'find 192.168.1.5',
        'try [2001:db8::1] again',
        'visit router.internal',
        'check localhost:3000',
        'open /tmp/example',
        String.raw`open C:\work\notes`,
        '打开：https://example.test/private',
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
    await expect(browserServices.search.suggest('contact user@example.test')).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
});

it('requests a single Han character and keeps the word boundary when typing another word', async () => {
    const fetch = vi.fn(async (url) => {
        const q = url.searchParams.get('q');
        return Response.json([q, [q.trim(), `${q}候选`]]);
    });
    vi.stubGlobal('fetch', fetch);
    mount(browserServices.search);
    assist.setOnline(true);
    for (const q of ['天', 'm', 'mac', 'mac screenshot', 'mac screenshot ', 'mac screenshot s']) {
        await type(q);
        expect(fetch.mock.lastCall?.[0].searchParams.get('q')).toBe(q);
        expect(assist.list.children).toHaveLength(1);
        expect(assist.list.textContent).toBe(`${q}候选`);
    }
    await type('   ');
    expect(fetch).toHaveBeenCalledTimes(6);
});

it('classifies the full draft and never truncates in the middle of a surrogate pair', async () => {
    const fetch = vi.fn(async (url) => Response.json([url.searchParams.get('q'), []]));
    vi.stubGlobal('fetch', fetch);
    mount(browserServices.search);
    assist.setOnline(true);
    const prefix = 'a'.repeat(199);
    await type(prefix + '🌦 forecast');
    expect(fetch.mock.lastCall?.[0].searchParams.get('q')).toBe(prefix);
    await type(prefix + ' weather https://example.test/private');
    expect(fetch).toHaveBeenCalledTimes(1);
});

it('only replays input from this focused search session when saved consent loads', async () => {
    const suggest = vi.fn(async () => ['first result']);
    mount({ suggestionsAvailable: true, suggest }, { awaitingOnlineConsent: true });
    input.focus();
    await type('first query');
    expect(suggest).not.toHaveBeenCalled();
    assist.finishOnlineInitialization(true);
    await vi.runAllTimersAsync();
    expect(suggest).toHaveBeenCalledExactlyOnceWith('first query', expect.any(AbortSignal), 'duckduckgo');
    expect(assist.list.textContent).toBe('first result');
});

it('does not replay an early draft after Escape or after the user enables suggestions', async () => {
    const suggest = vi.fn(async () => ['result']);
    mount({ suggestionsAvailable: true, suggest }, { awaitingOnlineConsent: true });
    input.focus();
    await type('early query');
    assist.handleKey(new KeyboardEvent('keydown', { key: 'Escape' }));
    assist.finishOnlineInitialization(true);
    await vi.runAllTimersAsync();
    expect(suggest).not.toHaveBeenCalled();
    assist.setOnline(false);
    await type('an existing draft');
    assist.setOnline(true);
    input.click();
    await vi.runAllTimersAsync();
    expect(suggest).not.toHaveBeenCalled();
    await type('fresh query');
    expect(suggest).toHaveBeenCalledTimes(1);
});

it('reopens eligible drafts on deliberate interaction, but not an Escape-dismissed draft on click', async () => {
    const suggest = vi.fn(async () => ['apple pie']);
    mount({ historyAvailable: true, suggestionsAvailable: true, suggest });
    assist.setOnline(true);
    input.focus();
    await type('apple');
    assist.historyButton.focus();
    expect(document.activeElement).toBe(assist.historyButton);
    expect(assist.panel.hidden).toBe(true);
    input.focus();
    input.click();
    input.click();
    await vi.runAllTimersAsync();
    expect(suggest).toHaveBeenCalledTimes(2);
    expect(assist.panel.hidden).toBe(false);
    assist.handleKey(new KeyboardEvent('keydown', { key: 'Escape' }));
    input.click();
    await vi.runAllTimersAsync();
    expect(suggest).toHaveBeenCalledTimes(2);
    assist.handleKey(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    await vi.runAllTimersAsync();
    expect(suggest).toHaveBeenCalledTimes(3);
    expect(assist.panel.hidden).toBe(false);
});

it('separates no results, invalid or mismatched responses, network failures, timeouts and cancellation', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const suggest = (signal) => browserServices.search.suggest('weather ', signal);
    fetch.mockResolvedValueOnce(Response.json(['weather ', []]));
    await expect(suggest()).resolves.toEqual([]);
    fetch.mockResolvedValueOnce(Response.json(['wrong query', ['not for this draft']]));
    await expect(suggest()).rejects.toMatchObject({ code: 'invalid-response' });
    fetch.mockResolvedValueOnce(new Response('invalid JSON'));
    await expect(suggest()).rejects.toMatchObject({ code: 'invalid-response' });
    fetch.mockResolvedValueOnce(new Response('', { status: 429 }));
    await expect(suggest()).rejects.toMatchObject({ code: 'http-error' });
    fetch.mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('offline'));
    await expect(suggest()).rejects.toMatchObject({ code: 'network-error' });
    fetch.mockImplementation((_url, { signal }) => {
        return new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        );
    });
    const expired = expect(suggest()).rejects.toMatchObject({ code: 'timeout' });
    await vi.runAllTimersAsync();
    await expired;
    const controller = new AbortController();
    const canceled = expect(suggest(controller.signal)).rejects.toMatchObject({ code: 'aborted' });
    controller.abort();
    await canceled;
});

it('uses the same DuckDuckGo provider over its alternate host after the main host times out', async () => {
    const hostnames = [];
    const fetch = vi.fn((url, { signal }) => {
        hostnames.push(url.hostname);
        if (url.hostname === 'duckduckgo.com') {
            return new Promise((_resolve, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            );
        }
        const query = url.searchParams.get('q');
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(Response.json([query, ['天气预报查询']])), 1500);
            signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(signal.reason);
            }, { once: true });
        });
    });
    vi.stubGlobal('fetch', fetch);
    const output = browserServices.search.suggest('天').catch((error) => error);
    await vi.runAllTimersAsync();
    expect(await output).toEqual(['天气预报查询']);
    expect(hostnames).toEqual(['duckduckgo.com', 'ac.duckduckgo.com']);
    const next = browserServices.search.suggest('天气').catch((error) => error);
    await vi.runAllTimersAsync();
    expect(await next).toEqual(['天气预报查询']);
    expect(hostnames.at(-1)).toBe('ac.duckduckgo.com');
});

it('only sends Google a query when Google is explicitly selected', async () => {
    const fetch = vi.fn(async (url) =>
        Response.json([url.searchParams.get('q'), ['天气预报查询']])
    );
    vi.stubGlobal('fetch', fetch);
    mount(browserServices.search);
    assist.setOnline(true);
    await type('天');
    expect(fetch.mock.lastCall[0].hostname).toMatch(/^(?:ac\.)?duckduckgo\.com$/);
    assist.setOnline('google');
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(1);
    await type('天气');
    expect(fetch.mock.lastCall[0].hostname).toBe('suggestqueries.google.com');
    expect(assist.list.textContent).toContain('天气预报查询');
    await type('contact user@example.test');
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockRejectedValueOnce(new TypeError('Google connection lost'));
    await type('另一个搜索');
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.lastCall[0].hostname).toBe('suggestqueries.google.com');
    expect(assist.status.textContent).toContain('searchAssistUnavailable');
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

it('keeps the panel open with the typed query if the provider rejects the next lookup', async () => {
    const suggest = vi.fn().mockResolvedValueOnce(['apple pie']).mockRejectedValueOnce(new Error());
    mount({ suggestionsAvailable: true, suggest });
    assist.setOnline(true);
    await type('apple');
    expect(assist.list.textContent).toContain('apple pie');
    expect(assist.lastSuggestionOutcome).toBe('results');
    await type('orange');
    expect(assist.panel.hidden).toBe(false);
    expect(assist.lastSuggestionOutcome).toBe('unexpected-error');
    expect(assist.list.textContent).toBe('orange');
    expect(assist.list.hasAttribute('aria-busy')).toBe(false);
});

it('does not collapse while typing, committing IME text, or moving through pending and empty results', async () => {
    const suggest = vi.fn().mockResolvedValueOnce(['apple pie']).mockResolvedValueOnce([]);
    suggest.mockResolvedValueOnce(['苹果食谱']);
    mount({ suggestionsAvailable: true, suggest });
    input.focus();
    assist.setOnline(true);
    edit('apple');
    expect(assist.panel.hidden).toBe(false);
    await vi.runAllTimersAsync();
    expect(assist.list.textContent).toBe('apple pie');

    edit('apple recipe');
    expect(assist.panel.hidden).toBe(false);
    expect(assist.list.getAttribute('aria-busy')).toBe('true');
    await vi.runAllTimersAsync();
    expect(assist.panel.hidden).toBe(false);
    expect(assist.list.textContent).toBe('apple recipe');

    input.dispatchEvent(new CompositionEvent('compositionstart'));
    edit('pingguo');
    expect(assist.panel.hidden).toBe(false);
    expect(suggest).toHaveBeenCalledTimes(2);
    input.value = '苹果';
    input.dispatchEvent(new CompositionEvent('compositionend'));
    await vi.runAllTimersAsync();
    expect(assist.list.textContent).toBe('苹果食谱');
    expect(assist.panel.hidden).toBe(false);

    await type('contact user@example.test');
    expect(suggest).toHaveBeenCalledTimes(3);
    expect(assist.list.textContent).toBe('contact user@example.test');
    expect(assist.panel.hidden).toBe(false);
    await type('');
    expect(assist.panel.hidden).toBe(true);
    await type('apple');
    expect(assist.panel.hidden).toBe(false);
    input.blur();
    expect(assist.panel.hidden).toBe(true);
});
