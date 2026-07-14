import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function collectJavaScriptFiles(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) return collectJavaScriptFiles(path);
        return extname(entry.name) === '.js' ? [path] : [];
    });
}

describe('runtime module graph', () => {
    it('resolves every relative JavaScript import to a real file', () => {
        const files = [
            join(projectRoot, 'background-worker.js'),
            ...collectJavaScriptFiles(join(projectRoot, 'scripts'))
        ];
        const missing = [];
        const importPatterns = [
            /(?:import|export)\s+(?:[^'";]+?\s+from\s+)?['"](\.[^'"]+)['"]/g,
            /import\(\s*['"](\.[^'"]+)['"]\s*\)/g
        ];

        for (const file of files) {
            const source = readFileSync(file, 'utf8');
            for (const importPattern of importPatterns) {
                for (const match of source.matchAll(importPattern)) {
                    const target = resolve(dirname(file), match[1]);
                    if (!existsSync(target)) {
                        missing.push(`${file.slice(projectRoot.length + 1)} -> ${match[1]}`);
                    }
                }
            }
        }

        expect(missing).toEqual([]);
    });
});
