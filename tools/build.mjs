#!/usr/bin/env node
// Builds and bundles a browser-specific copy of the extension into dist/<target>.
//
//   node tools/build.mjs --target chrome
//   node tools/build.mjs --target safari

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { bundleAsync as bundleCss } from 'lightningcss';

const CSS_TARGETS_BY_PLATFORM = Object.freeze({
    chrome: { chrome: 109 << 16 },
    safari: { safari: 17 << 16 }
});

async function buildCssEntry(srcRel, outDir, target) {
    const { code } = await bundleCss({
        filename: join(ROOT, srcRel),
        minify: true,
        targets: CSS_TARGETS_BY_PLATFORM[target]
    });
    const outPath = join(outDir, srcRel);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, code);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_FILE = join(ROOT, 'scripts/platform/target.js');
const BACKUP_FACADE_FILE = join(ROOT, 'scripts/platform/backup-manager.js');
const STORE_PERSISTENCE_FACADE_FILE = join(ROOT, 'scripts/domains/quicklinks/store-persistence.js');
const FAVICON_WORKER_FILE = join(ROOT, 'scripts/platform/favicon-worker.js');
const SAFARI_BOOKMARKS_DIR = join(ROOT, 'scripts/domains/bookmarks');
const SAFARI_STUB_FILES = new Set([
    join(ROOT, 'scripts/platform/icon-fetch-bridge.js'),
    join(ROOT, 'scripts/platform/favicon-offscreen.js'),
    join(ROOT, 'scripts/platform/backup-manager.chrome.js'),
    join(ROOT, 'scripts/domains/quicklinks/store-persistence-chrome.js')
]);
const CHROME_STUB_FILES = new Set([
    join(ROOT, 'scripts/platform/backup-manager.safari.js'),
    join(ROOT, 'scripts/domains/quicklinks/store-persistence-safari.js')
]);

export const TARGETS = Object.freeze({
    chrome: {
        manifest: 'manifest.json',
        staticFiles: [
            'newtab.html',
            'favicon-offscreen.html',
            'LICENSE',
            '_locales',
            'assets/backgrounds',
            'assets/icons',
            'assets/changelog.json'
        ]
    },
    safari: {
        manifest: 'manifest.safari.json',
        // Release notes diverged before the merge; each store keeps its own history.
        changelog: 'assets/changelog.safari.json',
        staticFiles: [
            'newtab.html',
            'LICENSE',
            '_locales',
            'assets/backgrounds',
            'assets/icons',
            'assets/changelog.json'
        ]
    }
});

function parseTarget(argv) {
    const index = argv.indexOf('--target');
    const value =
        index >= 0 ? argv[index + 1] : argv.find((arg) => arg.startsWith('--target='))?.slice(9);
    if (!value || !Object.hasOwn(TARGETS, value)) {
        throw new Error(`Usage: node tools/build.mjs --target <${Object.keys(TARGETS).join('|')}>`);
    }
    return value;
}

export function readManifestVersion(file) {
    return JSON.parse(readFileSync(join(ROOT, file), 'utf8')).version;
}

export function assertManifestVersionsMatch() {
    const versions = Object.values(TARGETS).map(({ manifest }) => [
        manifest,
        readManifestVersion(manifest)
    ]);
    const unique = new Set(versions.map(([, version]) => version));
    if (unique.size !== 1) {
        throw new Error(
            `Manifest versions differ: ${versions.map(([file, v]) => `${file}=${v}`).join(', ')}`
        );
    }
    return versions[0][1];
}

