import js from '@eslint/js';
import globals from 'globals';

export default [
    js.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.browser
            }
        },
        rules: {
            'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
            'no-console': 'off',
            'no-constant-condition': ['error', { checkLoops: false }],
            'no-empty': ['error', { allowEmptyCatch: true }],
            'no-var': 'error',
            'prefer-const': 'error',
            eqeqeq: ['error', 'smart'],
            'no-debugger': 'error',
            'no-eval': 'error',
            'no-implied-eval': 'error'
        }
    },
    {
        files: ['scripts/platform/**/*.js'],
        languageOptions: {
            globals: {
                chrome: 'readonly',
                browser: 'readonly'
            }
        }
    },
    {
        files: ['tools/**/*.mjs'],
        languageOptions: {
            globals: {
                ...globals.node
            }
        }
    },
    {
        files: ['tools/playground/**/*.js'],
        languageOptions: {
            globals: {
                ...globals.browser
            }
        }
    },
    {
        ignores: [
            'scripts/libs/**',
            'node_modules/**',
            'coverage/**',
            'tests/**',
            'dist/**',
            'build/**',
            'safari/**',
            '.agents/**'
        ]
    }
];
