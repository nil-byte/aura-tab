import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../tools/build.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function collectJavaScriptFiles(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) return collectJavaScriptFiles(path);
        return extname(entry.name) === '.js' ? [path] : [];
    });
}

const STATIC_IMPORT_PATTERN = /(?:import|export)\s+(?:[^'";]+?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const DYNAMIC_IMPORT_PATTERN = /import\(\s*['"](\.[^'"]+)['"]\s*\)/g;

function findMissingRelativeImports(rootDir, patterns) {
    const files = [
        join(rootDir, 'background-worker.js'),
        ...collectJavaScriptFiles(join(rootDir, 'scripts'))
    ];
    const missing = [];

    for (const file of files) {
        const source = readFileSync(file, 'utf8');
        for (const pattern of patterns) {
            for (const match of source.matchAll(pattern)) {
                const target = resolve(dirname(file), match[1]);
                if (!existsSync(target)) {
                    missing.push(`${file.slice(rootDir.length + 1)} -> ${match[1]}`);
                }
            }
        }
    }

    return missing;
}

describe('runtime module graph', () => {
    it('resolves every relative JavaScript import to a real file', () => {
        const missing = findMissingRelativeImports(projectRoot, [
            STATIC_IMPORT_PATTERN,
            DYNAMIC_IMPORT_PATTERN
        ]);
        expect(missing).toEqual([]);
    });

    it('excludes cross-platform dead code from chrome and safari builds without breaking static imports', () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'aura-tab-build-'));
        try {
            const chromeOut = join(tempRoot, 'chrome');
            const safariOut = join(tempRoot, 'safari');

            build('chrome', { outDir: chromeOut });
            build('safari', { outDir: safariOut });

            expect(findMissingRelativeImports(chromeOut, [STATIC_IMPORT_PATTERN])).toEqual([]);
            expect(findMissingRelativeImports(safariOut, [STATIC_IMPORT_PATTERN])).toEqual([]);

            expect(existsSync(join(chromeOut, 'scripts/platform/backup-manager.safari.js'))).toBe(false);
            expect(existsSync(join(chromeOut, 'scripts/platform/backup-manager.chrome.js'))).toBe(true);

            expect(existsSync(join(safariOut, 'scripts/domains/bookmarks'))).toBe(false);
            expect(existsSync(join(safariOut, 'scripts/platform/backup-manager.chrome.js'))).toBe(false);
            expect(existsSync(join(safariOut, 'scripts/platform/favicon-offscreen.js'))).toBe(false);
            expect(existsSync(join(safariOut, 'scripts/platform/icon-fetch-bridge.js'))).toBe(false);
            expect(existsSync(join(safariOut, 'scripts/platform/backup-manager.safari.js'))).toBe(true);
            expect(readFileSync(join(safariOut, 'scripts/platform/target.js'), 'utf8')).toContain("PLATFORM = 'safari'");
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });
});
