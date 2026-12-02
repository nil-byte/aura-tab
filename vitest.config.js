import { defineConfig } from 'vitest/config';

const shared = {
    environment: 'jsdom',
    globals: true,
    testTimeout: 10000
};

const SAFARI_EXCLUDES = [
    'tests/bookmark-*.test.js',
    'tests/favicon-offscreen.test.js',
    'tests/icon-fetch-bridge.test.js',
    'tests/backup-manager-iconcache-restore-compat.test.js',
    'tests/background-destroy-runtime-teardown.test.js',
    'tests/integration.test.js',
    'tests/launchpad.test.js',
    'tests/launchpad-layout-drag.test.js',
    'tests/store.test.js',
    'tests/store-advanced.test.js',
    'tests/settings-about-changelog-ui.test.js',
    'tests/escape-html.test.js',
    'tests/text-quicklink-url.test.js',
    'tests/shortcut-manager.test.js',
    'tests/background-policy.test.js',
    'tests/background-refresh-policy.test.js',
    'tests/photos-mapper-bing-thumb.test.js',
    'tests/i18n-keys.test.js',
    'tests/module-import-resolution.test.js',
    'tests/version-consistency.test.js',
    'tests/background-defaults-consistency.test.js',
    'tests/background-load-settings-safety.test.js',
    'tests/clock.test.js',
    'tests/quicklink-icon-appearance.test.js',
    'tests/settings-repo.test.js',
    'tests/storage-listener-manager.test.js',
    'tests/store-lowlevel-branches.test.js',
    'tests/store-resilience-enhanced.test.js',
    'tests/store-sync-quota-guard.test.js'
];

export default defineConfig({
    test: {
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

        reporters: ['verbose'],

        projects: [
            {
                extends: true,
                test: {
                    ...shared,
                    name: 'chrome',
                    include: ['tests/*.test.js'],
                    setupFiles: ['./tests/setup.js']
                }
            },
            {
                extends: true,
                test: {
                    ...shared,
                    name: 'safari',
                    include: ['tests/*.test.js', 'tests/safari/*.test.js'],
                    exclude: SAFARI_EXCLUDES,
                    setupFiles: ['./tests/safari/target.js', './tests/setup.js']
                }
            }
        ]
    }
});
