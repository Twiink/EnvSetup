/**
 * 注册渲染层可调用的模板、任务、快照与回滚 IPC 接口。
 */

import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import type { OpenDialogOptions, SaveDialogOptions } from 'electron'
import { stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { getMainWindow } from '../index'
import { ensureAppPaths } from '../core/appPaths'
import { buildExportContent, logInfo, logWarn, writeLog } from '../core/appLogger'
import { applyEnvChanges, previewEnvChanges } from '../core/envPersistence'
import {
  cleanupDetectedEnvironment,
  cleanupDetectedEnvironments,
  collectCleanupTrackedPaths,
} from '../core/environment'
import { collectPluginInstallPaths } from '../core/installTracking'
import { resumeDatabasesInPaths, stopDatabasesInPaths } from '../core/databaseService'
import { applyInstallDefaults } from '../core/installDefaults'
import { inspectRuntimeRequirements } from '../core/runtimeRequirements'
import { controlManagedDatabase, validateDatabaseTarget } from '../core/databaseControl'
import { getDatabaseStatus } from '../core/databaseService'
import { resolveDryRun } from '../core/executionMode'
import { runPrecheck as runEnhancedPrecheck } from '../core/enhancedPrecheck'
import { listNodeLtsVersions as fetchNodeLtsVersions } from '../core/nodeVersions'
import { listJavaLtsVersions as fetchJavaLtsVersions } from '../core/javaVersions'
import { listPythonVersions as fetchPythonVersions } from '../core/pythonVersions'
import { listGitVersions as fetchGitVersions } from '../core/gitVersions'
import { listMysqlVersions as fetchMysqlVersions } from '../core/mysqlVersions'
import { listRedisVersions as fetchRedisVersions } from '../core/redisVersions'
import { listMavenVersions as fetchMavenVersions } from '../core/mavenVersions'
import {
  importPluginFromDirectory,
  importPluginFromZip,
  listImportedPluginsFromRegistry,
  loadPluginLifecycle,
} from '../core/plugin'
import { buildRuntimePrecheckInput, runPrecheck } from '../core/precheck'
import { executeRollback, suggestRollbackSnapshots } from '../core/rollback'
import { createRuntimeCache } from '../core/runtimeCache'
import { resolveTemplatePathDefaults, resolveTemplatePathValues } from '../core/userPaths'
import {
  createSnapshot,
  deleteSnapshot,
  loadSnapshot,
  loadSnapshotMeta,
  markSnapshotDeletable,
  saveSnapshotMeta,
  updateSnapshotMeta,
} from '../core/snapshot'
import {
  cancelTask,
  createTask,
  executeTask,
  loadTask,
  prepareTaskPluginRetry,
  persistTask,
  type PluginRegistry,
} from '../core/task'
import {
  buildImportedPluginTemplate,
  loadTemplatesFromDirectory,
  mapTemplateValuesToPluginParams,
} from '../core/template'
import type {
  BootstrapData,
  DetectedEnvironment,
  EnvChange,
  FailureAnalysis,
  ImportedPluginRegistration,
  InstallTask,
  LogExportFormat,
  LogLevel,
  PluginInstallResult,
  Primitive,
  ResolvedTemplate,
  TaskProgressEvent,
} from '../core/contracts'
import nodeEnvPlugin from '../plugins/nodeEnvPlugin'
import javaEnvPlugin from '../plugins/javaEnvPlugin'
import pythonEnvPlugin from '../plugins/pythonEnvPlugin'
import gitEnvPlugin from '../plugins/gitEnvPlugin'
import mysqlEnvPlugin from '../plugins/mysqlEnvPlugin'
import redisEnvPlugin from '../plugins/redisEnvPlugin'
import mavenEnvPlugin from '../plugins/mavenEnvPlugin'
import { normalizeLocale } from '../../shared/locale'

const BUILTIN_TEMPLATE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/templates',
)
const BUILTIN_PLUGINS: PluginRegistry = {
  'node-env': nodeEnvPlugin,
  'java-env': javaEnvPlugin,
  'python-env': pythonEnvPlugin,
  'git-env': gitEnvPlugin,
  'mysql-env': mysqlEnvPlugin,
  'redis-env': redisEnvPlugin,
  'maven-env': mavenEnvPlugin,
}

