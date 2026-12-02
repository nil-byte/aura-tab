// @vitest-environment node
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
        if (entry.isDirectory()) {
            return collectJavaScriptFiles(path);
        }
        return extname(entry.name) === '.js' ? [path] : [];
    });
}

const IMPORT_EXPORT_FROM_PATTERN =
    /\b(?:import|export)\s*(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\}))?)\s*from\s*['"](\.[^'"]+)['"]/g;
const SIDE_EFFECT_IMPORT_PATTERN = /(?:^|[;\n}])\s*import\s*['"](\.[^'"]+)['"]/g;
const DYNAMIC_IMPORT_PATTERN = /\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g;
const BARE_IMPORT_EXPORT_FROM_PATTERN =
    /\b(?:import|export)\s*(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\}))?)\s*from\s*['"]([^./][^'"]*)['"]/g;
const BARE_SIDE_EFFECT_IMPORT_PATTERN = /(?:^|[;\n}])\s*import\s*['"]([^./][^'"]*)['"]/g;
const BARE_DYNAMIC_IMPORT_PATTERN = /\bimport\(\s*['"]([^./][^'"]*)['"]\s*\)/g;

function getOutputJavaScriptFiles(rootDir) {
    return [
        join(rootDir, 'background-worker.js'),
        ...collectJavaScriptFiles(join(rootDir, 'scripts'))
    ];
}

function findMissingRelativeImports(rootDir, patterns) {
    const files = getOutputJavaScriptFiles(rootDir);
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

function findBareModuleSpecifiers(rootDir, patterns) {
    const files = getOutputJavaScriptFiles(rootDir);
    const bare = [];

    for (const file of files) {
        const source = readFileSync(file, 'utf8');
        for (const pattern of patterns) {
            for (const match of source.matchAll(pattern)) {
                bare.push(`${file.slice(rootDir.length + 1)} -> ${match[1]}`);
            }
        }
    }

    return bare;
}

function readAllBundleJs(rootDir) {
    return getOutputJavaScriptFiles(rootDir)
        .map((file) => readFileSync(file, 'utf8'))
        .join('\n');
}

describe('runtime module graph', () => {
    it('resolves every relative JavaScript import to a real file', () => {
        const missing = findMissingRelativeImports(projectRoot, [
            IMPORT_EXPORT_FROM_PATTERN,
            SIDE_EFFECT_IMPORT_PATTERN,
            DYNAMIC_IMPORT_PATTERN
        ]);
        expect(missing).toEqual([]);
    });

    it('contains no bare npm module specifiers in source runtime scripts', () => {
        const bare = findBareModuleSpecifiers(projectRoot, [
            BARE_IMPORT_EXPORT_FROM_PATTERN,
            BARE_SIDE_EFFECT_IMPORT_PATTERN,
            BARE_DYNAMIC_IMPORT_PATTERN
        ]);
        expect(bare).toEqual([]);
    });

    it('bundles chrome and safari extensions with target pruning and valid chunk graphs', async () => {
        const tempRoot = mkdtempSync(join(tmpdir(), 'aura-tab-build-'));
        try {
            const chromeOut = join(tempRoot, 'chrome');
            const safariOut = join(tempRoot, 'safari');

            await build('chrome', { outDir: chromeOut });
            await build('safari', { outDir: safariOut });

            expect(
                findMissingRelativeImports(chromeOut, [
                    IMPORT_EXPORT_FROM_PATTERN,
                    SIDE_EFFECT_IMPORT_PATTERN,
                    DYNAMIC_IMPORT_PATTERN
                ])
            ).toEqual([]);
            expect(
                findMissingRelativeImports(safariOut, [
                    IMPORT_EXPORT_FROM_PATTERN,
                    SIDE_EFFECT_IMPORT_PATTERN,
                    DYNAMIC_IMPORT_PATTERN
                ])
            ).toEqual([]);

            for (const outDir of [chromeOut, safariOut]) {
                expect(existsSync(join(outDir, 'scripts/main.js'))).toBe(true);
                expect(existsSync(join(outDir, 'scripts/boot/first-paint.js'))).toBe(true);
                expect(existsSync(join(outDir, 'background-worker.js'))).toBe(true);
                expect(existsSync(join(outDir, 'scripts/platform/locales/en.json'))).toBe(true);
                expect(existsSync(join(outDir, 'scripts/libs/sortable.min.js'))).toBe(false);
                expect(
                    readdirSync(join(outDir, 'scripts/chunks')).some((name) =>
                        /sortable/i.test(name)
                    )
                ).toBe(true);
                expect(existsSync(join(outDir, 'styles/bundle.css'))).toBe(true);
                expect(existsSync(join(outDir, 'styles/photos.css'))).toBe(true);
                const bundledCss = readFileSync(join(outDir, 'styles/bundle.css'), 'utf8');
                expect(bundledCss).not.toContain('@import');
                expect(bundledCss).toContain('--launchpad-page-transition-duration');
                expect(existsSync(join(outDir, 'scripts/libs/interact.min.js'))).toBe(false);
                expect(existsSync(join(outDir, 'scripts/libs/fflate.esm.js'))).toBe(false);
                expect(readAllBundleJs(outDir)).not.toContain('node_modules');
            }

            expect(existsSync(join(chromeOut, 'favicon-offscreen.html'))).toBe(true);
            expect(existsSync(join(chromeOut, 'scripts/platform/favicon-offscreen.js'))).toBe(true);
            const chromeCss = readFileSync(join(chromeOut, 'styles/bundle.css'), 'utf8');
            expect(chromeCss).toContain('-webkit-mask-image');
            const chromeJs = readAllBundleJs(chromeOut);
            expect(chromeJs).toContain('bookmark-import-modal');
            expect(chromeJs).toContain('idb/icon-cache');
            expect(chromeJs).toContain('quicklinksChunkSet_');
            expect(chromeJs).not.toContain('platform:"safari"');
            expect(chromeJs).not.toContain('backup-manager.safari');

            expect(existsSync(join(safariOut, 'favicon-offscreen.html'))).toBe(false);
            expect(existsSync(join(safariOut, 'scripts/platform/favicon-offscreen.js'))).toBe(
                false
            );
            const safariCss = readFileSync(join(safariOut, 'styles/bundle.css'), 'utf8');
            expect(safariCss).toContain('-webkit-backdrop-filter');
            expect(safariCss).toContain('-webkit-user-select');
            const safariJs = readAllBundleJs(safariOut);
            expect(safariJs).not.toContain('favicon-offscreen.html');
            expect(safariJs).not.toContain('faviconOffscreenParsePage');
            expect(safariJs).not.toContain('"discoverIcon"');
            expect(safariJs).not.toContain('bookmark-import-modal');
            expect(safariJs).not.toContain('idb/icon-cache');
            expect(safariJs).not.toContain('quicklinksChunkSet_');
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });
});
