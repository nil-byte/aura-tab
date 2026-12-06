import { API_CONFIG } from './types.js';
import { t } from '../../platform/i18n.js';
import { fetchAndReadWithTimeout, fetchWithRetry } from '../../shared/net.js';
import { browserServices } from '../../platform/browser-services.js';
import { resolveDisplayTargetWidth } from './controller-actions.js';

export { resolveDisplayTargetWidth };

const PIXABAY_PER_PAGE = 30;
const PIXABAY_RANDOM_PAGE_MAX = 3;
const PEXELS_PER_PAGE = 30;
const PEXELS_RANDOM_PAGE_MAX = 25;
const BING_ENDPOINT = 'https://www.bing.com/HPImageArchive.aspx';
const BING_DEFAULT_MARKET = 'en-US';

function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function normalizeQuery(query) {
    if (typeof query !== 'string') return '';
    const trimmed = query.trim();
    return trimmed.length > 0 ? trimmed : '';
}

function normalizeLocaleToMarket(locale) {
    if (typeof locale !== 'string') return '';
    const normalized = locale.trim().replace(/_/g, '-');
    if (!normalized) return '';

    const parts = normalized.split('-').filter(Boolean);
    const language = String(parts[0] || '').toLowerCase();
    if (!/^[a-z]{2,3}$/.test(language)) return '';

    const region = parts.find((part, index) => index > 0 && /^[a-z]{2}$/i.test(part));
    if (!region) return '';

    return `${language}-${region.toUpperCase()}`;
}

function resolveBingMarket() {
    const uiLanguage = browserServices.i18n.getUILanguage() || '';
    const navigatorLanguage =
        typeof navigator !== 'undefined' && typeof navigator.language === 'string'
            ? navigator.language
            : '';

    return (
        normalizeLocaleToMarket(uiLanguage) ||
        normalizeLocaleToMarket(navigatorLanguage) ||
        BING_DEFAULT_MARKET
    );
}

function appendImageParams(baseUrl, params) {
    if (!baseUrl || typeof baseUrl !== 'string') return baseUrl;

    try {
        const u = new URL(baseUrl);
        for (const [key, value] of Object.entries(params || {})) {
            if (value === undefined || value === null || value === '') continue;
            u.searchParams.set(key, String(value));
        }
        return u.toString();
    } catch {
        const serialized = new URLSearchParams(
            Object.entries(params || {})
                .filter(([, value]) => value !== undefined && value !== null && value !== '')
                .map(([key, value]) => [key, String(value)])
        ).toString();
        if (!serialized) return baseUrl;
        return `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${serialized}`;
    }
}

function buildDetailedApiError(response, source) {
    const fallback = t('bgApiRequestFailed', { source, status: response.status });
    if (!response.detail) return fallback;
    const compact = response.detail.replace(/\s+/g, ' ').slice(0, 180);
    return `${source} API request failed: ${response.status} (${compact})`;
}

async function fetchWithProviderRetry(
    url,
    options = {},
    readErrorDetail = (response) => response.status === 403 && !hasExhaustedRateLimit(response)
) {
    try {
        return await fetchWithRetry(url, options, {
            timeoutMs: API_CONFIG.timeout,
            retryCount: API_CONFIG.retryCount,
            retryDelayMs: API_CONFIG.retryDelay,
            fetchAttempt: (endpoint, request, timeout) =>
                fetchAndReadWithTimeout(endpoint, request, timeout, async (response) => {
                    const { status, ok, headers } = response;
                    if (ok) return { status, ok, headers, data: await response.json() };
                    if (status < 500 && readErrorDetail(response)) {
                        return { status, ok, headers, detail: (await response.text()).trim() };
                    }
                    void response.body?.cancel().catch(() => {});
                    return { status, ok, headers };
                })
        });
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new Error(t('bgRequestTimeout'), { cause: error });
        }
        throw error;
    }
}