const TEMPLATE_CACHE_TTL_MS = 60_000
const VERSION_CACHE_TTL_MS = 5 * 60_000
const BOOTSTRAP_CACHE_TTL_MS = 60_000
const PRECHECK_CACHE_TTL_MS = 15_000
const PRECHECK_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'JAVA_HOME',
  'SDKMAN_DIR',
  'CONDA_PREFIX',
  'VIRTUAL_ENV',
  'PYENV_ROOT',
  'NVM_DIR',
  'NVM_HOME',
  'NVM_SYMLINK',
  'npm_config_prefix',
  'GIT_HOME',
  'SCOOP',
  'MYSQL_HOME',
  'REDIS_HOME',
  'MAVEN_HOME',
  'M2_HOME',
] as const

const templatesCache = createRuntimeCache<ResolvedTemplate[]>()
const versionsCache = createRuntimeCache<string[]>()
const bootstrapCache = createRuntimeCache<BootstrapData>()
const precheckCache =
  createRuntimeCache<ReturnType<typeof runPrecheck> extends Promise<infer T> ? T : never>()
// 主进程缓存只保存派生数据，安装/清理/回滚后统一失效，避免界面继续读到旧状态。

const taskCache = new Map<string, InstallTask>()
const runningTaskControllers = new Map<string, AbortController>()
const runningTaskExecutions = new Map<string, Promise<InstallTask>>()
let ipcRegistered = false

function showOpenDialog(options: OpenDialogOptions) {
  const parent = BrowserWindow.getFocusedWindow()
  return parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
}

function showSaveDialog(options: SaveDialogOptions) {
  const parent = BrowserWindow.getFocusedWindow()
  return parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options)
}

async function listTemplates(): Promise<ResolvedTemplate[]> {
  return templatesCache.getOrLoad('builtin-templates', TEMPLATE_CACHE_TTL_MS, async () => {
    const [paths, loadedTemplates] = await Promise.all([
      ensureAppPaths(),
      loadTemplatesFromDirectory(BUILTIN_TEMPLATE_DIR),
    ])
    // 内置模板的默认路径写成 `~/...`，展开后界面和目录选择框拿到的都是绝对路径。
    const builtinTemplates = loadedTemplates.map((template) =>
      resolveTemplatePathDefaults(applyInstallDefaults(template)),
    )
    const importedPlugins = await listImportedPluginsFromRegistry(paths.pluginsDir, {
      appVersion: app.getVersion(),
    })
    const importedTemplates = importedPlugins.map((plugin) =>
      buildImportedPluginTemplate(plugin.manifest, {
        dataRootDir: paths.rootDir,
      }),
    )

    return [...builtinTemplates, ...importedTemplates]
  })
}

function buildPrecheckEnvironmentFingerprint(): string {
  // 把预检依赖的关键环境变量折叠成指纹，环境变化后自动绕开旧缓存。
  return JSON.stringify(
    Object.fromEntries(PRECHECK_ENV_KEYS.map((key) => [key, process.env[key] ?? ''])),
  )
}

async function listNodeLtsVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('node-lts', VERSION_CACHE_TTL_MS, () => fetchNodeLtsVersions())
}

async function listJavaLtsVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('java-lts', VERSION_CACHE_TTL_MS, () => fetchJavaLtsVersions())
}

async function listPythonVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('python', VERSION_CACHE_TTL_MS, () => fetchPythonVersions())
}

async function listGitVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('git', VERSION_CACHE_TTL_MS, () =>
    fetchGitVersions(process.platform === 'win32' ? 'win32' : 'darwin'),
  )
}

async function listMysqlVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('mysql', VERSION_CACHE_TTL_MS, () => fetchMysqlVersions())
}

async function listRedisVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('redis', VERSION_CACHE_TTL_MS, () =>
    fetchRedisVersions(process.platform === 'win32' ? 'win32' : 'darwin'),
  )
}

async function listMavenVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('maven', VERSION_CACHE_TTL_MS, () => fetchMavenVersions())
}

