/**
 * ESLint 扁平配置。
 *
 * 规则按运行环境分层：所有 TS/TSX 共用的类型规则、主进程/Node 脚本的 Node
 * 全局变量、渲染层的浏览器全局变量与 React Hooks 规则。最后一层接入
 * prettier 配置，关闭所有与格式化冲突的 stylistic 规则。
 */
import js from '@eslint/js'
import eslintConfigPrettier from 'eslint-config-prettier'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'
import tseslint from 'typescript-eslint'

/** 运行在 Node/Electron 主进程中的脚本和测试。 */
const nodeFiles = [
  'electron.vite.config.ts',
  'playwright.config.ts',
  'vitest.config.ts',
  'fixtures/**/*.ts',
  'src/main/**/*.ts',
  'src/preload/**/*.ts',
  'tests/**/*.ts',
]

/** 运行在浏览器/Electron renderer 中的组件及对应测试。 */
const rendererFiles = ['src/renderer/**/*.{ts,tsx}', 'tests/renderer/**/*.{ts,tsx}']

export default tseslint.config(
  /* 构建产物和本地运行数据不参与 lint。 */
  {
    ignores: [
      'node_modules/**',
      'out/**',
      'dist/**',
      '.envsetup-data/**',
      '.playwright-mcp/**',
      'playwright-report/**',
      'test-results/**',
      'coverage/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  /* 所有 TypeScript 文件默认按 ESM 解析，并允许明确标记的未使用变量。 */
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  /* 主进程/配置脚本需要 Node 全局变量，不注入浏览器全局。 */
  {
    files: nodeFiles,
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  /* 渲染层同时包含浏览器 API 和少数由测试注入的 Node 全局。 */
  {
    files: rendererFiles,
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
  /* 必须在最后：关闭与 Prettier 冲突的规则，格式化交给 Prettier。 */
  eslintConfigPrettier,
)