function getHeaderValue(response, key) {
    if (!response?.headers?.get) return '';
    return response.headers.get(key) || response.headers.get(key.toLowerCase()) || '';
}

function hasExhaustedRateLimit(response) {
    const remaining = Number.parseInt(getHeaderValue(response, 'X-Ratelimit-Remaining'), 10);
    return Number.isFinite(remaining) && remaining <= 0;
}

function isRateLimitDetail(text) {
    if (!text || typeof text !== 'string') return false;
    const normalized = text.toLowerCase();
    return (
        normalized.includes('rate limit') ||
        normalized.includes('too many requests') ||
        normalized.includes('quota exceeded') ||
        normalized.includes('limit exceeded')
    );
}

function isAuthFailureDetail(text) {
    if (!text || typeof text !== 'string') return false;
    const normalized = text.toLowerCase();
    return (
        normalized.includes('invalid access key') ||
        normalized.includes('invalid api key') ||
        normalized.includes('invalid token') ||
        normalized.includes('access token is invalid') ||
        normalized.includes('unauthorized')
    );
}

function handleApiError(response, source, { treatForbiddenAsInvalid = true } = {}) {
    if (response.status === 401) {
        throw new Error(t('bgApiKeyInvalidWithSource', { source }));
    }

    if (response.status === 429) {
        throw new Error(t('bgApiRateLimitWithSource', { source }));
    }

    if (response.status === 403) {
        if (hasExhaustedRateLimit(response)) {
            throw new Error(t('bgApiRateLimitWithSource', { source }));
        }

        const { detail } = response;
        if (isRateLimitDetail(detail)) {
            throw new Error(t('bgApiRateLimitWithSource', { source }));
        }
        if (isAuthFailureDetail(detail)) {
            throw new Error(t('bgApiKeyInvalidWithSource', { source }));
        }

        if (treatForbiddenAsInvalid) {
            throw new Error(t('bgApiKeyInvalidWithSource', { source }));
        }
        throw new Error(t('bgApiRequestFailed', { source, status: response.status }));
    }

    if (!response.ok) {
        throw new Error(t('bgApiRequestFailed', { source, status: response.status }));
    }
}

function validateApiKey(apiKey, source) {
    if (!apiKey || typeof apiKey !== 'string') {
        throw new Error(t('bgApiKeyRequiredWithSource', { source }));
    }
    if (apiKey.trim().length < 10) {
        throw new Error(t('bgApiKeyFormatInvalid', { source }));
    }
}

function pickRandomItem(items) {
    if (!Array.isArray(items) || items.length === 0) return null;
    return items[Math.floor(Math.random() * items.length)] || null;
}

function sampleRandomItems(items, count = 1) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const targetCount = Math.max(1, Math.min(items.length, Math.floor(count) || 1));
    if (targetCount === 1) {
        const picked = pickRandomItem(items);
        return picked ? [picked] : [];
    }
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, targetCount);
}

function buildUnsplashUrls(photo, options = {}) {
    const baseUrl = photo?.urls?.raw || photo?.urls?.full;

    if (!baseUrl) {
        return {
            full: photo?.urls?.full,
            small: photo?.urls?.regular || photo?.urls?.small
        };
    }

    const targetWidth = resolveDisplayTargetWidth(options?.targetWidth);

    return {
        full: appendImageParams(baseUrl, {
            w: targetWidth,
            fit: 'max',
            auto: 'format',
            fm: 'webp',
            q: '82'
        }),
        small: appendImageParams(baseUrl, {
            w: 1280,
            auto: 'format',
            q: '72',
            fm: 'webp'
        })
    };
}

