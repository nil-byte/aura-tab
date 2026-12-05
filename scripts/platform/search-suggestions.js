const MAX_QUERY_LENGTH = 200;
const addressOnly = /^(?:[\p{L}\p{M}\d-]+\.)+\p{L}[\p{L}\p{M}\d-]*\.?(?:[:/?#]\S*)?$/iu;
const hostWithAddressParts = /^(?:[\p{L}\p{M}\d-]+\.)+\p{L}[\p{L}\p{M}\d-]*\.?[:/?#]\S*$/iu;
const explicitUrl =
    /(?<![a-z\d+.-])(?:[a-z][a-z\d+.-]*:\/\/|(?:file|mailto|data|blob|tel|sms|ssh|smb|chrome|about|javascript):)/iu;
const pathStart = /^(?:[a-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])/iu;
const emailLike = /^[^\s@]+@[^\s@]*$/u;
const networkAddress =
    /^(?:localhost\.?(?:$|[:/?#])|(?:\d{1,3}\.){3}\d{1,3}\.?(?:$|[:/?#])|\[[^\]\s]*:|[\da-f]*:[\da-f]*:)/iu;
const explicitHostname =
    /^(?:www\.[\p{L}\p{M}\d-]+\.|[\p{L}\p{M}\d.-]+\.(?:localhost|local|internal|lan|test|example|home\.arpa)\.?$)/iu;

function containsAddress(text) {
    // Map alternate DNS dots for classification only, never for the actual query.
    const address = text.normalize('NFC').replace(/[\u3002\uFF0E\uFF61]/gu, '.');
    if (
        /^(?:@|[a-z][a-z\d+.-]*:(?:\S|$))/iu.test(address) ||
        explicitUrl.test(address) ||
        addressOnly.test(address)
    ) {
        return true;
    }
    return address.split(/[\s<>"'“”‘’(),，、；「」]+/u).some((part) => {
        const token = part.replace(/^[{【]+|[}\]】;!]+$/gu, '');
        return (
            pathStart.test(token) ||
            emailLike.test(token) ||
            networkAddress.test(token) ||
            explicitHostname.test(token) ||
            hostWithAddressParts.test(token)
        );
    });
}

// Classify the whole draft before shortening it, without dropping the next word's space.
export function getOnlineSuggestionQuery(value) {
    const query = String(value ?? '').trimStart();
    if (
        !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(query) ||
        /[\uD800-\uDFFF]/u.test(query) ||
        containsAddress(query.trimEnd())
    ) {
        return '';
    }
    return query.slice(0, MAX_QUERY_LENGTH).replace(/[\uD800-\uDBFF]$/u, '');
}

export class SearchSuggestionError extends Error {
    constructor(code, retryable = false) {
        super(code);
        this.name = 'SearchSuggestionError';
        this.code = code;
        this.retryable = retryable;
    }
}
