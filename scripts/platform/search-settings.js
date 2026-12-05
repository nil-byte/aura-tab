// Local consent, not a portable preference.
export const ONLINE_SUGGESTIONS_KEY = 'searchOnlineSuggestionsEnabled';

export function getSearchSuggestionProvider(value) {
    if (value === true || value === 'duckduckgo') return 'duckduckgo';
    return value === 'google' ? 'google' : null;
}
