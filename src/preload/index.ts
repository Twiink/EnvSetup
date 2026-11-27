/**
 * 暴露给渲染层使用的安全 preload 桥接接口。
 */

import { contextBridge, ipcRenderer } from 'electron'

import type { EnvSetupApi, TaskProgressEvent } from '../main/core/contracts'

let taskProgressListener: ((event: TaskProgressEvent) => void) | undefined
// 渲染层始终只保留一个活动中的任务进度监听器，避免重复注册造成事件风暴。
let taskProgressBridgeRegistered = false

const api: EnvSetupApi = {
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
  runEnhancedPrecheck: (pluginResults) => ipcRenderer.invoke('precheck:enhanced', pluginResults),
  // 日志
  writeLog: (entry) => ipcRenderer.invoke('log:write', entry),
  exportLogs: (format) => ipcRenderer.invoke('log:export', format),
  onTaskProgress: (callback) => {
    taskProgressListener = callback
    if (!taskProgressBridgeRegistered) {
      ipcRenderer.on('task:progress', (_event, data: TaskProgressEvent) => {
        taskProgressListener?.(data)
      })
      taskProgressBridgeRegistered = true
    }
  },
  removeTaskProgressListener: () => {
    taskProgressListener = undefined
    ipcRenderer.removeAllListeners('task:progress')
    taskProgressBridgeRegistered = false
  },
}

contextBridge.exposeInMainWorld('envSetup', api)