function mapUnsplashPhoto(data, options = {}) {
    if (!data || !data.urls) return null;
    const urls = buildUnsplashUrls(data, options);
    const downloadUrl = data.urls.raw || data.urls.full;

    return {
        format: 'image',
        id: data.id || `unsplash-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        urls,
        downloadUrl,
        downloadLocation: data.links?.download_location || undefined,
        username: data.user?.name,
        page: data.links?.html,
        color: data.color,
        width: Number.isFinite(data.width) ? data.width : undefined,
        height: Number.isFinite(data.height) ? data.height : undefined
    };
}

function buildPexelsUrls(photo, options = {}) {
    const baseUrl =
        photo?.src?.original || photo?.src?.large2x || photo?.src?.large || photo?.src?.landscape;

    if (!baseUrl) {
        return {
            full: photo?.src?.large2x || photo?.src?.large || photo?.src?.landscape,
            small: photo?.src?.landscape || photo?.src?.medium
        };
    }

    const targetWidth = resolveDisplayTargetWidth(options?.targetWidth);

    return {
        full: appendImageParams(baseUrl, {
            w: targetWidth,
            fit: 'max',
            auto: 'compress',
            cs: 'tinysrgb',
            fm: 'webp',
            q: '82'
        }),
        small: appendImageParams(baseUrl, {
            w: 1280,
            auto: 'compress',
            cs: 'tinysrgb',
            fm: 'webp'
        })
    };
}

export const unsplashProvider = {
    name: 'Unsplash',
    requiresApiKey: true,

    async fetchRandom(apiKey, query, options = {}) {
        const items = await this.fetchBatch(apiKey, 1, query, options);
        if (!items[0]) {
            throw new Error(t('bgApiDataError', { source: 'Unsplash' }));
        }
        return items[0];
    },

    async fetchBatch(apiKey, count = 3, query = '', options = {}) {
        validateApiKey(apiKey, 'Unsplash');

        const normalizedQuery = normalizeQuery(query);
        const clampedCount = Math.max(1, Math.min(5, Math.floor(count) || 1));
        const params = new URLSearchParams({
            content_filter: 'high'
        });
        if (clampedCount > 1) {
            params.set('count', String(clampedCount));
        }
        if (normalizedQuery) {
            params.set('query', normalizedQuery);
        }

        const response = await fetchWithProviderRetry(
            `https://api.unsplash.com/photos/random?${params}`,
            { headers: { Authorization: `Client-ID ${apiKey.trim()}` } }
        );

        handleApiError(response, 'Unsplash', { treatForbiddenAsInvalid: false });

        const { data } = response;
        const list = Array.isArray(data) ? data : [data];
        const mapped = list.map((item) => mapUnsplashPhoto(item, options)).filter(Boolean);

        if (mapped.length === 0) {
            throw new Error(t('bgApiDataError', { source: 'Unsplash' }));
        }

        return mapped;
    }
};