function createTargetPlugin(target) {
    return {
        name: `aura-target-${target}`,
        setup(pluginBuild) {
            pluginBuild.onResolve({ filter: /^\./ }, (args) => {
                if (!args.resolveDir) return null;
                const fullPath = resolve(args.resolveDir, args.path);

                if (
                    fullPath === TARGET_FILE ||
                    fullPath === BACKUP_FACADE_FILE ||
                    fullPath === STORE_PERSISTENCE_FACADE_FILE
                ) {
                    return { path: fullPath, namespace: 'aura-virtual' };
                }

                if (target === 'safari') {
                    if (fullPath === FAVICON_WORKER_FILE) {
                        return { path: fullPath, namespace: 'aura-virtual' };
                    }
                    if (
                        fullPath === SAFARI_BOOKMARKS_DIR ||
                        fullPath.startsWith(`${SAFARI_BOOKMARKS_DIR}${sep}`) ||
                        SAFARI_STUB_FILES.has(fullPath)
                    ) {
                        return { path: fullPath, namespace: 'aura-stub' };
                    }
                } else if (CHROME_STUB_FILES.has(fullPath)) {
                    return { path: fullPath, namespace: 'aura-stub' };
                }

                return null;
            });

            pluginBuild.onLoad({ filter: /.*/, namespace: 'aura-virtual' }, (args) => {
                if (args.path === TARGET_FILE) {
                    return {
                        contents: [
                            `export const PLATFORM = '${target}';`,
                            `export const IS_SAFARI = ${target === 'safari'};`,
                            `export const IS_CHROME = ${target === 'chrome'};`
                        ].join('\n'),
                        loader: 'js',
                        resolveDir: dirname(TARGET_FILE)
                    };
                }
                if (args.path === BACKUP_FACADE_FILE) {
                    return {
                        contents: `export { BackupManager, getBackupManager } from './backup-manager.${target}.js';\n`,
                        loader: 'js',
                        resolveDir: dirname(BACKUP_FACADE_FILE)
                    };
                }
                if (args.path === STORE_PERSISTENCE_FACADE_FILE) {
                    const exportName =
                        target === 'safari' ? 'SAFARI_PERSISTENCE' : 'CHROME_PERSISTENCE';
                    return {
                        contents: `export { ${exportName} as STORE_PERSISTENCE } from './store-persistence-${target}.js';\n`,
                        loader: 'js',
                        resolveDir: dirname(STORE_PERSISTENCE_FACADE_FILE)
                    };
                }
                if (args.path === FAVICON_WORKER_FILE) {
                    return {
                        contents: 'export function registerFaviconWorker() {}\n',
                        loader: 'js'
                    };
                }
                return null;
            });

            pluginBuild.onLoad({ filter: /.*/, namespace: 'aura-stub' }, () => ({
                contents: 'export {};\n',
                loader: 'js'
            }));
        }
    };
}

export async function build(target, { outDir = join(ROOT, 'dist', target) } = {}) {
    const config = TARGETS[target];
    if (!config) throw new Error(`Unknown target: ${target}`);
    assertManifestVersionsMatch();

    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });

    const copyFilter = (src) => !src.endsWith('.DS_Store');
    const copyEntry = (srcRel, destRel = srcRel) => {
        const from = join(ROOT, srcRel);
        if (!existsSync(from)) throw new Error(`Missing build input: ${srcRel}`);
        cpSync(from, join(outDir, destRel), {
            recursive: true,
            filter: copyFilter
        });
    };

    for (const entry of config.staticFiles) {
        copyEntry(entry);
    }
    copyEntry(config.manifest, 'manifest.json');
    if (config.changelog) {
        copyEntry(config.changelog, 'assets/changelog.json');
    }
    copyEntry('scripts/platform/locales');

    const targetPlugin = createTargetPlugin(target);
    const browsers = ['chrome120', 'safari17'];
    const mainEntries =
        target === 'chrome'
            ? {
                  main: join(ROOT, 'scripts/main.js'),
                  'platform/favicon-offscreen': join(ROOT, 'scripts/platform/favicon-offscreen.js')
              }
            : { main: join(ROOT, 'scripts/main.js') };

    await Promise.all([
        esbuild({
            entryPoints: mainEntries,
            outdir: join(outDir, 'scripts'),
            bundle: true,
            splitting: true,
            format: 'esm',
            target: browsers,
            minify: true,
            chunkNames: 'chunks/[name]-[hash]',
            plugins: [targetPlugin],
            logLevel: 'silent'
        }),
        esbuild({
            entryPoints: [join(ROOT, 'background-worker.js')],
            outfile: join(outDir, 'background-worker.js'),
            bundle: true,
            splitting: false,
            format: 'esm',
            target: browsers,
            minify: true,
            plugins: [targetPlugin],
            logLevel: 'silent'
        }),
        esbuild({
            entryPoints: [join(ROOT, 'scripts/boot/first-paint.js')],
            outfile: join(outDir, 'scripts/boot/first-paint.js'),
            bundle: true,
            format: 'iife',
            target: browsers,
            minify: true,
            logLevel: 'silent'
        }),
        buildCssEntry('styles/bundle.css', outDir, target),
        buildCssEntry('styles/photos.css', outDir, target)
    ]);

    return outDir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const target = parseTarget(process.argv.slice(2));
    const outDir = await build(target);
    console.log(
        `Built ${target} extension v${readManifestVersion(TARGETS[target].manifest)} → ${outDir}`
    );
}
