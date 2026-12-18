// Lint for the extension's own scripts (CI: .github/workflows/test.yml).
// The content script is split over several files that share state through
// a context object, so an undefined name would only fail at runtime:
// no-undef catches it up front.
//   npm i eslint@9 globals --no-save && npx eslint .
const globals = require('globals');

module.exports = [
  { ignores: ['dist/**', 'node_modules/**', 'tools/**'] },
  {
    files: ['*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: { ...globals.browser, chrome: 'readonly', browser: 'readonly' },
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
    },
  },
];
