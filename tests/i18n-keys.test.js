import { describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// t() returns the key itself when no dictionary has it, so a missing key shows up in the UI
// as raw text. Every key the code names literally must exist in every locale.
const LOCALES = ['en', 'zh_CN', 'zh_TW'];

function sourceFiles() {
    return execSync('git ls-files scripts newtab.html', { encoding: 'utf8' })
        .trim()
        .split('\n')
        .filter((file) => /\.(js|html)$/.test(file) && !file.startsWith('scripts/libs/'));
}

function referencedKeys() {
    const keys = new Map();
    const patterns = [
        /(?<![\w.$])t\(\s*(['"])([\w.-]+)\1/g,
        /data-i18n(?:-title)?="()([\w.-]+)"/g,
        /\b(?:label|title|desc|placeholder|text|aria)Key\s*:\s*(['"])([\w.-]+)\1/g
    ];
    for (const file of sourceFiles()) {
        const source = readFileSync(file, 'utf8');
        for (const pattern of patterns) {
            for (const match of source.matchAll(pattern)) {
                if (!keys.has(match[2])) keys.set(match[2], file);
            }
        }
    }
    return keys;
}

describe('locale coverage', () => {
    const keys = referencedKeys();

    it('finds the keys the UI uses', () => {
        expect(keys.size).toBeGreaterThan(100);
    });

    it.each(LOCALES)('%s defines every key referenced in code', (locale) => {
        const dict = JSON.parse(readFileSync(`scripts/platform/locales/${locale}.json`, 'utf8'));
        const missing = [...keys].filter(([key]) => !(key in dict)).map(([key, file]) => `${key} (${file})`);
        expect(missing).toEqual([]);
    });

    it('all locales define the same keys', () => {
        const [first, ...rest] = LOCALES.map((locale) =>
            Object.keys(JSON.parse(readFileSync(`scripts/platform/locales/${locale}.json`, 'utf8'))).sort()
        );
        for (const other of rest) expect(other).toEqual(first);
    });
});
