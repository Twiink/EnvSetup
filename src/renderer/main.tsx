/**
 * 渲染进程入口。
 *
 * `index.html` 先提供空挂载点，Vite/electron-vite 再执行本模块：
 * - 引入全局 CSS；
 * - 创建 React 18 的 root；
 * - 挂载 `App` 并交给 React 管理后续更新。
 *
 * 入口不读取环境变量、不注册 IPC，也不创建 Electron 窗口；这些职责分别属于
 * preload 和主进程。`#root` 由 HTML 保证存在，因此这里使用非空断言避免在
 * 模块加载阶段引入额外的运行分支。
 */

import ReactDOM from 'react-dom/client'
import './index.css'
import App from './App'

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<App />)
