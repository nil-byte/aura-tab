import { defineConfig } from 'vitest/config';

const shared = {
    // Test environment
    environment: 'jsdom',

    // Global variables
    globals: true,

    // Timeout configuration
    testTimeout: 10000
};

export default defineConfig({
    test: {
        // Coverage configuration
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html'],
            include: [
                'scripts/**/*.js'
            ],
            exclude: [
                'scripts/libs/**',
                '**/*.min.js'
            ]
        },

        // Reporter configuration
        reporters: ['verbose'],

        // Each platform keeps its own suite and storage mocks:
        // Chrome stores flat keys, Safari stores sharded documents (see scripts/platform/storage-model.js).
        projects: [
            {
                extends: true,
                test: {
                    ...shared,
                    name: 'chrome',
                    include: ['tests/**/*.test.js'],
                    exclude: ['tests/safari/**'],
                    setupFiles: ['./tests/setup.js']
                }
            },
            {
                extends: true,
                test: {
                    ...shared,
                    name: 'safari',
                    include: ['tests/safari/**/*.test.js'],
                    setupFiles: ['./tests/safari/target.js', './tests/safari/setup.js']
                }
            }
        ]
    },

    resolve: {
        alias: {
            '@': '/scripts'
        }
    }
});
