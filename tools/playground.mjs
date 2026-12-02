#!/usr/bin/env node
// Builds dist/playground: the Chrome build plus an in-memory extension API shim, then serves it.
//
//   npm run playground            → http://localhost:5178/newtab.html
//   npm run playground -- --build-only

import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { build } from './build.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'dist', 'playground');
const PORT = Number(process.env.PORT) || 5178;

await build('chrome', { outDir: OUT });
cpSync(join(ROOT, 'tools/playground/extension-shim.js'), join(OUT, 'extension-shim.js'));
const htmlPath = join(OUT, 'newtab.html');
writeFileSync(
    htmlPath,
    readFileSync(htmlPath, 'utf8').replace(
        '<head>',
        '<head>\n    <script src="extension-shim.js"></script>'
    )
);

if (process.argv.includes('--build-only')) {
    console.log(`Playground built → ${OUT}`);
    process.exit(0);
}

const TYPES = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml'
};

const server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(
        /^(\.\.[/\\])+/,
        ''
    );
    const file = join(OUT, path === '/' ? 'newtab.html' : path);
    try {
        const body = readFileSync(file);
        res.writeHead(200, {
            'content-type': TYPES[extname(file)] || 'application/octet-stream',
            'cache-control': 'no-store'
        });
        res.end(body);
    } catch {
        res.writeHead(404);
        res.end('not found');
    }
});

// Fall back to the next free port instead of crashing when another playground is already running.
function listen(port, attemptsLeft = 10) {
    server.once('error', (error) => {
        if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
            console.warn(`Port ${port} is in use, trying ${port + 1}…`);
            listen(port + 1, attemptsLeft - 1);
            return;
        }
        throw error;
    });
    server.listen(port, () => console.log(`Playground → http://localhost:${port}/newtab.html`));
}
listen(PORT);