async function loadBootstrap(): Promise<BootstrapData> {
  return bootstrapCache.getOrLoad('bootstrap', BOOTSTRAP_CACHE_TTL_MS, async () => {
    // 首屏把模板和版本列表一次性并发拉齐，减少 renderer 多次 IPC 往返。
    const [
      templates,
      nodeLtsVersions,
      javaLtsVersions,
      pythonVersions,
      gitVersions,
      mysqlVersions,
      redisVersions,
      mavenVersions,
    ] = await Promise.all([
      listTemplates(),
      listNodeLtsVersionsCached(),
      listJavaLtsVersionsCached(),
      listPythonVersionsCached(),
      listGitVersionsCached(),
      listMysqlVersionsCached(),
      listRedisVersionsCached(),
      listMavenVersionsCached(),
    ])

    return {
      templates,
      nodeLtsVersions,
      javaLtsVersions,
      pythonVersions,
      gitVersions,
      mysqlVersions,
      redisVersions,
      mavenVersions,
      loadedAt: new Date().toISOString(),
    }
  })
}

function clearRuntimeDerivedCaches(): void {
  precheckCache.clear()
  bootstrapCache.delete('bootstrap')
  templatesCache.clear()
}

function emitTaskProgress(event: TaskProgressEvent): void {
  if (event.taskSnapshot) {
    taskCache.set(event.taskSnapshot.id, event.taskSnapshot)
  }
  getMainWindow()?.webContents.send('task:progress', event)
}

async function getTemplate(templateId: string): Promise<ResolvedTemplate> {
  const template = (await listTemplates()).find((entry) => entry.id === templateId)
  if (!template) {
    throw new Error(`Unknown template: ${templateId}`)
  }
  return template
}

async function getTask(taskId: string, tasksDir: string): Promise<InstallTask> {
  return taskCache.get(taskId) ?? loadTask(taskId, tasksDir)
}

async function buildPluginRegistry(paths: { pluginsDir: string }): Promise<PluginRegistry> {
  const importedPlugins = await listImportedPluginsFromRegistry(paths.pluginsDir, {
    appVersion: app.getVersion(),
  })
  const importedRegistry: PluginRegistry = {}

  for (const plugin of importedPlugins) {
    const lifecycle = await loadPluginLifecycle(plugin)
    const versionKey = `${plugin.manifest.id}@${plugin.manifest.version}`
    importedRegistry[versionKey] = lifecycle

    if (!(plugin.manifest.id in importedRegistry)) {
      importedRegistry[plugin.manifest.id] = lifecycle
    }
  }

  return {
    ...BUILTIN_PLUGINS,
    ...importedRegistry,
  }
}

async function getExecutionOptions(paths: {
  tasksDir: string
  downloadCacheDir: string
  extractedCacheDir: string
  pluginsDir: string
}) {
  if (
    !resolveDryRun(app.isPackaged) &&
    process.platform !== 'darwin' &&
    process.platform !== 'win32'
  ) {
    throw new Error('Real installation supports macOS and Windows only.')
  }
  return {
    registry: await buildPluginRegistry(paths),
    platform: (process.platform === 'win32' ? 'win32' : 'darwin') as 'win32' | 'darwin',
    tasksDir: paths.tasksDir,
    dryRun: resolveDryRun(app.isPackaged),
    runtimeContext: {
      downloadCacheDir: paths.downloadCacheDir,
      extractedCacheDir: paths.extractedCacheDir,
    },
    onProgress: emitTaskProgress,
  }
}

function selectCleanupTargets(
  detections: DetectedEnvironment[] | undefined,
): DetectedEnvironment[] {
  const cleanupTargets = (Array.isArray(detections) ? detections : []).filter(
    (detection) => detection?.cleanupSupported,
  )
  if (cleanupTargets.length === 0) {
    throw new Error('No cleanup-supported environments were provided')
  }
  return cleanupTargets
}

function collectTaskTrackedPaths(task: InstallTask): string[] {
  return [
    ...new Set(
      task.plugins.flatMap((plugin) => {
        const candidates = collectPluginInstallPaths(
          plugin.pluginId,
          plugin.params,
          process.platform === 'win32' ? 'win32' : 'darwin',
        )
        if (typeof plugin.params.dataDir === 'string') candidates.push(plugin.params.dataDir)
        return candidates
      }),
    ),
  ]
}

