/**
 * Electron 主进程入口。
 *
 * 启动顺序为：准备应用数据目录 -> 初始化日志 -> 注册 IPC -> 创建窗口。
 * 只有注册 handler 后才能渲染，避免 UI 首屏请求落空。macOS 关闭窗口不退出
 * 应用，Dock 激活时按需重建窗口；Windows/Linux 关闭全部窗口即退出。
 */

import { app, BrowserWindow, nativeImage, dialog } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureAppPaths, setDefaultAppDataDir } from './core/appPaths'
import { collectSystemInfo, initAppLogger, logInfo } from './core/appLogger'
import { registerIpcHandlers, hasActiveOperations, stopActiveOperations } from './ipc/index'
import { createExitGuard } from './core/exitGuard'

const __dirname = dirname(fileURLToPath(import.meta.url))
let mainWindow: BrowserWindow | null = null
const guardExit = createExitGuard({
  isBusy: hasActiveOperations,
  confirm: async () => {
    const options = {
      type: 'warning' as const,
      title: '开工吧 / EnvSetup',
      message: '安装或环境操作正在进行 / An environment operation is running.',
      detail:
        '停止任务后退出；已完成的工具与下载缓存会保留。 / Stop the task before exiting. Completed tools and cached downloads will be kept.',
      buttons: ['继续操作 / Keep running', '停止并退出 / Stop and exit'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }
    const window = getMainWindow()
    const result = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options)
    return result.response === 1
  },
  stop: stopActiveOperations,
  reportError: (error) =>
    dialog.showErrorBox('无法结束操作 / Could not stop operation', String(error)),
})

/** 返回当前主窗口；窗口尚未创建或已销毁时返回 null。 */
export function getMainWindow() {
  // IPC/日志导出等模块通过此函数获取当前窗口，避免自己保存可能过期的引用。
  return mainWindow
}

// 指向项目根目录下的 build/ 图标
const ICON_DIR = join(__dirname, '../../build')

/** 按平台读取合适的窗口图标；macOS 的 Dock 图标在 ready 后单独设置。 */
function getIcon() {
  // 打包后 __dirname 位于 out/main，../../build 指向应用随附的图标资源。
  if (process.platform === 'win32') {
    return nativeImage.createFromPath(join(ICON_DIR, 'icon.ico'))
  }
  if (process.platform === 'linux') {
    return nativeImage.createFromPath(join(ICON_DIR, 'icon.png'))
  }
  // macOS：图标由 .icns 随 app bundle 自动加载，此处返回 PNG 供 Dock 使用
  return nativeImage.createFromPath(join(ICON_DIR, 'icon.png'))
}

/**
 * 创建唯一主窗口并配置安全隔离。
 *
 * 开发服务器存在时加载 HMR 地址，否则读取打包后的本地 HTML；窗口对象
 * 保存在模块级引用中，供 IPC 发送进度和日志导出使用。
 */
function createWindow() {
  // 渲染层无 Node 权限且启用 contextIsolation，只能通过 preload 暴露的白名单 API。
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    icon: getIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  mainWindow.on('close', (event) => guardExit(event, () => app.quit()))
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    // electron-vite dev server 提供 HMR；打包产物则从本地 HTML 加载。
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
    return
  }

  void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(async () => {
  // 开发模式下 macOS Dock 图标默认是 Electron，手动替换
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(nativeImage.createFromPath(join(ICON_DIR, 'icon.png')))
  }

  setDefaultAppDataDir(app.getPath('userData'))

  const paths = await ensureAppPaths()
  initAppLogger(paths.logsDir)
  logInfo('app', 'EnvSetup started', { systemInfo: collectSystemInfo() })

  // 先注册 IPC 再创建窗口，保证首屏 bootstrap 请求有处理者。
  registerIpcHandlers()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  // macOS 惯例是保留应用进程；用户可从 Dock 重新打开窗口。
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
app.on('before-quit', (event) => guardExit(event, () => app.quit()))