function mapPixabayHit(randomImage) {
    if (!randomImage) return null;
    const fullUrl =
        randomImage.fullHDURL ||
        randomImage.largeImageURL ||
        randomImage.webformatURL ||
        randomImage.previewURL;
    const smallUrl = randomImage.webformatURL || randomImage.previewURL || fullUrl;

    if (!fullUrl || !smallUrl) return null;

    return {
        format: 'image',
        id: String(
            randomImage.id || `pixabay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
        ),
        urls: {
            full: fullUrl,
            small: smallUrl
        },
        downloadUrl: randomImage.imageURL || fullUrl,
        username: randomImage.user,
        page: randomImage.pageURL,
        width: Number.isFinite(randomImage.imageWidth) ? randomImage.imageWidth : undefined,
        height: Number.isFinite(randomImage.imageHeight) ? randomImage.imageHeight : undefined
    };
}

export const pixabayProvider = {
    name: 'Pixabay',
    requiresApiKey: true,

    async fetchRandom(apiKey, query) {
        const items = await this.fetchBatch(apiKey, 1, query);
        if (!items[0]) {
            throw new Error(t('bgApiDataError', { source: 'Pixabay' }));
        }
        return items[0];
    },

    async fetchBatch(apiKey, count = 3, query = '') {
        validateApiKey(apiKey, 'Pixabay');

        const normalizedQuery = normalizeQuery(query);
        const initialPage = normalizedQuery ? 1 : randomInt(1, PIXABAY_RANDOM_PAGE_MAX);
        const params = new URLSearchParams({
            key: apiKey.trim(),
            page: String(initialPage),
            per_page: String(PIXABAY_PER_PAGE),
            image_type: 'photo',
            safesearch: 'true',
            lang: 'en'
        });
        if (normalizedQuery) {
            params.set('q', normalizedQuery);
        }

        const requestPage = () =>
            fetchWithProviderRetry(`https://pixabay.com/api/?${params}`, {}, (response) => {
                if (response.status === 403) return !hasExhaustedRateLimit(response);
                if (response.status === 400 && params.get('page') !== '1') return false;
                return response.status !== 401 && response.status !== 429;
            });
        let response = await requestPage();

        // Some requests return 400 on high page numbers (e.g., page exceeds available window), fallback to first page.
        if (response.status === 400 && initialPage !== 1) {
            params.set('page', '1');
            response = await requestPage();
        }

        if (response.status === 401 || response.status === 403 || response.status === 429) {
            handleApiError(response, 'Pixabay');
        }
        if (!response.ok) {
            throw new Error(buildDetailedApiError(response, 'Pixabay'));
        }

        const { data } = response;

        if (!data.hits || data.hits.length === 0) {
            throw new Error(t('bgNoResults'));
        }

        const sampled = sampleRandomItems(data.hits, count);
        const mapped = sampled.map(mapPixabayHit).filter(Boolean);

        if (mapped.length === 0) {
            throw new Error(t('bgApiDataError', { source: 'Pixabay' }));
        }

        return mapped;
    }
};

async function fetchPexelsCuratedPhotos(apiKey, page, perPage) {
    const params = new URLSearchParams({
        page: String(page),
        per_page: String(perPage)
    });

    const response = await fetchWithProviderRetry(`https://api.pexels.com/v1/curated?${params}`, {
        headers: { Authorization: apiKey.trim() }
    });

    handleApiError(response, 'Pexels');

    const { data } = response;
    return Array.isArray(data?.photos) ? data.photos : [];
}

async function fetchPexelsSearchPhotos(apiKey, query, page, perPage) {
    const params = new URLSearchParams({
        query,
        page: String(page),
        per_page: String(perPage),
        locale: 'en-US'
    });

    const response = await fetchWithProviderRetry(`https://api.pexels.com/v1/search?${params}`, {
        headers: { Authorization: apiKey.trim() }
    });

    handleApiError(response, 'Pexels');

    const { data } = response;
    return Array.isArray(data?.photos) ? data.photos : [];
}

