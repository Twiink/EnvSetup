/**
 * Vitest 单元/渲染/集成测试配置。
 *
 * 只收集 tests 下的非 E2E 用例，统一加载 jest-dom 与全局 mock 的 setup；
 * Playwright 的浏览器测试由单独的 playwright.config.ts 管理。
 */
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 目录按测试类型分层，E2E 不进入 jsdom 测试进程。
    include: [
      'tests/unit/**/*.test.ts',
      'tests/renderer/**/*.test.tsx',
      'tests/integration/**/*.test.ts',
    ],
    exclude: ['tests/e2e/**'],
    // setup 文件注册 jest-dom 匹配器并清理每个用例的全局状态。
    setupFiles: ['./tests/setup.ts'],
  },
})
