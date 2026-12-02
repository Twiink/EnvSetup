/**
 * Playwright 端到端测试配置。
 *
 * E2E 需要真实构建后的 Electron 应用，因此不从 Vite 开发服务器启动；测试
 * 用例串行执行，避免多个窗口同时修改同一用户数据目录。失败时保留截图和
 * 视频，便于定位原生界面问题。
 */
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  // 单个 E2E 用例最长 30 秒，超时后交给 Playwright 清理应用进程。
  timeout: 30_000,
  // 真实安装会修改系统环境，禁止多个用例并发运行。
  fullyParallel: false,
  workers: 1,
  use: {
    // 只在失败时保留诊断材料，减少测试产物体积。
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
})
