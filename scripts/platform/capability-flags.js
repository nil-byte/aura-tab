import { getExtensionApi, hasExtensionMethod } from './browser-api.js';

function isSafariLikeUserAgent() {
    const ua = globalThis.navigator?.userAgent || '';
    return /Safari/i.test(ua) && !/(Chrome|Chromium|Edg|OPR)/i.test(ua);
}

function hasStorageArea(area) {
    const api = getExtensionApi();
    return Boolean(api.storage?.[area]);
}

export const capabilityFlags = Object.freeze({
    isSafariLike: isSafariLikeUserAgent(),
    hasBookmarkTreeApi: hasExtensionMethod('bookmarks.getTree'),
    hasSearchApi: hasExtensionMethod('search.query'),
    hasActionIconApi: hasExtensionMethod('action.setIcon'),
    hasRuntimeMessaging: hasExtensionMethod('runtime.sendMessage'),
    hasAlarms: hasExtensionMethod('alarms.create'),
    hasStorageSession: hasStorageArea('session'),
    hasStorageSync: hasStorageArea('sync'),
    hasStorageLocal: hasStorageArea('local')
});