function markTaskAsRunning(task: InstallTask): InstallTask {
  const now = new Date().toISOString()
  return {
    ...task,
    status: 'running',
    startedAt: task.startedAt ?? now,
    updatedAt: now,
    finishedAt: undefined,
    resultLevel: undefined,
    rollbackSuggestions: undefined,
    plugins: task.plugins.map((plugin) => ({
      ...plugin,
      finishedAt: plugin.status === 'failed' ? undefined : plugin.finishedAt,
    })),
  }
}

async function finalizeBackgroundTask(
  task: InstallTask,
  paths: { snapshotsDir: string; tasksDir: string },
): Promise<InstallTask> {
  let nextTask = task

  if (nextTask.status === 'succeeded' && nextTask.snapshotId) {
    try {
      await markSnapshotDeletable(paths.snapshotsDir, nextTask.snapshotId)
    } catch (err) {
      logWarn('ipc', 'markSnapshotDeletable failed', {
        snapshotId: nextTask.snapshotId,
        error: String(err),
      })
    }
  }

  if (
    (nextTask.status === 'failed' || nextTask.status === 'partially_succeeded') &&
    nextTask.snapshotId
  ) {
    try {
      const rollbackSuggestions = await suggestRollbackSnapshots(paths.snapshotsDir, nextTask.id)
      nextTask = { ...nextTask, rollbackSuggestions }
    } catch (err) {
      logWarn('ipc', 'suggestRollbackSnapshots failed', { taskId: nextTask.id, error: String(err) })
    }
  }

  taskCache.set(nextTask.id, nextTask)
  await persistTask(nextTask, paths.tasksDir)
  emitTaskProgress({
    taskId: nextTask.id,
    pluginId: 'task',
    type: 'task_done',
    message: `Task ${nextTask.status}`,
    timestamp: new Date().toISOString(),
    taskSnapshot: nextTask,
  })

  return nextTask
}

async function beginTaskExecution(options: {
  task: InstallTask
  paths: Awaited<ReturnType<typeof ensureAppPaths>>
  pluginFilter?: string
}): Promise<InstallTask> {
  const executionOptions = await getExecutionOptions(options.paths)
  if (!executionOptions.dryRun) {
    const requirements = await inspectRuntimeRequirements(
      options.task,
      options.task.params,
      executionOptions.platform,
    )
    const errors = [...requirements.dependencyErrors, ...requirements.versionErrors]
    if (errors.length) throw new Error(errors.join('\n'))
  }
  const controller = new AbortController()
  const runningTask = markTaskAsRunning(options.task)

  taskCache.set(runningTask.id, runningTask)
  await persistTask(runningTask, options.paths.tasksDir)

  const execution = executeTask({
    task: runningTask,
    ...executionOptions,
    pluginFilter: options.pluginFilter,
    abortSignal: controller.signal,
    emitTaskDone: false,
    applyEnvironment: async (result, pluginId) => {
      if (result.executionMode === 'real_run') {
        await applyEnvChanges({
          changes: result.envChanges,
          platform: process.platform === 'win32' ? 'win32' : 'darwin',
          blockId: pluginId,
          dryRun: false,
        })
      }
    },
  })
    .then(async (nextTask) =>
      finalizeBackgroundTask(
        {
          ...nextTask,
          snapshotId: runningTask.snapshotId,
        },
        options.paths,
      ),
    )
    .catch(async (error) => {
      const failedTask: InstallTask = {
        ...runningTask,
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        finishedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        plugins: runningTask.plugins.map((plugin) =>
          plugin.status === 'not_started' || plugin.status === 'running'
            ? {
                ...plugin,
                status: 'failed',
                errorCode: controller.signal.aborted ? 'USER_CANCELLED' : 'PLUGIN_EXECUTION_FAILED',
                error: error instanceof Error ? error.message : String(error),
                finishedAt: new Date().toISOString(),
              }
            : plugin,
        ),
      }

      return finalizeBackgroundTask(failedTask, options.paths)
    })
    .finally(() => {
      runningTaskControllers.delete(runningTask.id)
      runningTaskExecutions.delete(runningTask.id)
    })

  runningTaskControllers.set(runningTask.id, controller)
  runningTaskExecutions.set(runningTask.id, execution)

  return runningTask
}

