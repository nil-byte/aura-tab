#!/usr/bin/env node
// Builds a browser-specific copy of the extension into dist/<target>.
//
//   node tools/build.mjs --target chrome
//   node tools/build.mjs --target safari
//
// Both targets ship the same source tree. They differ only in the manifest and in
// scripts/platform/target.js, which tells runtime code which platform it runs on.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const TARGETS = Object.freeze({
    chrome: {
        manifest: 'manifest.json',
        exclude: ['scripts/platform/backup-manager.safari.js'],
        files: [
            'newtab.html',
            'favicon-offscreen.html',
            'background-worker.js',
            'LICENSE',
            'styles',
            'scripts',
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
        exclude: [
            'scripts/domains/bookmarks',
            'scripts/platform/backup-manager.chrome.js',
            'scripts/platform/favicon-offscreen.js',
            'scripts/platform/icon-fetch-bridge.js'
        ],
        files: [
            'newtab.html',
            'background-worker.js',
            'styles',
            'scripts',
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

export function build(target, { outDir = join(ROOT, 'dist', target) } = {}) {
    const config = TARGETS[target];
    if (!config) throw new Error(`Unknown target: ${target}`);
    assertManifestVersionsMatch();

    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });

    const excluded = (config.exclude || []).map((rel) => join(ROOT, rel));
    const filter = (src) =>
        !src.endsWith('.DS_Store') &&
        !excluded.some((prefix) => src === prefix || src.startsWith(`${prefix}${sep}`));

    for (const entry of config.files) {
        const from = join(ROOT, entry);
        if (!existsSync(from)) throw new Error(`Missing build input: ${entry}`);
        cpSync(from, join(outDir, entry), {
            recursive: true,
            filter
        });
    }

    cpSync(join(ROOT, config.manifest), join(outDir, 'manifest.json'));
    if (config.changelog) {
        cpSync(join(ROOT, config.changelog), join(outDir, 'assets/changelog.json'));
    }
    writeFileSync(
        join(outDir, 'scripts/platform/target.js'),
        readFileSync(join(ROOT, 'scripts/platform/target.js'), 'utf8').replace(
            /export const PLATFORM = '[a-z]+';/,
            `export const PLATFORM = '${target}';`
        )
    );
    writeFileSync(
        join(outDir, 'scripts/platform/backup-manager.js'),
        `export { BackupManager, getBackupManager } from './backup-manager.${target}.js';\n`
    );
    if (target === 'safari') {
        writeFileSync(
            join(outDir, 'scripts/platform/favicon-worker.js'),
            'export function registerFaviconWorker() {}\n'
        );
    }

    return outDir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const target = parseTarget(process.argv.slice(2));
    const outDir = build(target);
    console.log(
        `Built ${target} extension v${readManifestVersion(TARGETS[target].manifest)} → ${outDir}`
    );
}
