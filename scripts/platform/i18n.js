import { browserServices } from './browser-services.js';
// Boundary: `_locales/` only keeps manifest and `browserServices.i18n.getMessage` keys; all in-page UI copy lives in `scripts/platform/locales/`.
import { SYNC_SETTINGS_DEFAULTS, getSyncSettings } from './settings-contract.js';

let cachedLocale = null;
let languageRevision = 0;
let languageWrite = Promise.resolve();
const DICTS = {};
const inFlightDictLoads = new Map();

const LOCALE_HINT_KEY = 'aura:localeHint:v1';
const SUPPORTED_LOCALES = ['auto', 'zh-CN', 'zh-TW', 'en'];

const LOCALE_FILE_MAP = {
    'zh-CN': 'zh_CN.json',
    'zh-TW': 'zh_TW.json',
    en: 'en.json'
};

function readLocaleHint() {
    try {
        const value = globalThis.localStorage?.getItem?.(LOCALE_HINT_KEY);
        return value && Object.hasOwn(LOCALE_FILE_MAP, value) ? value : '';
    } catch {
        return '';
    }
}

function writeLocaleHint(locale) {
    if (!locale || !Object.hasOwn(LOCALE_FILE_MAP, locale)) return;
    try {
        globalThis.localStorage?.setItem?.(LOCALE_HINT_KEY, locale);
    } catch {}
}

function normalizeLocale(locale) {
    const value = String(locale || '').toLowerCase();
    if (value.startsWith('zh-tw') || value.startsWith('zh-hk') || value.startsWith('zh-mo'))
        return 'zh-TW';
    if (value.startsWith('zh')) return 'zh-CN';
    return 'en';
}

function getSystemLocale() {
    return normalizeLocale(globalThis.navigator?.language);
}

export function getLocale() {
    if (cachedLocale && cachedLocale !== 'auto') {
        return cachedLocale;
    }
    return getSystemLocale();
}

export function getLanguageSetting() {
    return cachedLocale || 'auto';
}

// Regex cache: avoid recreating RegExp objects on each t() call
const regexCache = {};

/**
 * @param {string} key - Translation key
 * @param {Record<string, string | number>} [params] - Substitutions for `{name}` placeholders
 */
export function t(key, params) {
    const locale = getLocale();
    let text = DICTS[locale]?.[key] ?? DICTS.en?.[key] ?? String(key);

    if (params && typeof params === 'object') {
        for (const [param, value] of Object.entries(params)) {
            const replacement = value != null ? String(value) : `{${param}}`;
            const pattern = `\\{${param}\\}`;
            const regex = regexCache[pattern] || (regexCache[pattern] = new RegExp(pattern, 'g'));
            text = text.replace(regex, replacement);
        }
    }

    return text;
}

/**
 * Like t(), but returns `fallback` when no dictionary has `key` — for keys built at runtime
 * (error codes, optional label keys), where t() would otherwise show the raw key.
 */
export function tOr(key, fallback) {
    if (!key) return fallback;
    return DICTS[getLocale()]?.[key] ?? DICTS.en?.[key] ?? fallback;
}

/**
 * Translate every `[data-i18n]` element under `root`.
 * Targets, in order: explicit `data-i18n-attr` attribute, `placeholder` on inputs,
 * empty-text `aria-label` / `title`, otherwise textContent.
 */
export function initHtmlI18n(root = document) {
    const elements = root.querySelectorAll('[data-i18n]');

    elements.forEach((el) => {
        const key = el.getAttribute('data-i18n');
        const text = t(key);
        if (!text || text === key) return;

        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
            if (el.hasAttribute('placeholder')) {
                el.setAttribute('placeholder', text);
            }
        } else if (el.hasAttribute('data-i18n-attr')) {
            const attr = el.getAttribute('data-i18n-attr');
            if (attr) {
                el.setAttribute(attr, text);
            }
        } else if (el.hasAttribute('aria-label') && !el.textContent?.trim()) {
            el.setAttribute('aria-label', text);
        } else if (el.hasAttribute('title') && !el.textContent?.trim()) {
            el.setAttribute('title', text);
        } else {
            el.textContent = text;
        }
    });

    const titleKey = document.documentElement.dataset.i18nTitle;
    if (titleKey) {
        document.title = t(titleKey);
    }

    document.documentElement.lang = getLocale();
}

/**
 * @param {string} locale - One of SUPPORTED_LOCALES; invalid values fall back to 'auto'
 * @param {boolean} [persist=true] - Whether to write to browserServices.storage.sync
 */
export async function setLanguage(locale, persist = true) {
    const validLocale = SUPPORTED_LOCALES.includes(locale) ? locale : 'auto';
    const revision = ++languageRevision;
    const resolvedLocale = validLocale === 'auto' ? getSystemLocale() : validLocale;
    const dictionary = _loadLocaleDict(resolvedLocale);

    // Slow dictionary loads must not reorder persistence or republish an older choice.
    if (persist) {
        languageWrite = languageWrite
            .then(() => browserServices.storage.sync.set({ interfaceLanguage: validLocale }))
            .catch((error) => {
                console.error('[i18n] Failed to save language setting:', error);
            });
    }
    await Promise.all([dictionary, persist ? languageWrite : null]);
    if (revision !== languageRevision) return false;

    cachedLocale = validLocale;
    writeLocaleHint(resolvedLocale);
    initHtmlI18n();

    window.dispatchEvent(
        new CustomEvent('languageChanged', {
            detail: { locale: getLocale(), setting: validLocale }
        })
    );
    return true;
}

async function _loadLocaleDict(locale) {
    const filename = LOCALE_FILE_MAP[locale];
    if (!filename) return;
    if (DICTS[locale]) return;
    if (inFlightDictLoads.has(locale)) {
        return inFlightDictLoads.get(locale);
    }

    const loadTask = (async () => {
        try {
            const url =
                browserServices.runtime.getUrl(`scripts/platform/locales/${filename}`) ||
                new URL(`./locales/${filename}`, import.meta.url).href;
            const response = await fetch(url);
            if (response.ok) {
                DICTS[locale] = await response.json();
            } else {
                console.warn(`[i18n] Failed to load locale ${locale}: HTTP ${response.status}`);
            }
        } catch (error) {
            console.error(`[i18n] Failed to load locale ${locale}:`, error);
        } finally {
            inFlightDictLoads.delete(locale);
        }
    })();

    inFlightDictLoads.set(locale, loadTask);
    return loadTask;
}

// Must run at app startup: speculatively loads cached/system locale in parallel with sync settings
export async function initLanguage() {
    const hintLocale = readLocaleHint() || getSystemLocale();
    const hintLoad = _loadLocaleDict(hintLocale);

    try {
        const { interfaceLanguage = SYNC_SETTINGS_DEFAULTS.interfaceLanguage } =
            await getSyncSettings({ interfaceLanguage: undefined });
        cachedLocale = SUPPORTED_LOCALES.includes(interfaceLanguage) ? interfaceLanguage : 'auto';
    } catch (error) {
        console.error('[i18n] Failed to load language setting:', error);
        cachedLocale = 'auto';
    }

    const resolvedLocale = getLocale();
    writeLocaleHint(resolvedLocale);

    await (resolvedLocale === hintLocale ? hintLoad : _loadLocaleDict(resolvedLocale));

    if (resolvedLocale !== 'en' && !DICTS.en) {
        void _loadLocaleDict('en');
    }
}
