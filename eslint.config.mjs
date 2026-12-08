import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import globals from 'globals';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out/**',
      '**/build/**',
      '**/coverage/**',
      'playwright-report/**',
      'test-results/**',
      'docs/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
    },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    // Platform-neutral packages, backend, web, and mobile must never depend on Electron
    files: [
      'packages/**/*.ts',
      'packages/**/*.tsx',
      'apps/api/**/*.ts',
      'apps/worker/**/*.ts',
      'apps/web/**/*.ts',
      'apps/web/**/*.tsx',
      'apps/mobile/**/*.ts',
      'apps/mobile/**/*.tsx',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['electron', 'electron/*', '@cwos/desktop*'],
              message: 'Electron-specific code must remain strictly inside apps/desktop.',
            },
          ],
        },
      ],
    },
  },
  {
    // Sandboxed desktop renderer must never import Electron, Node built-ins, or main/preload internals
    files: ['apps/desktop/renderer/**/*.ts', 'apps/desktop/renderer/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'electron',
                'electron/*',
                'node:*',
                'fs',
                'fs/*',
                'path',
                'os',
                'child_process',
                'crypto',
                'sqlite*',
                '**/main/**',
                '**/preload/**',
                '**/utility/**',
              ],
              message:
                'Sandboxed desktop renderer must use typed window.creativeWorkDesktop preload API only.',
            },
          ],
        },
      ],
    },
  },
  {
    // Preload must never import Node filesystem/process execution or main internals
    files: ['apps/desktop/preload/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['fs', 'fs/*', 'child_process', 'os', 'better-sqlite3*', '**/main/**', '**/utility/**'],
              message: 'Preload bridge must stay minimal and never import main/filesystem/native modules.',
            },
          ],
        },
      ],
    },
  },
];
