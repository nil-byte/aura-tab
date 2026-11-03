// Build target for this copy of the extension.
// Source checkouts default to Chrome; `scripts/build.mjs --target safari` rewrites this file in dist/safari.
export const PLATFORM = 'chrome';

export const IS_SAFARI = PLATFORM === 'safari';
