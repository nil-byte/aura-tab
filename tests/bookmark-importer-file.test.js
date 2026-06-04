import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../scripts/domains/quicklinks/store.js', () => ({
    store: {
        getAllItems: () => [],
        CONFIG: {
            DEFAULT_ITEMS_PER_PAGE: 24,
            GRID_DENSITY: {
                COL_MIN: 4,
                COL_MAX: 10,
                ROW_MIN: 2,
                ROW_MAX: 6,
                DEFAULT_COLS: 6,
                DEFAULT_ROWS: 4
            }
        },
        settings: {
            launchpadGridColumns: 6,
            launchpadGridRows: 4
        }
    }
}));

describe('bookmarkImporter.parseBookmarkFile', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    it('parses a Netscape bookmarks export into folders and loose bookmarks', async () => {
        const { bookmarkImporter } = await import('../scripts/domains/bookmarks/importer.js');
        const file = { text: async () => `
            <!DOCTYPE NETSCAPE-Bookmark-file-1>
            <DL><p>
                <DT><H3>Bookmarks Bar</H3>
                <DL><p>
                    <DT><A HREF="https://example.com">Example</A>
                    <DT><H3>Work</H3>
                    <DL><p>
                        <DT><A HREF="https://jira.example.com">Jira</A>
                    </DL><p>
                </DL><p>
                <DT><A HREF="https://outside.example.com">Loose</A>
            </DL><p>
        ` };

        const result = await bookmarkImporter.parseBookmarkFile(file);

        expect(result.folders.has('Work')).toBe(true);
        expect(result.folders.get('Work')).toHaveLength(1);
        expect(result.looseBookmarks.length).toBeGreaterThan(0);
    });

    it('rejects invalid bookmark files', async () => {
        const { bookmarkImporter } = await import('../scripts/domains/bookmarks/importer.js');
        const file = { text: async () => '<html><body>not bookmarks</body></html>' };

        await expect(bookmarkImporter.parseBookmarkFile(file)).rejects.toThrow('invalid_bookmark_file');
    });
});
