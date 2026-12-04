import { currentAppPlatform } from '../core/contracts'
/**
 * 主进程 IPC 注册层：渲染层能力的唯一安全入口。
 *
 * 每个 handler 负责把 renderer 传来的普通对象转换成受信任的内部调用：
 * 校验任务/数据目录、标准化语言、解析绝对路径、复用缓存，并在安装/清理/
 * 回滚后统一失效派生缓存。这里不实现安装细节，但决定哪些操作可并发、
 * 哪些必须等待任务结束，以及失败时如何持久化任务状态。
 *
 * preload 只暴露这里注册的通道；新增通道必须同步更新 contracts.EnvSetupApi。
 */

import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import type { OpenDialogOptions, SaveDialogOptions } from 'electron'
import { readFile, stat, writeFile, rename } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

import { getMainWindow } from '../index'
import { ensureAppPaths } from '../core/appPaths'
import { buildExportContent, logInfo, logWarn, writeLog } from '../core/appLogger'
import {
  applyEnvChanges,
  previewEnvChanges,
  removeManagedEnvironment,
} from '../core/envPersistence'
import { analyzeFailure } from '../core/failureAnalysis'
import { previewInstallation } from '../core/installationPreview'
import { verifyInstallation } from '../core/environmentHealth'
import {
  listSavedBundles,
  saveBundle,
  deleteBundle,
  validateBundle,
  portableBundle,
} from '../core/savedBundles'
import {
  activationCommands,
  activationTrackedPaths,
  activationEnvironment,
  assertInstallationExists,
  collectInstallations,
  installationPaths,
  uninstallPlan,
  packageActionCommand,
} from '../core/managedInstallations'
import { inspectInstalledPackage } from '../core/packageInstall'
import { executePlatformCommandWithElevationFallback } from '../core/elevation'
import { removeDatabaseAutostartsInPaths } from '../core/databaseService'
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
  listTasks,
  buildExecutionInput,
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
  BundleDraft,
  InstallationTarget,
} from '../core/contracts'
import nodeEnvPlugin from '../plugins/nodeEnvPlugin'
import javaEnvPlugin from '../plugins/javaEnvPlugin'
import pythonEnvPlugin from '../plugins/pythonEnvPlugin'
import gitEnvPlugin from '../plugins/gitEnvPlugin'
import mysqlEnvPlugin from '../plugins/mysqlEnvPlugin'
import redisEnvPlugin from '../plugins/redisEnvPlugin'
import mavenEnvPlugin from '../plugins/mavenEnvPlugin'
import { normalizeLocale } from '../../shared/locale'
import { composeTemplates } from '../../shared/bundles'
import { validateResolvedTemplateValues } from '../../shared/templateFields'
import { sanitizeLog } from '../core/logger'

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

// 缓存只覆盖可重建的派生数据；任务/快照等用户状态永远以磁盘 JSON 为准。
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
const taskPhases = new Map<string, TaskProgressEvent['phase']>()
const operations = new Set<Promise<unknown>>()
let stopRequested = false
let ipcRegistered = false

export function hasActiveOperations() {
  return runningTaskExecutions.size > 0 || operations.size > 0
}
export async function stopActiveOperations() {
  stopRequested = true
  for (const controller of runningTaskControllers.values()) controller.abort()
  await Promise.allSettled([...operations, ...runningTaskExecutions.values()])
}
async function exclusiveOperation<T>(action: () => Promise<T>): Promise<T> {
  if (hasActiveOperations() || stopRequested)
    throw new Error('请等待当前操作结束 / Another operation is running.')
  const work = Promise.resolve().then(action)
  operations.add(work)
  try {
    return await work
  } finally {
    operations.delete(work)
  }
}

async function storeActiveInstallation(pluginId: string, taskId?: string) {
  const { rootDir } = await ensureAppPaths()
  const file = join(rootDir, 'active-installations.json')
  const active = await readActiveInstallations()
  if (taskId) active[pluginId] = taskId
  else delete active[pluginId]
  await writeFile(`${file}.tmp`, JSON.stringify(active), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}
async function readActiveInstallations(): Promise<Record<string, string>> {
  const { rootDir } = await ensureAppPaths()
  try {
    return JSON.parse(await readFile(join(rootDir, 'active-installations.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}
function updateProcessEnvironment(changes: EnvChange[]) {
  for (const change of changes) {
    if (change.kind === 'env') process.env[change.key] = change.value
    if (change.kind === 'path') {
      const separator = process.platform === 'win32' ? ';' : ':'
      process.env.PATH = [
        change.value,
        ...(process.env.PATH ?? '').split(separator).filter((entry) => entry !== change.value),
      ].join(separator)
    }
  }
}

async function refreshTaskEnvironment(taskId: string): Promise<InstallTask> {
  const paths = await ensureAppPaths()
  let task = await getTask(taskId, paths.tasksDir)
  const options = await getExecutionOptions(paths)
  for (const plugin of task.plugins) {
    if (plugin.lastResult?.executionMode !== 'real_run' || plugin.health?.status === 'removed')
      continue
    const health = await verifyInstallation(task, plugin, options.registry, options.platform)
    task = {
      ...task,
      updatedAt: new Date().toISOString(),
      plugins: task.plugins.map((entry) =>
        entry.pluginId === plugin.pluginId ? { ...entry, health } : entry,
      ),
    }
  }
  await persistTask(task, paths.tasksDir)
  emitTaskProgress({
    taskId: task.id,
    pluginId: 'task',
    type: 'task_done',
    message: 'Environment refreshed',
    timestamp: task.updatedAt,
    taskSnapshot: task,
  })
  return task
}

/** 对话框优先依附当前聚焦窗口；无窗口时退化为全局对话框。 */
function showOpenDialog(options: OpenDialogOptions) {
  const parent = BrowserWindow.getFocusedWindow()
  return parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
}

/** 同 showOpenDialog，用于日志导出保存对话框。 */
function showSaveDialog(options: SaveDialogOptions) {
  const parent = BrowserWindow.getFocusedWindow()
  return parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options)
}

/**
 * 加载内置模板并合并导入插件模板。
 *
 * 模板默认值先按平台补全，再展开 `~`，确保 renderer 显示和任务参数都是
 * 绝对路径；导入模板放在内置模板之后，避免覆盖同 ID 的内置资源。
 */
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

/** 把预检依赖的环境变量折叠成稳定指纹，用于缓存键区分不同机器状态。 */
function buildPrecheckEnvironmentFingerprint(): string {
  // 把预检依赖的关键环境变量折叠成指纹，环境变化后自动绕开旧缓存。
  return JSON.stringify(
    Object.fromEntries(PRECHECK_ENV_KEYS.map((key) => [key, process.env[key] ?? ''])),
  )
}

/** 版本 API 结果在短时间内共享，减少对官方站点的请求和首屏延迟。 */
async function listNodeLtsVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('node-lts', VERSION_CACHE_TTL_MS, () => fetchNodeLtsVersions())
}

/** 缓存 Adoptium Java LTS 版本，避免首屏和预检重复请求。 */
async function listJavaLtsVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('java-lts', VERSION_CACHE_TTL_MS, () => fetchJavaLtsVersions())
}

/** 缓存 Python 可选版本；实际安装仍会重新校验安装器可用性。 */
async function listPythonVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('python', VERSION_CACHE_TTL_MS, () => fetchPythonVersions())
}

/** 按当前平台缓存 Git 版本列表。 */
async function listGitVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('git', VERSION_CACHE_TTL_MS, () =>
    fetchGitVersions(currentAppPlatform()),
  )
}

/** 缓存 MySQL 可选版本列表。 */
async function listMysqlVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('mysql', VERSION_CACHE_TTL_MS, () => fetchMysqlVersions())
}