export function registerIpcHandlers(): void {
  if (ipcRegistered) {
    return
  }

  ipcRegistered = true
  ipcMain.handle('database:status', async (_event, payload) => {
    const { tool, dataDir } = validateDatabaseTarget(payload)
    return getDatabaseStatus(tool, dataDir)
  })
  ipcMain.handle('database:control', async (_event, payload) => {
    if (runningTaskExecutions.size > 0)
      throw new Error('请等待安装任务结束 / Wait for the installation task to finish.')
    return controlManagedDatabase(payload)
  })

  ipcMain.handle('bootstrap:load', async () => loadBootstrap())
  ipcMain.handle('template:list', async () => listTemplates())
  ipcMain.handle('node:list-lts-versions', async () => listNodeLtsVersionsCached())
  ipcMain.handle('java:list-lts-versions', async () => listJavaLtsVersionsCached())
  ipcMain.handle('python:list-versions', async () => listPythonVersionsCached())
  ipcMain.handle('git:list-versions', async () => listGitVersionsCached())
  ipcMain.handle('mysql:list-versions', async () => listMysqlVersionsCached())
  ipcMain.handle('redis:list-versions', async () => listRedisVersionsCached())
  ipcMain.handle('maven:list-versions', async () => listMavenVersionsCached())
  ipcMain.handle('environment:cleanup', async (_event, detection: DetectedEnvironment) => {
    logInfo('ipc', 'environment:cleanup', { tool: detection.tool, path: detection.path })
    // 与安装任务一致：开发模式默认只生成清理计划，设置 ENVSETUP_REAL_RUN=1 才会真正删除。
    const dryRun = resolveDryRun(app.isPackaged)
    const result = await cleanupDetectedEnvironment(detection, { dryRun })
    if (!dryRun) {
      clearRuntimeDerivedCaches()
    }
    return result
  })
  ipcMain.handle('environment:cleanup-plan', async (_event, detections: DetectedEnvironment[]) => {
    logInfo('ipc', 'environment:cleanup-plan', { count: detections?.length ?? 0 })
    // 只计算清理计划，供界面在真正删除前列出将要删除的路径和命令。
    return cleanupDetectedEnvironments(selectCleanupTargets(detections), { dryRun: true })
  })
  ipcMain.handle('environment:cleanup-batch', async (_event, detections: DetectedEnvironment[]) => {
    logInfo('ipc', 'environment:cleanup-batch', { count: detections?.length ?? 0 })
    const cleanupTargets = selectCleanupTargets(detections)

    if (resolveDryRun(app.isPackaged)) {
      // dry-run 不删除任何内容，因此也不需要回滚快照。
      return cleanupDetectedEnvironments(cleanupTargets, { dryRun: true })
    }

    const paths = await ensureAppPaths()
    const trackedPaths = await collectCleanupTrackedPaths(cleanupTargets)
    const stopped = await stopDatabasesInPaths(trackedPaths)
    // 快照失败会直接抛错：没有备份时不执行清理。
    let snapshot: Awaited<ReturnType<typeof createSnapshot>>
    try {
      snapshot = await createSnapshot({
        baseDir: paths.snapshotsDir,
        taskId: `cleanup-${Date.now()}`,
        type: 'manual',
        label: 'cleanup-backup',
        trackedPaths,
      })
      await updateSnapshotMeta(paths.snapshotsDir, snapshot)
    } catch (error) {
      await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
      throw error
    }

    const cleanupResult = await cleanupDetectedEnvironments(cleanupTargets, { dryRun: false })
    clearRuntimeDerivedCaches()
    return {
      snapshotId: snapshot.id,
      ...cleanupResult,
    }
  })
  ipcMain.handle('environment:preview-changes', async (_event, changes: EnvChange[]) =>
    previewEnvChanges(changes ?? []),
  )
  ipcMain.handle(
    'environment:apply-changes',
    async (_event, payload: { changes: EnvChange[]; blockId?: string }) => {
      if (!Array.isArray(payload?.changes)) {
        throw new Error('changes must be an array')
      }

      const dryRun = resolveDryRun(app.isPackaged)
      logInfo('ipc', 'environment:apply-changes', {
        count: payload.changes.length,
        blockId: payload.blockId,
        dryRun,
      })
      const result = await applyEnvChanges({
        changes: payload.changes,
        platform: (process.platform === 'win32' ? 'win32' : 'darwin') as 'win32' | 'darwin',
        blockId: payload.blockId,
        dryRun,
      })
      if (!dryRun) {
        clearRuntimeDerivedCaches()
      }
      return result
    },
  )

  ipcMain.handle(
    'task:precheck',
    async (
      _event,
      payload: { templateId: string; values: Record<string, Primitive>; locale: string },
    ) => {
      const normalizedLocale = normalizeLocale(payload.locale)
      const cacheKey = JSON.stringify({
        templateId: payload.templateId,
        values: payload.values,
        locale: normalizedLocale,
        environment: buildPrecheckEnvironmentFingerprint(),
      })

      return precheckCache.getOrLoad(cacheKey, PRECHECK_CACHE_TTL_MS, async () => {
        const [template, paths] = await Promise.all([
          getTemplate(payload.templateId),
          ensureAppPaths(),
        ])
        const values = resolveTemplatePathValues(template, payload.values)
        const input = await buildRuntimePrecheckInput(template, values, {
          downloadCacheDir: paths.downloadCacheDir,
        })
        return runPrecheck(input, normalizedLocale)
      })
    },
  )

  ipcMain.handle(
    'task:create',
    async (
      _event,
      payload: {
        templateId: string
        values: Record<string, Primitive>
        precheck?: InstallTask['precheck']
        locale: string
        rollbackBaseSnapshotId?: string
      },
    ) => {
      logInfo('ipc', 'task:create', { templateId: payload.templateId, values: payload.values })
      const [paths, template] = await Promise.all([
        ensureAppPaths(),
        getTemplate(payload.templateId),
      ])
      // 插件拿到的安装目录必须是绝对路径，否则会随主进程的工作目录变化。
      const values = resolveTemplatePathValues(template, payload.values)
      const task = createTask({
        templateId: template.id,
        templateVersion: template.version,
        locale: normalizeLocale(payload.locale),
        params: values,
        rollbackBaseSnapshotId: payload.rollbackBaseSnapshotId,
        precheck: payload.precheck,
        plugins: template.plugins.map((plugin) => ({
          pluginId: plugin.pluginId,
          version: plugin.version,
          params: mapTemplateValuesToPluginParams(plugin.pluginId, values),
        })),
      })

      taskCache.set(task.id, task)
      await persistTask(task, paths.tasksDir)

      return task
    },
  )

  ipcMain.handle('task:start', async (_event, taskId: string) => {
    logInfo('ipc', 'task:start', { taskId })
    const paths = await ensureAppPaths()
    const task = await getTask(taskId, paths.tasksDir)

    if (runningTaskExecutions.has(task.id)) {
      return taskCache.get(task.id) ?? task
    }

    // 任务开始前创建快照，收集各插件会写入的路径
    const pluginTrackedPaths = collectTaskTrackedPaths(task)
    const pendingTrackedPaths = collectTaskTrackedPaths({
      ...task,
      plugins: task.plugins.filter((plugin) => plugin.status !== 'verified_success'),
    })
    const stopped = !resolveDryRun(app.isPackaged)
      ? await stopDatabasesInPaths(pendingTrackedPaths)
      : []

    let snapshotId: string | undefined
    try {
      if (task.snapshotId) {
        await loadSnapshot(paths.snapshotsDir, task.snapshotId)
        snapshotId = task.snapshotId
      } else {
        const snapshot = await createSnapshot({
          baseDir: paths.snapshotsDir,
          taskId: task.id,
          type: 'auto',
          trackedPaths: [...new Set(pluginTrackedPaths)],
        })
        await updateSnapshotMeta(paths.snapshotsDir, snapshot)
        snapshotId = snapshot.id
      }
    } catch (err) {
      await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
      throw new Error(`Cannot start installation without a rollback snapshot: ${String(err)}`)
    }

    try {
      return await beginTaskExecution({
        task: {
          ...task,
          snapshotId,
        },
        paths,
      })
    } catch (error) {
      await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
      throw error
    }
  })

  ipcMain.handle('task:cancel', async (_event, taskId: string) => {
    logInfo('ipc', 'task:cancel', { taskId })
    const paths = await ensureAppPaths()
    runningTaskControllers.get(taskId)?.abort()
    const task = await getTask(taskId, paths.tasksDir)
    const nextTask = await cancelTask({ task, tasksDir: paths.tasksDir })
    taskCache.set(nextTask.id, nextTask)
    return nextTask
  })

  ipcMain.handle(
    'task:retry-plugin',
    async (_event, payload: { taskId: string; pluginId: string }) => {
      logInfo('ipc', 'task:retry-plugin', { taskId: payload.taskId, pluginId: payload.pluginId })
      const paths = await ensureAppPaths()
      const task = await getTask(payload.taskId, paths.tasksDir)
      if (runningTaskExecutions.has(task.id))
        throw new Error('The installation task is already running.')
      const nextTask = await prepareTaskPluginRetry({
        task,
        pluginId: payload.pluginId,
        tasksDir: paths.tasksDir,
      })

      const stopped = !resolveDryRun(app.isPackaged)
        ? await stopDatabasesInPaths(
            collectTaskTrackedPaths({
              ...nextTask,
              plugins: nextTask.plugins.filter((plugin) => plugin.pluginId === payload.pluginId),
            }),
          )
        : []
      try {
        return await beginTaskExecution({
          task: {
            ...nextTask,
            snapshotId: task.snapshotId,
          },
          paths,
          pluginFilter: payload.pluginId,
        })
      } catch (error) {
        await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
        throw error
      }
    },
  )

  ipcMain.handle('plugin:import', async (_event, payload: { path: string }) => {
    logInfo('ipc', 'plugin:import', { path: payload.path })
    const paths = await ensureAppPaths()
    const pathStat = await stat(payload.path)
    let importedPlugin

    if (pathStat.isDirectory()) {
      importedPlugin = await importPluginFromDirectory(payload.path, {
        registryDir: paths.pluginsDir,
        appVersion: app.getVersion(),
      })
    } else if (extname(payload.path).toLowerCase() === '.zip') {
      importedPlugin = await importPluginFromZip(payload.path, paths.pluginStagingDir, {
        registryDir: paths.pluginsDir,
        appVersion: app.getVersion(),
      })
    } else {
      throw new Error(`Unsupported plugin import path: ${payload.path}`)
    }

    clearRuntimeDerivedCaches()
    return {
      ...importedPlugin,
      templateId: `imported-${importedPlugin.manifest.id}-${importedPlugin.manifest.version}`,
    } satisfies ImportedPluginRegistration
  })

  ipcMain.handle('dialog:pick-directory', async (_event, payload?: { defaultPath?: string }) => {
    const result = await showOpenDialog({
      defaultPath: payload?.defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    })

    return result.canceled ? undefined : result.filePaths[0]
  })

  ipcMain.handle('dialog:pick-plugin-import', async () => {
    const result = await showOpenDialog({
      properties: ['openFile', 'openDirectory'],
      filters: [
        {
          name: 'Plugin bundle',
          extensions: ['zip'],
        },
      ],
    })

    return result.canceled ? undefined : result.filePaths[0]
  })

  // 快照管理
  ipcMain.handle('snapshot:list', async () => {
    const paths = await ensureAppPaths()
    return loadSnapshotMeta(paths.snapshotsDir)
  })

  ipcMain.handle(
    'snapshot:create',
    async (_event, payload: { taskId?: string; label?: string }) => {
      logInfo('ipc', 'snapshot:create', { taskId: payload.taskId, label: payload.label })
      if (!payload.taskId) {
        throw new Error('taskId is required to create a snapshot')
      }
      const paths = await ensureAppPaths()
      // 手动快照优先复用任务缓存中的追踪路径，保证快照范围与安装过程一致。
      const cachedTask = taskCache.get(payload.taskId)
      const manualTrackedPaths = cachedTask ? collectTaskTrackedPaths(cachedTask) : []
      const stopped = await stopDatabasesInPaths(manualTrackedPaths)
      try {
        const snapshot = await createSnapshot({
          baseDir: paths.snapshotsDir,
          taskId: payload.taskId,
          type: 'manual',
          label: payload.label,
          trackedPaths: manualTrackedPaths,
        })
        await updateSnapshotMeta(paths.snapshotsDir, snapshot)
        return snapshot
      } finally {
        await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
      }
    },
  )

  ipcMain.handle('snapshot:delete', async (_event, snapshotId: string) => {
    logInfo('ipc', 'snapshot:delete', { snapshotId })
    const paths = await ensureAppPaths()
    await deleteSnapshot(paths.snapshotsDir, snapshotId)
    // 同步移除 meta 中的条目，保证列表与磁盘一致
    const meta = await loadSnapshotMeta(paths.snapshotsDir)
    meta.snapshots = meta.snapshots.filter((s) => s.id !== snapshotId)
    await saveSnapshotMeta(paths.snapshotsDir, meta)
  })

  // 回滚
  ipcMain.handle(
    'rollback:suggest',
    async (_event, payload: { taskId: string; failureAnalysis?: FailureAnalysis }) => {
      const paths = await ensureAppPaths()
      return suggestRollbackSnapshots(paths.snapshotsDir, payload.taskId, payload.failureAnalysis)
    },
  )

  ipcMain.handle(
    'rollback:execute',
    async (
      _event,
      payload: { snapshotId: string; trackedPaths?: string[]; installPaths?: string[] },
    ) => {
      logInfo('ipc', 'rollback:execute', { snapshotId: payload.snapshotId })
      const paths = await ensureAppPaths()
      let rollbackCommands: string[] = []
      let targetSnapshotId = payload.snapshotId
      let skipRollbackCommands = false

      try {
        const snapshot = await loadSnapshot(paths.snapshotsDir, payload.snapshotId)
        const task = await getTask(snapshot.taskId, paths.tasksDir)
        if (task.rollbackBaseSnapshotId && task.snapshotId === payload.snapshotId) {
          // 如果当前失败任务是建立在清理快照之上的，则回滚到清理前的基线快照。
          targetSnapshotId = task.rollbackBaseSnapshotId
          skipRollbackCommands = true
        }
        rollbackCommands = [
          ...new Set(task.plugins.flatMap((plugin) => plugin.lastResult?.rollbackCommands ?? [])),
        ]
      } catch {
        rollbackCommands = []
      }

      const rollbackResult = await executeRollback(
        paths.snapshotsDir,
        targetSnapshotId,
        payload.trackedPaths ?? [],
        payload.installPaths,
        {
          dryRun: resolveDryRun(app.isPackaged),
          rollbackCommands,
          skipRollbackCommands,
        },
      )
      clearRuntimeDerivedCaches()
      return rollbackResult
    },
  )

  // 增强预检
  ipcMain.handle(
    'precheck:enhanced',
    async (
      _event,
      payload: { pluginResults: PluginInstallResult[]; installedVersions?: Record<string, string> },
    ) => {
      return runEnhancedPrecheck(payload.pluginResults, payload.installedVersions)
    },
  )

  // 日志
  ipcMain.handle(
    'log:write',
    async (
      _event,
      entry: {
        level: LogLevel
        source: string
        message: string
        context?: Record<string, unknown>
      },
    ) => {
      writeLog(entry)
    },
  )

  ipcMain.handle('log:export', async (_event, format: LogExportFormat) => {
    const ext = format === 'json' ? 'json' : 'log'
    const dateStr = new Date().toISOString().slice(0, 10)
    const defaultName = `envsetup-logs-${dateStr}.${ext}`

    const result = await showSaveDialog({
      defaultPath: defaultName,
      filters: [
        format === 'json'
          ? { name: 'JSON', extensions: ['json'] }
          : { name: 'Log', extensions: ['log', 'txt'] },
      ],
    })

    if (result.canceled || !result.filePath) {
      return undefined
    }

    const content = await buildExportContent(format)
    await writeFile(result.filePath, content, 'utf8')

    const lines = content.split('\n').filter((l) => l.length > 0)
    const errorCount = lines.filter((l) => l.includes('[ERROR]')).length
    const infoCount = lines.length - errorCount

    logInfo('ipc', 'log:export', { format, filePath: result.filePath })

    return {
      filePath: result.filePath,
      totalEntries: lines.length,
      infoCount,
      errorCount,
    }
  })
}
