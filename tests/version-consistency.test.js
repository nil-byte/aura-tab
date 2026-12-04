import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readJson(path) {
    return JSON.parse(readFileSync(resolve(projectRoot, path), 'utf8'));
}

describe('release version consistency', () => {
    it('keeps each browser extension description within Safari’s 112-character limit', () => {
        for (const locale of readdirSync(resolve(projectRoot, '_locales'))) {
            const description = readJson(`_locales/${locale}/messages.json`).extDescription.message;
            expect(typeof description, locale).toBe('string');
            expect(description.length, locale).toBeLessThanOrEqual(112);
        }
    });

    it('keeps both manifests, package, changelogs, and Xcode marketing versions aligned', () => {
        const chromeManifest = readJson('manifest.json');
        const safariManifest = readJson('manifest.safari.json');
        const packageJson = readJson('package.json');
        const packageLock = readJson('package-lock.json');
        const version = chromeManifest.version;
        // Store versions can omit the patch number, but npm requires it.
        const npmVersion = /^\d+\.\d+$/.test(version) ? `${version}.0` : version;
        const project = readFileSync(
            resolve(projectRoot, 'safari/AuraTabSafari/Aura Tab/Aura Tab.xcodeproj/project.pbxproj'),
            'utf8'
        );
        const marketingVersions = [...project.matchAll(/MARKETING_VERSION = ([^;]+);/g)]
            .map((match) => match[1]);
        const buildNumbers = [...project.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)]
            .map((match) => match[1]);

        expect(safariManifest.version).toBe(version);
        expect(packageJson.version).toBe(npmVersion);
        expect(packageLock.version).toBe(npmVersion);
        expect(packageLock.packages?.['']?.version).toBe(npmVersion);
        expect(readJson('assets/changelog.json')).toHaveProperty([version]);
        expect(readJson('assets/changelog.safari.json')).toHaveProperty([version]);
        expect(marketingVersions).toHaveLength(4);
        expect(new Set(marketingVersions)).toEqual(new Set([version]));
        expect(buildNumbers).toHaveLength(4);
        expect(new Set(buildNumbers).size).toBe(1);
        expect(Number(buildNumbers[0])).toBeGreaterThan(0);
    });
});