/** 按当前平台缓存 Redis/Memurai 版本列表。 */
async function listRedisVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('redis', VERSION_CACHE_TTL_MS, () =>
    fetchRedisVersions(currentAppPlatform()),
  )
}

/** 缓存 Maven 可选版本列表。 */
async function listMavenVersionsCached(): Promise<string[]> {
  return versionsCache.getOrLoad('maven', VERSION_CACHE_TTL_MS, () => fetchMavenVersions())
}

/**
 * 首屏引导数据：模板与所有工具版本一次性返回。
 *
 * 各版本请求本身已独立缓存；这里再缓存整体结果，避免启动时模板加载和版本
 * 请求在多个 renderer 刷新之间重复执行。
 */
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
      platform: process.platform,
      arch: process.arch,
      executionMode: resolveDryRun(app.isPackaged) ? 'dry_run' : 'real_run',
    }
  })
}

/** 安装/清理/回滚改变系统状态后，清空模板、预检和首屏派生缓存。 */
function clearRuntimeDerivedCaches(): void {
  // 版本列表不随安装状态变化，因此只清模板/预检/首屏数据；
  // 下次渲染会重新检测环境，避免沿用“安装前”的结论。
  precheckCache.clear()
  bootstrapCache.delete('bootstrap')
  templatesCache.clear()
}

/** 把最新任务快照写入内存缓存，并广播给当前渲染窗口。 */
function emitTaskProgress(event: TaskProgressEvent): void {
  if (event.phase) taskPhases.set(event.taskId, event.phase)
  if (event.taskSnapshot) {
    taskCache.set(event.taskSnapshot.id, event.taskSnapshot)
  }
  getMainWindow()?.webContents.send('task:progress', {
    ...event,
    message: sanitizeLog(event.message),
    output: event.output === undefined ? undefined : sanitizeLog(event.output),
  })
}

/** 按 ID 获取模板；未知模板在进入任务前直接失败。 */
async function getTemplate(templateId: string): Promise<ResolvedTemplate> {
  const template = (await listTemplates()).find((entry) => entry.id === templateId)
  if (!template) {
    throw new Error(`Unknown template: ${templateId}`)
  }
  return template
}

async function getSelection(payload: { templateId: string; templateIds?: string[] }) {
  return payload.templateIds
    ? composeTemplates(await listTemplates(), payload.templateIds)
    : getTemplate(payload.templateId)
}

function validateSelection(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  locale: string,
) {
  const errors = validateResolvedTemplateValues(template, values, normalizeLocale(locale))
  if (Object.keys(errors).length)
    throw new Error(
      Object.entries(errors)
        .map(([key, value]) => `${key}: ${value}`)
        .join('\n'),
    )
}

function selectionValues(
  template: ResolvedTemplate,
  payload: { templateIds?: string[]; values: Record<string, Primitive> },
) {
  const values = payload.templateIds
    ? Object.fromEntries(
        Object.values(template.fields).map((field) => [
          field.key,
          Object.prototype.hasOwnProperty.call(payload.values, field.key)
            ? payload.values[field.key]
            : field.value,
        ]),
      )
    : payload.values
  return resolveTemplatePathValues(template, values)
}

/** 优先返回内存中最新任务，避免读回尚未落盘的进度快照。 */
async function getTask(taskId: string, tasksDir: string): Promise<InstallTask> {
  return taskCache.get(taskId) ?? loadTask(taskId, tasksDir)
}

/**
 * 合并内置插件与导入插件。
 *
 * 同时注册 `id@version` 与 `id`：前者保证任务使用导入时的精确版本，
 * 后者作为兼容回退。导入插件不会覆盖已注册的同名内置实现。
 */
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

/**
 * 构造一次任务执行所需的共享选项。
 *
 * 真实安装只允许 macOS/Windows；dry-run 可在开发环境运行。缓存目录通过
 * runtimeContext 传给插件，而不是污染任务参数或用户配置。
 */
async function getExecutionOptions(paths: {
  tasksDir: string
  downloadCacheDir: string
  extractedCacheDir: string
  pluginsDir: string
}) {
  if (
    !resolveDryRun(app.isPackaged) &&
    process.platform !== 'darwin' &&
    process.platform !== 'win32' &&
    process.platform !== 'linux'
  ) {
    throw new Error('Real installation supports macOS, Windows and Linux only.')
  }
  return {
    registry: await buildPluginRegistry(paths),
    platform: currentAppPlatform(),
    tasksDir: paths.tasksDir,
    dryRun: resolveDryRun(app.isPackaged),
    runtimeContext: {
      downloadCacheDir: paths.downloadCacheDir,
      extractedCacheDir: paths.extractedCacheDir,
    },
    onProgress: emitTaskProgress,
  }
}

