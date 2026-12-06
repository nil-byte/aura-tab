import { browserServices } from '../../platform/browser-services.js';
export function normalizeLocaleForChangelog(code) {
    const s = String(code || 'en')
        .toLowerCase()
        .replace('-', '_');
    if (s.startsWith('zh')) {
        if (s.includes('tw')) return 'zh_TW';
        return 'zh_CN';
    }
    return s.split('_')[0] || 'en';
}

let changelogCache = null;
let inFlightLoad = null;

export async function loadChangelogData() {
    if (changelogCache) return changelogCache;
    if (!inFlightLoad) {
        inFlightLoad = Promise.resolve()
            .then(async () => {
                const url = browserServices.runtime.getUrl('assets/changelog.json');
                const response = await fetch(url);
                if (!response.ok) return {};
                const data = await response.json();
                if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
                changelogCache = data;
                return data;
            })
            .catch(() => ({}))
            .finally(() => {
                inFlightLoad = null;
            });
    }
    return inFlightLoad;
}

export function pickChangelogItems(data, version, locale) {
    const entry = (data && data[version]) || null;
    if (!entry) return { items: [], moreUrl: '' };
    const items = entry[locale] || entry.en || [];
    const moreUrl = entry.moreUrl || '';
    return { items, moreUrl };
}
