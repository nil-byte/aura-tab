// Build target for this copy of the extension.
// Source checkouts default to Chrome; `tools/build.mjs --target safari` rewrites this file in dist/safari.
/** @type {'chrome' | 'safari'} */
export const PLATFORM = 'chrome';

export const IS_SAFARI = /** @type {string} */ (PLATFORM) === 'safari';