/**
 * 过滤清理目标并拒绝空集合。
 *
 * renderer 可以提供检测项，但只有 cleanupSupported=true 的项能进入核心；
 * 否则一个被篡改的 detection 可能绕过路径安全判断。
 */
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

/** 汇总任务会修改的工具目录，并为数据库追加数据目录，供快照覆盖完整状态。 */
function collectTaskTrackedPaths(task: InstallTask): string[] {
  return [
    ...new Set(
      task.plugins.flatMap((plugin) => {
        const candidates = collectPluginInstallPaths(
          plugin.pluginId,
          plugin.params,
          currentAppPlatform(),
        )
        if (typeof plugin.params.dataDir === 'string') candidates.push(plugin.params.dataDir)
        return candidates
      }),
    ),
  ]
}

/**
 * 把任务标记为运行中，并清理上一次运行留下的完成/建议字段。
 *
 * 失败插件的 finishedAt 会被清空，让它有机会重新进入运行态；
 * 已验证插件保持原状态，以便全量执行时跳过。
 */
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

/**
 * 任务在后台完成后的统一收口。
 *
 * 成功任务把自动快照标记为可删除；失败/部分成功任务生成回滚建议。
 * 辅助操作失败只记录日志，不覆盖主任务结果。
 */
async function finalizeBackgroundTask(
  task: InstallTask,
  paths: { snapshotsDir: string; tasksDir: string },
): Promise<InstallTask> {
  let nextTask: InstallTask = {
    ...task,
    plugins: task.plugins.map((plugin) => {
      if (plugin.status === 'verified_success')
        return {
          ...plugin,
          failureAnalysis: undefined,
          health:
            plugin.lastResult?.executionMode === 'real_run'
              ? {
                  status: 'healthy' as const,
                  checkedAt: new Date().toISOString(),
                  checks: plugin.verifyResult?.checks ?? [],
                  version: plugin.verifyResult?.version,
                }
              : plugin.health,
        }
      if (
        task.status === 'paused' ||
        task.status === 'cancelled' ||
        !['failed', 'installed_unverified'].includes(plugin.status)
      )
        return plugin
      const analysis = analyzeFailure({
        ...(plugin.lastResult ?? {
          executionMode: 'dry_run',
          version: '',
          paths: {},
          envChanges: [],
          downloads: [],
          commands: [],
          logs: plugin.logs,
          summary: '',
        }),
        status: 'failed',
        error: plugin.error,
        errorCode: plugin.errorCode,
      })
      return {
        ...plugin,
        failureAnalysis: {
          ...analysis,
          message: sanitizeLog(analysis.message),
          detail: analysis.detail ? sanitizeLog(analysis.detail) : undefined,
        },
      }
    }),
  }
  for (const plugin of task.plugins) {
    if (plugin.status === 'verified_success' && plugin.lastResult?.executionMode === 'real_run')
      await storeActiveInstallation(plugin.pluginId, task.id)
  }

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
      const analysis = nextTask.plugins.find((plugin) => plugin.failureAnalysis)?.failureAnalysis
      const rollbackSuggestions = analysis
        ? await suggestRollbackSnapshots(paths.snapshotsDir, nextTask.id, analysis)
        : await suggestRollbackSnapshots(paths.snapshotsDir, nextTask.id)
      nextTask = { ...nextTask, rollbackSuggestions }
    } catch (err) {
      logWarn('ipc', 'suggestRollbackSnapshots failed', { taskId: nextTask.id, error: String(err) })
    }
  }

  await persistTask(nextTask, paths.tasksDir)
  return nextTask
}

/**
 * 启动一次后台任务执行。
 *
 * 返回前只完成“运行中”状态落盘，实际插件执行在 Promise 链中继续；
 * 通过 controller/execution Map 提供取消和并发保护。执行结果统一交给
 * finalizeBackgroundTask，避免 IPC 返回后状态丢失。
 */
async function beginTaskExecution(options: {
  task: InstallTask
  paths: Awaited<ReturnType<typeof ensureAppPaths>>
  pluginFilter?: string
}): Promise<InstallTask> {
  const executionOptions = await getExecutionOptions(options.paths)
  if (stopRequested) throw new Error('Application is closing')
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
          platform: currentAppPlatform(),
          blockId: pluginId,
          dryRun: false,
        })
        updateProcessEnvironment(result.envChanges)
        if (pluginId === 'java-env' && result.context?.javaManager === 'sdkman') {
          const javaHome = join(result.paths.sdkmanDir, 'candidates/java/current')
          process.env.JAVA_HOME = javaHome
          process.env.PATH = `${join(javaHome, 'bin')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`
        }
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
    .then((nextTask) => {
      // 界面收到完成通知后可以立即关闭，退出守卫此时必须看到任务已结束。
      emitTaskProgress({
        taskId: nextTask.id,
        pluginId: 'task',
        type: 'task_done',
        message: `Task ${nextTask.status}`,
        timestamp: new Date().toISOString(),
        taskSnapshot: nextTask,
      })
      return nextTask
    })

  runningTaskControllers.set(runningTask.id, controller)
  runningTaskExecutions.set(runningTask.id, execution)

  return runningTask
}

/**
 * 幂等注册全部 IPC handler。
 *
 * 应用激活时可能重复调用；用 `ipcRegistered` 防止 Electron 抛出
 * “handler already registered”。handler 内部才读取路径/模板，保证
 * app ready 后注册也能正常工作。
 */
