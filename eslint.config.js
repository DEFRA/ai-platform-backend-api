import importX from 'eslint-plugin-import-x'
import neostandard from 'neostandard'

export default [
  ...neostandard({
    env: ['node', 'vitest'],
    ignores: [...neostandard.resolveIgnoresFromGitignore()],
    noJsx: true
  }),
  { ignores: ['coverage/**'] },
  {
    plugins: { 'import-x': importX },
    rules: {
      '@stylistic/max-len': [
        'error',
        { code: 80, tabWidth: 2, ignoreUrls: true }
      ],
      // External libraries first, then internal modules, each alphabetical
      'import-x/order': [
        'error',
        {
          groups: [
            ['builtin', 'external'],
            ['internal', 'parent', 'sibling', 'index']
          ],
          'newlines-between': 'always',
          alphabetize: { order: 'asc', caseInsensitive: true }
        }
      ]
    }
  }
]
