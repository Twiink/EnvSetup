/**
 * 协调任务执行、进度事件、取消与结果聚合。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { appendTaskLog, sanitizeLog } from './logger'
import { logError, logInfo } from './appLogger'
import type {
  AppPlatform,
  AppLocale,
  ErrorCode,
  InstallTask,
  PluginExecutionInput,
  PluginInstallResult,
  PluginLifecycle,
  PluginVerifyResult,
  Primitive,
  PrecheckResult,
  TaskPluginSnapshot,
  TaskProgressEvent,
  TaskStatus,
} from './contracts'
import { ERROR_CODES } from './contracts'
import { DEFAULT_LOCALE } from '../../shared/locale'

export type CreateTaskInput = {
  templateId: string
  templateVersion: string
  locale?: AppLocale
  params: Record<string, Primitive>
  rollbackBaseSnapshotId?: string
  plugins: Array<{
    pluginId: string
    version: string
    params: Record<string, Primitive>
  }>
  precheck?: PrecheckResult
}

export type RerunComparison = {
  previous: {
    params: Record<string, Primitive>
    version: string
    context: Record<string, Primitive>
  }
  next: {
    params: Record<string, Primitive>
    version: string
    context: Record<string, Primitive>
  }
}

export type PluginRegistry = Record<string, PluginLifecycle>

function timestamp(): string {
  return new Date().toISOString()
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODES.includes(value as ErrorCode)
}

function resolveErrorCode(error: unknown): ErrorCode {
  if (isAbortError(error)) {
    return 'USER_CANCELLED'
  }

  if (typeof error === 'object' && error !== null && 'code' in error && isErrorCode(error.code)) {
    return error.code
  }

  return 'PLUGIN_EXECUTION_FAILED'
}

function cloneTask(task: InstallTask): InstallTask {
  return JSON.parse(JSON.stringify(task)) as InstallTask
}

function finalizeTaskStatus(task: InstallTask): TaskStatus {
  if (task.status === 'cancelled') {
    return 'cancelled'
  }

  const pluginStates = task.plugins.map((plugin) => plugin.status)

  if (pluginStates.every((status) => status === 'verified_success')) {
    return 'succeeded'
  }

  // installed_unverified 表示安装后没有完成 verify，这里按失败处理，避免任务被误判为成功。
  const terminallyFailed = (status: string) =>
    status === 'failed' || status === 'installed_unverified'

  if (
    pluginStates.some(terminallyFailed) &&
    pluginStates.some((status) => status === 'verified_success')
  ) {
    return 'partially_succeeded'
  }

  if (pluginStates.some(terminallyFailed)) {
    return 'failed'
  }

  if (pluginStates.some((status) => status === 'running')) {
    return 'running'
  }

  if (pluginStates.some((status) => status === 'needs_rerun')) {
    return 'ready'
  }

  return task.status
}

function withTaskUpdate(task: InstallTask, updater: (draft: InstallTask) => void): InstallTask {
  const draft = cloneTask(task)
  updater(draft)
  draft.updatedAt = timestamp()
  draft.status = finalizeTaskStatus(draft)
  if (
    draft.status === 'succeeded' ||
    draft.status === 'failed' ||
    draft.status === 'partially_succeeded'
  ) {
    draft.finishedAt = draft.finishedAt ?? timestamp()
  }
  return draft
}

function buildPluginLogs(
  installResult: PluginInstallResult,
  verifyResult: PluginVerifyResult,
): string[] {
  return [
    ...installResult.logs,
    ...installResult.downloads.map((download) => `download=${download.tool}:${download.url}`),
    ...installResult.commands.map((command) => `command=${command}`),
    ...installResult.envChanges.map((change) => `${change.kind}:${change.key}=${change.value}`),
    ...verifyResult.checks.map((check) => `verify=${check}`),
  ].map((line) => sanitizeLog(line))
}

function buildExecutionInput(
  task: InstallTask,
  plugin: TaskPluginSnapshot,
  platform: AppPlatform,
  dryRun: boolean,
  runtimeContext?: Record<string, Primitive>,
  signal?: AbortSignal,
): PluginExecutionInput {
  // 把前置插件已经验证成功的上下文合并进来，便于后续插件消费安装产物或环境变量。
  const precedingContext: Record<string, Primitive> = {}
  for (const p of task.plugins) {
    if (p.pluginId === plugin.pluginId) break
    if (p.status === 'verified_success') {
      Object.assign(precedingContext, p.context)
    }
  }

  return {
    ...precedingContext,
    ...runtimeContext,
    ...plugin.params,
    platform,
    dryRun,
    locale: task.locale,
    signal,
  }
}

function isAbortError(error: unknown): boolean {
  if (!error) {
    return false
  }

  if (error instanceof Error && error.name === 'AbortError') {
    return true
  }

  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ABORT_ERR'
  ) {
    return true
  }

  const message = error instanceof Error ? error.message : String(error)
  return message.toLowerCase().includes('abort')
}

function buildUserCancelledError(): Error {
  const error = new Error('Task cancelled by user')
  error.name = 'AbortError'
  return Object.assign(error, { code: 'USER_CANCELLED' })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw buildUserCancelledError()
  }
}

export function createTask(input: CreateTaskInput): InstallTask {
  const createdAt = timestamp()

  return {
    id: randomUUID(),
    templateId: input.templateId,
    templateVersion: input.templateVersion,
    locale: input.locale ?? DEFAULT_LOCALE,
    status: 'draft',
    params: input.params,
    rollbackBaseSnapshotId: input.rollbackBaseSnapshotId,
    precheck: input.precheck,
    plugins: input.plugins.map(
      (plugin): TaskPluginSnapshot => ({
        pluginId: plugin.pluginId,
        version: plugin.version,
        status: 'not_started',
        params: plugin.params,
        logs: [],
        context: {},
      }),
    ),
    createdAt,
    updatedAt: createdAt,
  }
}

export function shouldRerunPlugin(input: RerunComparison): boolean {
  return (
    JSON.stringify(input.previous.params) !== JSON.stringify(input.next.params) ||
    input.previous.version !== input.next.version ||
    JSON.stringify(input.previous.context) !== JSON.stringify(input.next.context)
  )
}

export function applyPluginResult(
  task: InstallTask,
  pluginId: string,
  installResult: PluginInstallResult,
  verifyResult: PluginVerifyResult,
): InstallTask {
  return withTaskUpdate(task, (draft) => {
    const plugin = draft.plugins.find((entry) => entry.pluginId === pluginId)
    if (!plugin) {
      throw new Error(`Unknown plugin snapshot: ${pluginId}`)
    }

    plugin.lastResult = verifyResult.version
      ? { ...installResult, version: verifyResult.version }
      : installResult
    plugin.verifyResult = verifyResult
    plugin.context = installResult.context ?? {}
    plugin.status =
      verifyResult.status === 'verified_success' ? 'verified_success' : installResult.status
    plugin.error = verifyResult.error ?? installResult.error
    plugin.errorCode = verifyResult.error
      ? 'VERIFY_FAILED'
      : installResult.error
        ? 'PLUGIN_EXECUTION_FAILED'
        : undefined
    plugin.finishedAt = timestamp()
    plugin.logs = [...plugin.logs, ...buildPluginLogs(installResult, verifyResult)]
  })
}

export async function persistTask(task: InstallTask, tasksDir: string): Promise<void> {
  await mkdir(tasksDir, { recursive: true })
  await writeFile(join(tasksDir, `${task.id}.json`), JSON.stringify(task, null, 2), 'utf8')
}

export async function loadTask(taskId: string, tasksDir: string): Promise<InstallTask> {
  const raw = await readFile(join(tasksDir, `${taskId}.json`), 'utf8')
  const task = JSON.parse(raw) as InstallTask
  return {
    ...task,
    locale: task.locale ?? DEFAULT_LOCALE,
  }
}

export async function executeTask(options: {
  task: InstallTask
  registry: PluginRegistry
  platform: AppPlatform
  tasksDir: string
  dryRun?: boolean
  pluginFilter?: string
  onProgress?: (event: TaskProgressEvent) => void
  runtimeContext?: Record<string, Primitive>
  abortSignal?: AbortSignal
  emitTaskDone?: boolean
  applyEnvironment?: (result: PluginInstallResult, pluginId: string) => Promise<void>
}): Promise<InstallTask> {
  const dryRun = options.dryRun ?? true
  const emitTaskDone = options.emitTaskDone ?? true
  logInfo('task', 'executeTask started', {
    taskId: options.task.id,
    plugins: options.task.plugins.map((p) => p.pluginId),
    dryRun,
  })
  let nextTask = withTaskUpdate(options.task, (draft) => {
    draft.status = 'running'
    draft.startedAt = draft.startedAt ?? timestamp()
  })
  await persistTask(nextTask, options.tasksDir)

  for (const plugin of nextTask.plugins) {
    if (options.abortSignal?.aborted) {
      nextTask = await cancelTask({
        task: nextTask,
        tasksDir: options.tasksDir,
      })
      break
    }

    if (options.pluginFilter && plugin.pluginId !== options.pluginFilter) {
      continue
    }

    if (!options.pluginFilter && plugin.status === 'verified_success') {
      // 全量执行时跳过已完成插件；单插件重试模式会绕过这条逻辑。
      continue
    }

    const runner =
      options.registry[`${plugin.pluginId}@${plugin.version}`] ?? options.registry[plugin.pluginId]
    if (!runner) {
      nextTask = withTaskUpdate(nextTask, (draft) => {
        const draftPlugin = draft.plugins.find((entry) => entry.pluginId === plugin.pluginId)
        if (!draftPlugin) {
          return
        }
        draftPlugin.status = 'failed'
        draftPlugin.errorCode = 'PLUGIN_DEPENDENCY_MISSING'
        draftPlugin.error = `No plugin implementation registered for ${plugin.pluginId}.`
        draftPlugin.logs.push(draftPlugin.error)
        draftPlugin.finishedAt = timestamp()
      })
      await persistTask(nextTask, options.tasksDir)
      continue
    }

    nextTask = withTaskUpdate(nextTask, (draft) => {
      const draftPlugin = draft.plugins.find((entry) => entry.pluginId === plugin.pluginId)
      if (!draftPlugin) {
        return
      }
      draftPlugin.status = 'running'
      draftPlugin.error = undefined
      draftPlugin.errorCode = undefined
      draftPlugin.startedAt = draftPlugin.startedAt ?? timestamp()
      if (options.pluginFilter) {
        draftPlugin.logs = []
      }
    })
    await persistTask(nextTask, options.tasksDir)

    options.onProgress?.({
      taskId: nextTask.id,
      pluginId: plugin.pluginId,
      type: 'plugin_start',
      message: `Starting plugin: ${plugin.pluginId}`,
      timestamp: timestamp(),
      taskSnapshot: nextTask,
    })
    logInfo('task', `plugin started: ${plugin.pluginId}`, { taskId: nextTask.id })

    try {
      const draftPlugin = nextTask.plugins.find((entry) => entry.pluginId === plugin.pluginId)
      if (!draftPlugin) {
        continue
      }

      const executionInput = buildExecutionInput(
        nextTask,
        draftPlugin,
        options.platform,
        dryRun,
        options.runtimeContext,
        options.abortSignal,
      )
      executionInput.onProgress = (event) => {
        options.onProgress?.({ ...event, taskId: nextTask.id })
      }
      executionInput.previousInstallResult = draftPlugin.lastResult
      executionInput.onInstallCheckpoint = async (result) => {
        draftPlugin.lastResult = result
        await persistTask(nextTask, options.tasksDir)
      }

      // 执行顺序固定为 check -> prepare -> install -> verify，保证状态可预测。
      throwIfAborted(options.abortSignal)
      if (runner.check) {
        const checkResult = await runner.check(executionInput)
        if (!checkResult.pass) {
          throw new Error(checkResult.message ?? 'Plugin pre-check failed')
        }
      }

      throwIfAborted(options.abortSignal)
      if (runner.prepare) {
        await runner.prepare(executionInput)
      }

      throwIfAborted(options.abortSignal)
      const installResult = await runner.install(executionInput)
      // 验证失败或取消时仍保留卸载命令与服务信息，以便完整回滚。
      draftPlugin.lastResult = installResult
      await persistTask(nextTask, options.tasksDir)
      throwIfAborted(options.abortSignal)
      const verifyResult = await runner.verify({
        ...executionInput,
        installResult,
      })

      if (verifyResult.status === 'verified_success')
        await options.applyEnvironment?.(installResult, plugin.pluginId)

      nextTask = applyPluginResult(nextTask, plugin.pluginId, installResult, verifyResult)
      await appendTaskLog(
        nextTask.id,
        buildPluginLogs(installResult, verifyResult),
        options.tasksDir,
      )

      options.onProgress?.({
        taskId: nextTask.id,
        pluginId: plugin.pluginId,
        type: 'plugin_done',
        message: `Plugin ${plugin.pluginId} finished`,
        timestamp: timestamp(),
        taskSnapshot: nextTask,
      })
      logInfo('task', `plugin done: ${plugin.pluginId}`, {
        taskId: nextTask.id,
        status: nextTask.plugins.find((p) => p.pluginId === plugin.pluginId)?.status,
      })
    } catch (error) {
      if (isAbortError(error) || options.abortSignal?.aborted) {
        nextTask = await cancelTask({
          task: nextTask,
          tasksDir: options.tasksDir,
        })
        await appendTaskLog(nextTask.id, ['Task cancelled by user'], options.tasksDir)
        options.onProgress?.({
          taskId: nextTask.id,
          pluginId: plugin.pluginId,
          type: 'command_error',
          message: 'Task cancelled by user',
          output: 'Task cancelled by user',
          timestamp: timestamp(),
          taskSnapshot: nextTask,
        })
        await persistTask(nextTask, options.tasksDir)
        break
      }

      nextTask = withTaskUpdate(nextTask, (draft) => {
        const failedPlugin = draft.plugins.find((entry) => entry.pluginId === plugin.pluginId)
        if (!failedPlugin) {
          return
        }
        failedPlugin.status = 'failed'
        failedPlugin.errorCode = resolveErrorCode(error)
        failedPlugin.error = error instanceof Error ? error.message : String(error)
        failedPlugin.logs.push(failedPlugin.error)
        failedPlugin.finishedAt = timestamp()
      })
      logError('task', `plugin failed: ${plugin.pluginId}`, {
        error,
        context: {
          taskId: nextTask.id,
          errorCode: resolveErrorCode(error),
          pluginLogs: nextTask.plugins.find((p) => p.pluginId === plugin.pluginId)?.logs.slice(-10),
        },
      })
      await appendTaskLog(
        nextTask.id,
        [error instanceof Error ? error.message : String(error)],
        options.tasksDir,
      )
      options.onProgress?.({
        taskId: nextTask.id,
        pluginId: plugin.pluginId,
        type: 'command_error',
        message: error instanceof Error ? error.message : String(error),
        output: error instanceof Error ? error.message : String(error),
        timestamp: timestamp(),
        taskSnapshot: nextTask,
      })
    }

    await persistTask(nextTask, options.tasksDir)
  }

  nextTask = withTaskUpdate(nextTask, (draft) => {
    // 所有插件收口后再统一回算任务级状态和结果等级。
    draft.status = finalizeTaskStatus(draft)
    draft.resultLevel =
      draft.status === 'succeeded'
        ? 'success'
        : draft.status === 'partially_succeeded'
          ? 'partial'
          : draft.status === 'failed'
            ? 'failure'
            : draft.resultLevel
  })
  await persistTask(nextTask, options.tasksDir)
  if (emitTaskDone) {
    options.onProgress?.({
      taskId: nextTask.id,
      pluginId: options.pluginFilter ?? 'task',
      type: 'task_done',
      message: `Task ${nextTask.status}`,
      timestamp: timestamp(),
      taskSnapshot: nextTask,
    })
  }
  logInfo('task', 'executeTask finished', {
    taskId: nextTask.id,
    status: nextTask.status,
    resultLevel: nextTask.resultLevel,
    pluginSummary: nextTask.plugins.map((p) => ({ id: p.pluginId, status: p.status })),
  })
  return nextTask
}

export async function cancelTask(options: {
  task: InstallTask
  tasksDir: string
}): Promise<InstallTask> {
  if (
    options.task.status === 'succeeded' ||
    options.task.status === 'failed' ||
    options.task.status === 'partially_succeeded' ||
    options.task.status === 'cancelled'
  ) {
    return options.task
  }

  const cancelledTask = withTaskUpdate(options.task, (draft) => {
    draft.status = 'cancelled'
    draft.finishedAt = timestamp()
    for (const plugin of draft.plugins) {
      if (
        plugin.status === 'not_started' ||
        plugin.status === 'needs_rerun' ||
        plugin.status === 'running'
      ) {
        plugin.status = 'failed'
        plugin.errorCode = 'USER_CANCELLED'
        plugin.error = 'Task cancelled by user'
        plugin.finishedAt = timestamp()
      }
    }
  })

  await persistTask(cancelledTask, options.tasksDir)
  return cancelledTask
}

export async function retryTaskPlugin(options: {
  task: InstallTask
  pluginId: string
  registry: PluginRegistry
  platform: AppPlatform
  tasksDir: string
  dryRun?: boolean
  onProgress?: (event: TaskProgressEvent) => void
  runtimeContext?: Record<string, Primitive>
  abortSignal?: AbortSignal
}): Promise<InstallTask> {
  const resetTask = await prepareTaskPluginRetry(options)

  return executeTask({
    ...options,
    task: resetTask,
    pluginFilter: options.pluginId,
  })
}

export async function prepareTaskPluginRetry(options: {
  task: InstallTask
  pluginId: string
  tasksDir: string
}): Promise<InstallTask> {
  const resetTask = withTaskUpdate(options.task, (draft) => {
    const plugin = draft.plugins.find((entry) => entry.pluginId === options.pluginId)
    if (!plugin) {
      throw new Error(`Unknown plugin snapshot: ${options.pluginId}`)
    }

    plugin.status = 'needs_rerun'
    plugin.logs = []
    plugin.error = undefined
    plugin.errorCode = undefined
    // 重试继续使用最初的安装归属和恢复信息，不能把上次失败新装的包当成外部软件。
    plugin.verifyResult = undefined
    plugin.context = {}
    plugin.finishedAt = undefined
    draft.finishedAt = undefined
    draft.resultLevel = undefined
    draft.rollbackSuggestions = undefined
  })

  await persistTask(resetTask, options.tasksDir)
  return resetTask
}