export function registerIpcHandlers(): void {
  if (ipcRegistered) {
    return
  }

  ipcRegistered = true
  ipcMain.handle('bundle:list', async () =>
    listSavedBundles(join((await ensureAppPaths()).rootDir, 'bundles')),
  )
  ipcMain.handle('bundle:save', async (_event, draft: BundleDraft) =>
    saveBundle(join((await ensureAppPaths()).rootDir, 'bundles'), draft, await listTemplates()),
  )
  ipcMain.handle('bundle:delete', async (_event, id: string) =>
    deleteBundle(join((await ensureAppPaths()).rootDir, 'bundles'), id),
  )
  ipcMain.handle('bundle:export', async (_event, id: string) => {
    const bundle = (await listSavedBundles(join((await ensureAppPaths()).rootDir, 'bundles'))).find(
      (entry) => entry.id === id,
    )
    if (!bundle) throw new Error('Bundle not found')
    const result = await showSaveDialog({
      defaultPath: `${bundle.name.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, '_')}.envsetup.json`,
      filters: [{ name: 'EnvSetup bundle', extensions: ['json'] }],
    })
    if (result.canceled || !result.filePath) return false
    await writeFile(
      result.filePath,
      JSON.stringify(portableBundle(bundle, await listTemplates()), null, 2),
      { mode: 0o600 },
    )
    return true
  })
  ipcMain.handle('bundle:import', async () => {
    const result = await showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'EnvSetup bundle', extensions: ['json'] }],
    })
    if (result.canceled || !result.filePaths[0]) return undefined
    if ((await stat(result.filePaths[0])).size > 256_000)
      throw new Error('套装文件过大 / Bundle file is too large.')
    const input = JSON.parse(await readFile(result.filePaths[0], 'utf8'))
    const templates = await listTemplates()
    return saveBundle(
      join((await ensureAppPaths()).rootDir, 'bundles'),
      validateBundle(input, templates, true),
      templates,
    )
  })
  ipcMain.handle('workbench:refresh', async (_event, id: string) =>
    exclusiveOperation(() => refreshTaskEnvironment(id)),
  )
  ipcMain.handle('task:pause', async (_event, taskId: string) => {
    if (taskPhases.get(taskId) !== 'download' || !runningTaskControllers.has(taskId))
      throw new Error('当前步骤无法暂停，下载阶段可暂停 / Pause is available during downloads.')
    runningTaskControllers.get(taskId)!.abort('paused')
    return runningTaskExecutions.get(taskId)!
  })
  ipcMain.handle('installation:list', async () => {
    const paths = await ensureAppPaths()
    const tasks = (await listTasks(paths.tasksDir)).map((task) => taskCache.get(task.id) ?? task)
    const platform = currentAppPlatform()
    const entries = collectInstallations(tasks, platform, await readActiveInstallations())
    for (const entry of entries) {
      if (
        entry.health?.status !== 'removed' &&
        entry.paths.length &&
        !(await stat(entry.paths[0]).catch(() => undefined))?.isDirectory()
      )
        entry.health = {
          status: 'unhealthy',
          checkedAt: new Date().toISOString(),
          checks: ['安装目录不存在 / Installation directory is missing.'],
        }
    }
    return entries
  })
  ipcMain.handle('installation:activate', async (_event, target: InstallationTarget) =>
    exclusiveOperation(async () => {
      const paths = await ensureAppPaths()
      const task = await getTask(target.taskId, paths.tasksDir)
      const plugin = task.plugins.find((entry) => entry.pluginId === target.pluginId)
      if (
        !plugin ||
        plugin.lastResult?.executionMode !== 'real_run' ||
        plugin.health?.status === 'removed'
      )
        throw new Error('No real installation is available')
      if (['mysql-env', 'redis-env'].includes(plugin.pluginId))
        throw new Error(
          '数据库版本通过服务配置管理 / Manage database versions through their service settings.',
        )
      const options = await getExecutionOptions(paths)
      await assertInstallationExists(plugin, options.platform)
      const commands = activationCommands(plugin, options.platform)
      if (options.dryRun)
        return {
          executionMode: 'dry_run',
          message: '已生成切换计划 / Activation plan prepared.',
          commands,
        }
      const snapshot = await createSnapshot({
        baseDir: paths.snapshotsDir,
        taskId: task.id,
        type: 'manual',
        label: 'before-version-switch',
        trackedPaths: [
          ...activationTrackedPaths(plugin, options.platform),
          join(paths.rootDir, 'active-installations.json'),
        ],
      })
      await updateSnapshotMeta(paths.snapshotsDir, snapshot)
      for (const command of commands)
        await executePlatformCommandWithElevationFallback(command, options.platform)
      const changes = activationEnvironment(plugin, options.platform)
      await applyEnvChanges({
        changes,
        platform: options.platform,
        blockId: plugin.pluginId,
        dryRun: false,
      })
      updateProcessEnvironment(changes)
      const health = await verifyInstallation(task, plugin, options.registry, options.platform)
      const next = {
        ...task,
        updatedAt: health.checkedAt,
        plugins: task.plugins.map((entry) =>
          entry.pluginId === plugin.pluginId ? { ...entry, health } : entry,
        ),
      }
      await persistTask(next, paths.tasksDir)
      emitTaskProgress({
        taskId: task.id,
        pluginId: plugin.pluginId,
        type: 'plugin_done',
        message: 'Default version updated',
        timestamp: health.checkedAt,
        taskSnapshot: next,
      })
      if (health.status !== 'healthy')
        throw new Error(
          `切换后验证失败，可从快照恢复 / Verification failed after switching. Snapshot: ${snapshot.id}\n${health.checks.join('\n')}`,
        )
      await storeActiveInstallation(plugin.pluginId, task.id)
      clearRuntimeDerivedCaches()
      return {
        executionMode: 'real_run',
        message: '默认版本已更新，新开终端即可使用 / Default version updated. Open a new terminal.',
        snapshotId: snapshot.id,
      }
    }),
  )
  ipcMain.handle(
    'installation:uninstall',
    async (_event, target: InstallationTarget & { removeData?: boolean }) =>
      exclusiveOperation(async () => {
        const paths = await ensureAppPaths()
        const task = await getTask(target.taskId, paths.tasksDir)
        const plugin = task.plugins.find((entry) => entry.pluginId === target.pluginId)
        if (
          !plugin ||
          plugin.lastResult?.executionMode !== 'real_run' ||
          plugin.health?.status === 'removed'
        )
          throw new Error('No real installation is available')
        const options = await getExecutionOptions(paths)
        if (
          !options.dryRun &&
          ['package', 'homebrew', 'scoop'].includes(
            String(plugin.params[`${plugin.pluginId.replace(/-env$/, '')}Manager`]),
          )
        ) {
          const installed = await inspectInstalledPackage(
            plugin.pluginId.replace(/-env$/, '') as 'git' | 'mysql' | 'redis' | 'maven',
            buildExecutionInput(task, plugin, options.platform, false),
          )
          if (!installed) throw new Error('Package is no longer installed')
          plugin.lastResult = {
            ...plugin.lastResult!,
            paths: { ...plugin.lastResult!.paths, packagePrefix: installed.prefix },
          }
        }
        const plan = await uninstallPlan(plugin, options.platform, target.removeData === true)
        if (options.dryRun)
          return {
            executionMode: 'dry_run',
            message: '已生成卸载计划，未修改环境 / Uninstall plan prepared; no changes were made.',
            commands: plan.commands,
          }
        const stopped = await stopDatabasesInPaths(plan.trackedPaths)
        let snapshotId: string | undefined
        try {
          const snapshot = await createSnapshot({
            baseDir: paths.snapshotsDir,
            taskId: task.id,
            type: 'manual',
            label: `before-uninstall-${plugin.pluginId}`,
            trackedPaths: [...plan.trackedPaths, join(paths.rootDir, 'active-installations.json')],
          })
          snapshotId = snapshot.id
          await updateSnapshotMeta(paths.snapshotsDir, snapshot)
          await removeDatabaseAutostartsInPaths(plan.trackedPaths)
          for (const command of plan.commands)
            await executePlatformCommandWithElevationFallback(command, options.platform)
          const active = await readActiveInstallations()
          const activeTask = active[plugin.pluginId]
            ? await getTask(active[plugin.pluginId], paths.tasksDir).catch(() => undefined)
            : undefined
          const activePlugin = activeTask?.plugins.find(
            (entry) => entry.pluginId === plugin.pluginId,
          )
          if (
            active[plugin.pluginId] === task.id ||
            (activePlugin &&
              installationPaths(activePlugin, options.platform).join('|') ===
                installationPaths(plugin, options.platform).join('|'))
          ) {
            await removeManagedEnvironment(
              plugin.pluginId,
              activationEnvironment(plugin, options.platform),
              options.platform,
            )
            await storeActiveInstallation(plugin.pluginId)
          }
          const removedPaths = installationPaths(plugin, options.platform)
          for (const stored of await listTasks(paths.tasksDir)) {
            const current = taskCache.get(stored.id) ?? stored
            let changed = false
            const plugins = current.plugins.map((entry) => {
              if (
                entry.pluginId !== plugin.pluginId ||
                installationPaths(entry, options.platform).join('|') !== removedPaths.join('|')
              )
                return entry
              changed = true
              return {
                ...entry,
                health: {
                  status: 'removed' as const,
                  checkedAt: new Date().toISOString(),
                  checks: ['此安装已卸载 / This installation was removed.'],
                },
              }
            })
            if (!changed) continue
            const next = { ...current, plugins, updatedAt: new Date().toISOString() }
            await persistTask(next, paths.tasksDir)
            emitTaskProgress({
              taskId: next.id,
              pluginId: plugin.pluginId,
              type: 'plugin_done',
              message: 'Installation removed',
              timestamp: next.updatedAt,
              taskSnapshot: next,
            })
          }
          clearRuntimeDerivedCaches()
          return {
            executionMode: 'real_run',
            message: target.removeData
              ? '工具与数据已卸载，已保存快照 / Tool and data removed; snapshot saved.'
              : '工具已卸载，数据目录已保留 / Tool removed; data directory preserved.',
            snapshotId,
          }
        } catch (error) {
          await resumeDatabasesInPaths(stopped.map((service) => service.dataDir)).catch(
            () => undefined,
          )
          throw new Error(
            `${String(error)}${snapshotId ? `\n恢复快照 / Recovery snapshot: ${snapshotId}` : ''}`,
          )
        }
      }),
  )
  ipcMain.handle('installation:upgrade', async (_event, target: InstallationTarget) =>
    exclusiveOperation(async () => {
      const paths = await ensureAppPaths()
      const task = await getTask(target.taskId, paths.tasksDir)
      const plugin = task.plugins.find((entry) => entry.pluginId === target.pluginId)
      if (
        !plugin ||
        plugin.lastResult?.executionMode !== 'real_run' ||
        plugin.health?.status === 'removed'
      )
        throw new Error('No real installation is available')
      const options = await getExecutionOptions(paths)
      const command = packageActionCommand(plugin, options.platform, 'upgrade')
      if (options.dryRun)
        return {
          executionMode: 'dry_run',
          message: '已生成升级计划 / Upgrade plan prepared.',
          commands: [command],
        }
      const tool = plugin.pluginId.replace(/-env$/, '') as 'git' | 'mysql' | 'redis' | 'maven'
      const input = buildExecutionInput(
        task,
        plugin,
        options.platform,
        false,
        options.runtimeContext,
      )
      const installed = await inspectInstalledPackage(tool, input)
      if (!installed) throw new Error('Package is no longer installed')
      const trackedPaths = [
        ...(options.platform === 'linux' ? [] : [installed.prefix]),
        join(paths.rootDir, 'active-installations.json'),
        ...(typeof plugin.params.dataDir === 'string' ? [plugin.params.dataDir] : []),
      ]
      if (options.platform === 'darwin' && installed.prefix.includes('/Cellar/')) {
        const brewRoot = installed.prefix.split('/Cellar/')[0]
        const formula = String(
          plugin.context.packageFormula ||
            (tool === 'mysql'
              ? `mysql@${String(plugin.params.mysqlVersion).split('.').slice(0, 2).join('.')}`
              : tool),
        )
        trackedPaths.push(
          join(brewRoot, 'opt', formula),
          join(brewRoot, 'var/homebrew/linked', formula),
        )
      }
      const stopped = await stopDatabasesInPaths(trackedPaths)
      let snapshotId: string | undefined
      try {
        const snapshot = await createSnapshot({
          baseDir: paths.snapshotsDir,
          taskId: task.id,
          type: 'manual',
          label: `before-package-upgrade-${tool}`,
          trackedPaths,
        })
        snapshotId = snapshot.id
        await updateSnapshotMeta(paths.snapshotsDir, snapshot)
        await executePlatformCommandWithElevationFallback(command, options.platform)
        const updated = await inspectInstalledPackage(tool, input)
        if (!updated) throw new Error('Package upgrade did not leave an installed package')
        const params = { ...plugin.params, [`${tool}Version`]: updated.version }
        const runner =
          options.registry[`${plugin.pluginId}@${plugin.version}`] ??
          options.registry[plugin.pluginId]
        const result = await runner.install({ ...input, ...params })
        result.paths.packagePrefix = updated.prefix
        const nextPlugin = { ...plugin, params, lastResult: result }
        const health = await verifyInstallation(
          task,
          nextPlugin,
          options.registry,
          options.platform,
        )
        const next = {
          ...task,
          updatedAt: new Date().toISOString(),
          plugins: task.plugins.map((entry) =>
            entry.pluginId === plugin.pluginId ? { ...nextPlugin, health } : entry,
          ),
        }
        await persistTask(next, paths.tasksDir)
        emitTaskProgress({
          taskId: task.id,
          pluginId: plugin.pluginId,
          type: 'plugin_done',
          message: 'Package updated',
          timestamp: next.updatedAt,
          taskSnapshot: next,
        })
        if (health.status !== 'healthy') throw new Error(health.checks.join('\n'))
        await applyEnvChanges({
          changes: result.envChanges,
          platform: options.platform,
          blockId: plugin.pluginId,
          dryRun: false,
        })
        updateProcessEnvironment(result.envChanges)
        clearRuntimeDerivedCaches()
        return {
          executionMode: 'real_run',
          message: `已更新至 / Updated to ${updated.version}`,
          snapshotId,
        }
      } catch (error) {
        await resumeDatabasesInPaths(stopped.map((service) => service.dataDir)).catch(
          () => undefined,
        )
        throw new Error(
          `${String(error)}${snapshotId ? `\n恢复快照 / Recovery snapshot: ${snapshotId}` : ''}`,
        )
      }
    }),
  )
  ipcMain.handle('task:list', async () => {
    const paths = await ensureAppPaths()
    const stored = await listTasks(paths.tasksDir)
    return Promise.all(
      stored.map(async (task) => {
        if (taskCache.has(task.id)) return taskCache.get(task.id)!
        if (task.status === 'running' || task.status === 'prechecking') {
          task = {
            ...task,
            status: 'failed',
            finishedAt: new Date().toISOString(),
            plugins: task.plugins.map((plugin) =>
              plugin.status === 'running' || plugin.status === 'not_started'
                ? {
                    ...plugin,
                    status: 'failed' as const,
                    errorCode: 'PLUGIN_EXECUTION_FAILED' as const,
                    error: '上次安装被中断，请重试 / Installation interrupted. Retry to continue.',
                  }
                : plugin,
            ),
          }
          await persistTask(task, paths.tasksDir)
        }
        taskCache.set(task.id, task)
        return task
      }),
    )
  })
  ipcMain.handle('workbench:copy', (_event, text: string) => {
    if (typeof text !== 'string' || text.length > 100_000) throw new Error('Invalid clipboard text')
    clipboard.writeText(text)
  })
  ipcMain.handle(
    'workbench:open-path',
    async (_event, payload: { taskId: string; pluginId: string }) => {
      const paths = await ensureAppPaths()
      const task = await getTask(payload.taskId, paths.tasksDir)
      const plugin = task.plugins.find((entry) => entry.pluginId === payload.pluginId)
      if (
        plugin?.status !== 'verified_success' ||
        plugin.lastResult?.executionMode !== 'real_run' ||
        plugin.health?.status === 'removed'
      )
        throw new Error('只能打开已验证的真实安装目录 / No verified installation directory.')
      const result = plugin.lastResult
      const keys: Record<string, string> = {
        'node-env': plugin.params.nodeManager === 'nvm' ? 'nvmDir' : 'nodeInstallDir',
        'java-env': plugin.params.javaManager === 'sdkman' ? 'sdkmanDir' : 'jdkDir',
        'python-env': plugin.params.pythonManager === 'conda' ? 'condaEnvDir' : 'pythonDir',
        'git-env': 'gitDir',
        'mysql-env': 'mysqlDir',
        'redis-env': 'redisDir',
        'maven-env': 'mavenDir',
      }
      const target = result.paths[keys[plugin.pluginId]] ?? result.paths.installRootDir
      if (!target || !(await stat(target)).isDirectory())
        throw new Error('Installation directory is unavailable.')
      const error = await shell.openPath(target)
      if (error) throw new Error(error)
    },
  )
  ipcMain.handle(
    'workbench:verify',
    async (_event, payload: { taskId: string; pluginId: string }) =>
      exclusiveOperation(async () => {
        const paths = await ensureAppPaths()
        const task = await getTask(payload.taskId, paths.tasksDir)
        const plugin = task.plugins.find((entry) => entry.pluginId === payload.pluginId)
        if (
          !plugin?.lastResult ||
          plugin.lastResult.executionMode !== 'real_run' ||
          plugin.status !== 'verified_success'
        )
          throw new Error('该工具尚未完成真实安装 / No verified real installation.')
        const options = await getExecutionOptions(paths)
        const runner =
          options.registry[`${plugin.pluginId}@${plugin.version}`] ??
          options.registry[plugin.pluginId]
        if (!runner) throw new Error('Plugin is unavailable')
        const health = await verifyInstallation(task, plugin, options.registry, options.platform)
        const nextTask = {
          ...task,
          updatedAt: health.checkedAt,
          plugins: task.plugins.map((entry) =>
            entry.pluginId === plugin.pluginId ? { ...entry, health } : entry,
          ),
        }
        await persistTask(nextTask, paths.tasksDir)
        emitTaskProgress({
          taskId: task.id,
          pluginId: plugin.pluginId,
          type: 'plugin_done',
          message: 'Environment verification updated',
          timestamp: health.checkedAt,
          taskSnapshot: nextTask,
        })

        const commands: Record<string, string> = {
          'node-env': 'node --version',
          'java-env': 'java -version',
          'python-env': options.platform !== 'win32' ? 'python3 --version' : 'python --version',
          'git-env': 'git --version',
          'mysql-env': 'mysql --version',
          'redis-env':
            options.platform === 'win32' && plugin.params.redisManager === 'redis'
              ? 'memurai --version'
              : 'redis-server --version',
          'maven-env': 'mvn --version',
        }
        return {
          command: commands[plugin.pluginId] ?? plugin.pluginId,
          output: health.checks.join('\n'),
          success: health.status === 'healthy',
          task: nextTask,
        }
      }),
  )
  ipcMain.handle('workbench:terminal', async (_event, taskId: string) => {
    const paths = await ensureAppPaths()
    const task = await getTask(taskId, paths.tasksDir)
    if (
      !task.plugins.some(
        (plugin) =>
          plugin.status === 'verified_success' &&
          plugin.lastResult?.executionMode === 'real_run' &&
          (!plugin.health || plugin.health.status === 'healthy'),
      )
    )
      throw new Error('请先完成真实安装 / Complete a real installation first.')
    const command =
      process.platform === 'darwin'
        ? '/usr/bin/open'
        : process.platform === 'win32'
          ? 'powershell.exe'
          : process.platform === 'linux'
            ? 'x-terminal-emulator'
            : undefined
    if (!command) throw new Error('Terminal integration supports macOS, Windows and Linux.')
    const args =
      process.platform === 'darwin'
        ? ['-a', 'Terminal']
        : process.platform === 'linux'
          ? []
          : ['-NoExit']
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: homedir(),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
  })
  ipcMain.handle('database:status', async (_event, payload) => {
    const { tool, dataDir } = validateDatabaseTarget(payload)
    return getDatabaseStatus(tool, dataDir)
  })
  ipcMain.handle('database:control', async (_event, payload) => {
    // 数据库状态切换会影响安装/快照一致性，安装任务运行期间禁止并发控制。
    if (hasActiveOperations())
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
  ipcMain.handle('environment:cleanup', async (_event, detection: DetectedEnvironment) =>
    exclusiveOperation(async () => {
      logInfo('ipc', 'environment:cleanup', { tool: detection.tool, path: detection.path })
      // 与安装任务一致：开发模式默认只生成清理计划，设置 ENVSETUP_REAL_RUN=1 才会真正删除。
      const dryRun = resolveDryRun(app.isPackaged)
      const result = await cleanupDetectedEnvironment(detection, { dryRun })
      if (!dryRun) {
        clearRuntimeDerivedCaches()
      }
      return result
    }),
  )
  ipcMain.handle('environment:cleanup-plan', async (_event, detections: DetectedEnvironment[]) => {
    logInfo('ipc', 'environment:cleanup-plan', { count: detections?.length ?? 0 })
    // 只计算清理计划，供界面在真正删除前列出将要删除的路径和命令。
    return cleanupDetectedEnvironments(selectCleanupTargets(detections), { dryRun: true })
  })
  ipcMain.handle('environment:cleanup-batch', async (_event, detections: DetectedEnvironment[]) =>
    exclusiveOperation(async () => {
      logInfo('ipc', 'environment:cleanup-batch', { count: detections?.length ?? 0 })
      const cleanupTargets = selectCleanupTargets(detections)

      if (resolveDryRun(app.isPackaged)) {
        // dry-run 不删除任何内容，因此也不需要回滚快照。
        return cleanupDetectedEnvironments(cleanupTargets, { dryRun: true })
      }

      const paths = await ensureAppPaths()
      const trackedPaths = await collectCleanupTrackedPaths(cleanupTargets)
      // 先停服务再拍快照，避免正在写入的数据/二进制导致快照不一致或删除失败。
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
        // 快照失败时恢复已停服务，任务保持“未清理”状态。
        await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
        throw error
      }

      const cleanupResult = await cleanupDetectedEnvironments(cleanupTargets, { dryRun: false })
      clearRuntimeDerivedCaches()
      return {
        snapshotId: snapshot.id,
        ...cleanupResult,
      }
    }),
  )
  ipcMain.handle('environment:preview-changes', async (_event, changes: EnvChange[]) =>
    previewEnvChanges(changes ?? []),
  )
  ipcMain.handle(
    'environment:apply-changes',
    async (_event, payload: { changes: EnvChange[]; blockId?: string }) =>
      exclusiveOperation(async () => {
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
          platform: currentAppPlatform(),
          blockId: payload.blockId,
          dryRun,
        })
        if (!dryRun) {
          clearRuntimeDerivedCaches()
        }
        return result
      }),
  )

  ipcMain.handle(
    'task:precheck',
    async (
      _event,
      payload: {
        templateId: string
        templateIds?: string[]
        values: Record<string, Primitive>
        locale: string
      },
    ) => {
      const normalizedLocale = normalizeLocale(payload.locale)
      // 缓存键包含模板、全部字段值、语言和关键环境变量；其中任一项变化都重新检测。
      const cacheKey = JSON.stringify({
        templateId: payload.templateId,
        templateIds: payload.templateIds,
        values: payload.values,
        locale: normalizedLocale,
        environment: buildPrecheckEnvironmentFingerprint(),
      })

      return precheckCache.getOrLoad(cacheKey, PRECHECK_CACHE_TTL_MS, async () => {
        const [template, paths] = await Promise.all([getSelection(payload), ensureAppPaths()])
        const values = selectionValues(template, payload)
        if (payload.templateIds) validateSelection(template, values, normalizedLocale)
        const input = await buildRuntimePrecheckInput(template, values, {
          downloadCacheDir: paths.downloadCacheDir,
        })
        const checked = await runPrecheck(input, normalizedLocale)
        if (checked.level !== 'block') {
          const preview = await previewInstallation(
            template,
            values,
            normalizedLocale,
            currentAppPlatform(),
            await buildPluginRegistry(paths),
          )
          checked.enhanced = preview
          if (preview.conflicts.length) {
            checked.level = preview.canProceed ? 'warn' : 'block'
            checked.items.push({
              code: 'EXISTING_ENV_DETECTED',
              level: checked.level,
              message:
                normalizedLocale === 'zh-CN'
                  ? '安装将变更现有路径或环境变量，请检查影响预览。'
                  : 'Review the planned changes to existing paths and environment settings.',
            })
          }
        }
        return checked
      })
    },
  )

  ipcMain.handle(
    'task:create',
    async (
      _event,
      payload: {
        templateId: string
        templateIds?: string[]
        name?: string
        values: Record<string, Primitive>
        precheck?: InstallTask['precheck']
        locale: string
        rollbackBaseSnapshotId?: string
      },
    ) => {
      logInfo('ipc', 'task:create', { templateId: payload.templateId, values: payload.values })
      const [paths, template] = await Promise.all([ensureAppPaths(), getSelection(payload)])
      // 插件拿到的安装目录必须是绝对路径，否则会随主进程的工作目录变化。
      const values = selectionValues(template, payload)
      if (payload.templateIds) validateSelection(template, values, payload.locale)
      const task = createTask({
        templateId: template.id,
        templateVersion: template.version,
        templateIds: payload.templateIds,
        name: typeof payload.name === 'string' ? payload.name.slice(0, 100) : undefined,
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
    if (runningTaskExecutions.has(taskId)) return taskCache.get(taskId)
    return exclusiveOperation(async () => {
      logInfo('ipc', 'task:start', { taskId })
      const paths = await ensureAppPaths()
      const task = await getTask(taskId, paths.tasksDir)

      if (runningTaskExecutions.has(task.id)) {
        // 重复点击“开始”返回当前内存任务，不创建第二个执行器。
        return taskCache.get(task.id) ?? task
      }
      if (runningTaskExecutions.size)
        throw new Error('请等待当前安装结束 / Another task is running.')
      if (task.precheck?.level === 'block')
        throw new Error('预检存在阻断项 / Precheck blocked installation.')

      emitTaskProgress({
        taskId: task.id,
        pluginId: '',
        type: 'phase_start',
        phase: 'snapshot',
        message: 'Saving installation snapshot',
        timestamp: new Date().toISOString(),
      })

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
        // 重试已有任务时复用基线快照；首次执行才创建新的自动快照。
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
        // 没有快照就不允许真实安装，避免失败后无法回滚。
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
  })

  ipcMain.handle('task:cancel', async (_event, taskId: string) => {
    logInfo('ipc', 'task:cancel', { taskId })
    const execution = runningTaskExecutions.get(taskId)
    if (execution) {
      // 让执行器处理取消并完成落盘，避免 IPC 先返回终态或与执行器同时写入。
      runningTaskControllers.get(taskId)?.abort()
      return execution
    }
    const paths = await ensureAppPaths()
    const task = await getTask(taskId, paths.tasksDir)
    const nextTask = await cancelTask({ task, tasksDir: paths.tasksDir })
    taskCache.set(nextTask.id, nextTask)
    return nextTask
  })

  ipcMain.handle(
    'task:retry-plugin',
    async (_event, payload: { taskId: string; pluginId: string }) =>
      exclusiveOperation(async () => {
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
          // 重试只运行目标插件；已完成插件保留结果，不重复安装。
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
      }),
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

  ipcMain.handle('snapshot:create', async (_event, payload: { taskId?: string; label?: string }) =>
    exclusiveOperation(async () => {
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
    }),
  )

  ipcMain.handle('snapshot:delete', async (_event, snapshotId: string) =>
    exclusiveOperation(async () => {
      logInfo('ipc', 'snapshot:delete', { snapshotId })
      const paths = await ensureAppPaths()
      await deleteSnapshot(paths.snapshotsDir, snapshotId)
      // 同步移除 meta 中的条目，保证列表与磁盘一致
      const meta = await loadSnapshotMeta(paths.snapshotsDir)
      meta.snapshots = meta.snapshots.filter((s) => s.id !== snapshotId)
      await saveSnapshotMeta(paths.snapshotsDir, meta)
    }),
  )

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
    ) =>
      exclusiveOperation(async () => {
        logInfo('ipc', 'rollback:execute', { snapshotId: payload.snapshotId })
        const paths = await ensureAppPaths()
        let rollbackCommands: string[] = []
        let targetSnapshotId = payload.snapshotId
        let skipRollbackCommands = false

        try {
          const snapshot = await loadSnapshot(paths.snapshotsDir, payload.snapshotId)
          const task = await getTask(snapshot.taskId, paths.tasksDir)
          if (snapshot.type === 'manual') skipRollbackCommands = true
          if (task.rollbackBaseSnapshotId && task.snapshotId === payload.snapshotId) {
            // 如果当前失败任务是建立在清理快照之上的，则回滚到清理前的基线快照。
            // 此时任务自己的 rollbackCommands 来自安装过程，不应在清理回滚中执行。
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
        if (rollbackResult.success && rollbackResult.executionMode === 'real_run') {
          const restoredSnapshot = await loadSnapshot(paths.snapshotsDir, targetSnapshotId)
          const normalize = (value: string) => {
            const path = value.replace(/\\/g, '/').replace(/\/$/, '')
            return process.platform === 'win32' ? path.toLowerCase() : path
          }
          const affected = (path: string) =>
            restoredSnapshot.trackedPaths.some((target) => {
              const first = normalize(path),
                second = normalize(target)
              return (
                first === second || first.startsWith(`${second}/`) || second.startsWith(`${first}/`)
              )
            })
          for (const stored of await listTasks(paths.tasksDir)) {
            const current = taskCache.get(stored.id) ?? stored
            if (!current.plugins.some((plugin) => plugin.lastResult?.executionMode === 'real_run'))
              continue
            if (
              current.id !== restoredSnapshot.taskId &&
              !current.plugins.some((plugin) =>
                installationPaths(plugin, currentAppPlatform()).some(affected),
              )
            )
              continue
            const unknown = {
              ...current,
              updatedAt: new Date().toISOString(),
              plugins: current.plugins.map((plugin) => ({
                ...plugin,
                health:
                  plugin.lastResult?.executionMode === 'real_run'
                    ? {
                        status: 'unknown' as const,
                        checkedAt: new Date().toISOString(),
                        checks: ['回滚后需要重新检测 / Rechecking after rollback.'],
                      }
                    : plugin.health,
              })),
            }
            taskCache.set(unknown.id, unknown)
            await persistTask(unknown, paths.tasksDir)
            emitTaskProgress({
              taskId: unknown.id,
              pluginId: 'task',
              type: 'plugin_done',
              message: 'Environment changed after rollback',
              timestamp: unknown.updatedAt,
              taskSnapshot: unknown,
            })
            try {
              await refreshTaskEnvironment(unknown.id)
            } catch (error) {
              logWarn('ipc', 'Post-rollback verification failed', {
                taskId: unknown.id,
                error: String(error),
              })
            }
          }
        }
        return rollbackResult
      }),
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
