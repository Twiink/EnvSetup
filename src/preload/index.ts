/**
 * 渲染层与主进程之间的最小桥接面。
 *
 * 不暴露 ipcRenderer 本身，只暴露经过类型约束的业务方法；渲染层无法执行
 * 任意 IPC 通道。任务进度使用单一订阅槽：重复 onTaskProgress 会替换回调，
 * 而不是叠加监听器，避免热重载或组件重复挂载造成事件风暴。
 */

import { contextBridge, ipcRenderer } from 'electron'

import type { EnvSetupApi, TaskProgressEvent } from '../main/core/contracts'

let taskProgressListener: ((event: TaskProgressEvent) => void) | undefined
// 渲染层始终只保留一个活动中的任务进度监听器，避免重复注册造成事件风暴。
let taskProgressBridgeRegistered = false

const api: EnvSetupApi = {
  pauseTask: (id) => ipcRenderer.invoke('task:pause', id),
  refreshTaskEnvironment: (id) => ipcRenderer.invoke('workbench:refresh', id),
  listBundles: () => ipcRenderer.invoke('bundle:list'),
  saveBundle: (bundle) => ipcRenderer.invoke('bundle:save', bundle),
  deleteBundle: (id) => ipcRenderer.invoke('bundle:delete', id),
  exportBundle: (id) => ipcRenderer.invoke('bundle:export', id),
  importBundle: () => ipcRenderer.invoke('bundle:import'),
  listInstallations: () => ipcRenderer.invoke('installation:list'),
  activateInstallation: (target) => ipcRenderer.invoke('installation:activate', target),
  upgradeInstallation: (target) => ipcRenderer.invoke('installation:upgrade', target),
  uninstallInstallation: (target) => ipcRenderer.invoke('installation:uninstall', target),
  listTasks: () => ipcRenderer.invoke('task:list'),
  openInstalledPath: (payload) => ipcRenderer.invoke('workbench:open-path', payload),
  openTerminal: (taskId) => ipcRenderer.invoke('workbench:terminal', taskId),
  copyText: (text) => ipcRenderer.invoke('workbench:copy', text),
  verifyInstalledTool: (payload) => ipcRenderer.invoke('workbench:verify', payload),
  getDatabaseStatus: (payload) => ipcRenderer.invoke('database:status', payload),
  controlDatabase: (payload) => ipcRenderer.invoke('database:control', payload),
  loadBootstrap: () => ipcRenderer.invoke('bootstrap:load'),
  listTemplates: () => ipcRenderer.invoke('template:list'),
  listNodeLtsVersions: () => ipcRenderer.invoke('node:list-lts-versions'),
  listJavaLtsVersions: () => ipcRenderer.invoke('java:list-lts-versions'),
  listPythonVersions: () => ipcRenderer.invoke('python:list-versions'),
  listGitVersions: () => ipcRenderer.invoke('git:list-versions'),
  listMysqlVersions: () => ipcRenderer.invoke('mysql:list-versions'),
  listRedisVersions: () => ipcRenderer.invoke('redis:list-versions'),
  listMavenVersions: () => ipcRenderer.invoke('maven:list-versions'),
  runPrecheck: (payload) => ipcRenderer.invoke('task:precheck', payload),
  createTask: (payload) => ipcRenderer.invoke('task:create', payload),
  startTask: (taskId) => ipcRenderer.invoke('task:start', taskId),
  cancelTask: (taskId) => ipcRenderer.invoke('task:cancel', taskId),
  retryPlugin: (taskId, pluginId) => ipcRenderer.invoke('task:retry-plugin', { taskId, pluginId }),
  cleanupEnvironment: (detection) => ipcRenderer.invoke('environment:cleanup', detection),
  cleanupEnvironments: (detections) => ipcRenderer.invoke('environment:cleanup-batch', detections),
  planCleanupEnvironments: (detections) =>
    ipcRenderer.invoke('environment:cleanup-plan', detections),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('dialog:pick-directory', { defaultPath }),
  pickPluginImportPath: () => ipcRenderer.invoke('dialog:pick-plugin-import'),
  importPluginFromPath: (pluginPath) => ipcRenderer.invoke('plugin:import', { path: pluginPath }),
  previewEnvChanges: (changes) => ipcRenderer.invoke('environment:preview-changes', changes),
  applyEnvChanges: (payload) => ipcRenderer.invoke('environment:apply-changes', payload),
  // 快照管理
  listSnapshots: () => ipcRenderer.invoke('snapshot:list'),
  createSnapshot: (payload) => ipcRenderer.invoke('snapshot:create', payload),
  deleteSnapshot: (snapshotId) => ipcRenderer.invoke('snapshot:delete', snapshotId),
  // 回滚
  suggestRollback: (payload) => ipcRenderer.invoke('rollback:suggest', payload),
  executeRollback: (payload) => ipcRenderer.invoke('rollback:execute', payload),
  // 增强预检
  runEnhancedPrecheck: (pluginResults) =>
    ipcRenderer.invoke('precheck:enhanced', { pluginResults }),
  // 日志
  writeLog: (entry) => ipcRenderer.invoke('log:write', entry),
  exportLogs: (format) => ipcRenderer.invoke('log:export', format),
  onTaskProgress: (callback) => {
    taskProgressListener = callback
    if (!taskProgressBridgeRegistered) {
      // 底层 channel 只注册一次；后续订阅仅替换回调引用。
      ipcRenderer.on('task:progress', (_event, data: TaskProgressEvent) => {
        taskProgressListener?.(data)
      })
      taskProgressBridgeRegistered = true
    }
  },
  removeTaskProgressListener: () => {
    // removeAllListeners 清理本通道，防止页面卸载后仍向已销毁组件推送。
    taskProgressListener = undefined
    ipcRenderer.removeAllListeners('task:progress')
    taskProgressBridgeRegistered = false
  },
}

contextBridge.exposeInMainWorld('envSetup', api)
