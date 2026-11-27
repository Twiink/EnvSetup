/**
 * electron-vite 构建配置。
 *
 * 主进程和 preload 将第三方依赖外部化，由 Electron 运行时从 node_modules
 * 加载；renderer 使用 React 插件处理 JSX 和 HMR。开发入口与打包产物入口
 * 由 electron-vite 约定，不需要在配置中重复声明。
 */
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // 主进程保持 Node/Electron 依赖外部化，避免把原生模块打进 bundle。
  main: {
    plugins: [externalizeDepsPlugin()],
  },
  // preload 同样外部化依赖，运行在独立的隔离上下文中。
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  // 渲染层由 React 插件编译 TSX，并由 Vite 提供开发服务器和生产构建。
  renderer: {
    plugins: [react()],
  },
})