function mapPexelsPhoto(randomPhoto, options = {}) {
    if (!randomPhoto) return null;
    const urls = buildPexelsUrls(randomPhoto, options);
    const originalUrl = randomPhoto?.src?.original || urls.full;

    return {
        format: 'image',
        id: String(
            randomPhoto.id || `pexels-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
        ),
        urls,
        downloadUrl: originalUrl,
        username: randomPhoto.photographer,
        page: randomPhoto.url,
        color: randomPhoto.avg_color,
        width: Number.isFinite(randomPhoto.width) ? randomPhoto.width : undefined,
        height: Number.isFinite(randomPhoto.height) ? randomPhoto.height : undefined
    };
}

export const pexelsProvider = {
    name: 'Pexels',
    requiresApiKey: true,

    async fetchRandom(apiKey, query, options = {}) {
        const items = await this.fetchBatch(apiKey, 1, query, options);
        if (!items[0]) {
            throw new Error(t('bgNoResults'));
        }
        return items[0];
    },

    async fetchBatch(apiKey, count = 3, query = '', options = {}) {
        validateApiKey(apiKey, 'Pexels');

        const normalizedQuery = normalizeQuery(query);
        const randomPage = randomInt(1, PEXELS_RANDOM_PAGE_MAX);
        const perPage = PEXELS_PER_PAGE;

        let photos = normalizedQuery
            ? await fetchPexelsSearchPhotos(apiKey, normalizedQuery, randomPage, perPage)
            : await fetchPexelsCuratedPhotos(apiKey, randomPage, perPage);

        if (normalizedQuery && photos.length === 0 && randomPage !== 1) {
            photos = await fetchPexelsSearchPhotos(apiKey, normalizedQuery, 1, perPage);
        }

        if (!photos || photos.length === 0) {
            throw new Error(t('bgNoResults'));
        }

        const sampled = sampleRandomItems(photos, count);
        const mapped = sampled.map((photo) => mapPexelsPhoto(photo, options)).filter(Boolean);
        if (mapped.length === 0) {
            throw new Error(t('bgNoResults'));
        }

        return mapped;
    }
};

function buildBingUrls(image, options = {}) {
    const urlPath = typeof image?.url === 'string' ? image.url : '';
    const urlBase = typeof image?.urlbase === 'string' ? image.urlbase : '';

    if (urlBase) {
        const queryJoiner = urlBase.includes('?') ? '&' : '?';
        const uhdUrl = `https://www.bing.com${urlBase}_UHD.jpg${queryJoiner}rf=LaDigue_UHD.jpg&pid=hp`;
        const fhdUrl = `https://www.bing.com${urlBase}_1920x1080.jpg${queryJoiner}rf=LaDigue_1920x1080.jpg&pid=hp`;
        const smallUrl = `https://www.bing.com${urlBase}_1366x768.jpg${queryJoiner}rf=LaDigue_1366x768.jpg&pid=hp`;
        const targetWidth = resolveDisplayTargetWidth(options?.targetWidth);
        return {
            full: targetWidth <= 1920 ? fhdUrl : uhdUrl,
            small: smallUrl,
            downloadUrl: uhdUrl
        };
    }

    const full = urlPath ? `https://www.bing.com${urlPath}` : '';
    return { full, small: full, downloadUrl: full };
}

export const bingProvider = {
    name: 'Bing',
    requiresApiKey: false,

    async fetchRandom(_apiKey, _query, options = {}) {
        const market = resolveBingMarket();
        const params = new URLSearchParams({
            format: 'js',
            idx: '0',
            n: '1',
            mkt: market
        });

        const response = await fetchWithProviderRetry(
            `${BING_ENDPOINT}?${params}`,
            {},
            () => false
        );
        if (!response.ok) {
            throw new Error(t('bgApiRequestFailed', { source: 'Bing', status: response.status }));
        }

        const { data } = response;
        const image = Array.isArray(data?.images) ? data.images[0] : null;
        if (!image) {
            throw new Error(t('bgNoResults'));
        }

        const urls = buildBingUrls(image, options);
        if (!urls.full || !urls.small) {
            throw new Error(t('bgApiDataError', { source: 'Bing' }));
        }

        const startDate = String(image.startdate || '').trim();
        return {
            format: 'image',
            id: `bing-${startDate || Date.now()}-${market.toLowerCase()}`,
            urls: {
                full: urls.full,
                small: urls.small
            },
            downloadUrl: urls.downloadUrl || urls.full,
            username: image.copyright || 'Bing',
            page: 'https://www.bing.com',
            color: image?.dominantColor || undefined
        };
    },

    async fetchBatch(apiKey, _count = 1, query = '', options = {}) {
        const item = await this.fetchRandom(apiKey, query, options);
        return item ? [item] : [];
    }
};

export function getProvider(type) {
    switch (type) {
        case 'unsplash':
            return unsplashProvider;
        case 'pixabay':
            return pixabayProvider;
        case 'pexels':
            return pexelsProvider;
        case 'bing':
            return bingProvider;
        default:
            return null;
    }
}
