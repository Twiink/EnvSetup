/**
 * 安装任务的状态机与执行编排。
 *
 * 一个任务包含多个插件快照，按模板顺序串行执行：
 * check -> prepare -> install -> verify -> 环境持久化。
 * 任何插件失败都不会自动回滚整台机器；任务先记录精确的插件级结果，
 * 由失败分析、快照建议和用户确认决定后续回滚，避免把“重试一次网络错误”
 * 变成“自动撤销已成功的其他工具”。
 *
 * 每次状态变化都会立即持久化，确保 Electron 崩溃或用户取消后仍能恢复任务。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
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

/** 创建任务所需的模板、冻结参数和插件快照。 */
export type CreateTaskInput = {
  templateId: string
  templateVersion: string
  templateIds?: string[]
  name?: string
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

/** 判断已有插件结果能否直接复用；参数、版本或安装上下文变化都必须重跑。 */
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

/** 按 `pluginId@version` 或 `pluginId` 索引的插件生命周期表。 */
export type PluginRegistry = Record<string, PluginLifecycle>

/** 生成统一格式的 ISO 时间戳，所有任务状态变化共享同一时间语义。 */
function timestamp(): string {
  return new Date().toISOString()
}

/** 收窄持久化/插件抛出值中的错误码，拒绝未知字符串。 */
function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODES.includes(value as ErrorCode)
}

/** 把取消、带 code 的错误和普通异常统一映射到稳定错误码。 */
function resolveErrorCode(error: unknown): ErrorCode {
  if (isAbortError(error)) {
    return 'USER_CANCELLED'
  }

  if (typeof error === 'object' && error !== null && 'code' in error && isErrorCode(error.code)) {
    return error.code
  }

  return 'PLUGIN_EXECUTION_FAILED'
}

/** 深拷贝任务，保证状态更新函数不会修改调用方持有的旧快照。 */
function cloneTask(task: InstallTask): InstallTask {
  return JSON.parse(JSON.stringify(task)) as InstallTask
}

/** 任务收口时统一计算状态，避免不同执行路径对“部分成功”有不同定义。 */
function finalizeTaskStatus(task: InstallTask): TaskStatus {
  if (task.status === 'cancelled' || task.status === 'paused') {
    return task.status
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

/** 不可变地应用一次任务修改，并刷新更新时间。 */
function withTaskUpdate(task: InstallTask, updater: (draft: InstallTask) => void): InstallTask {
  // 使用深拷贝而不是可变更新，调用方持有的旧快照不会被后续事件意外改写。
  const draft = cloneTask(task)
  updater(draft)
  draft.updatedAt = timestamp()
  return draft
}

/** 汇总任务级状态。执行中的插件更新保留运行状态，直到执行器收口。 */
function updateTaskStatus(draft: InstallTask): void {
  draft.status = finalizeTaskStatus(draft)
  if (
    draft.status === 'succeeded' ||
    draft.status === 'failed' ||
    draft.status === 'partially_succeeded'
  ) {
    draft.finishedAt = draft.finishedAt ?? timestamp()
  }
}

/** 把安装与验证结果展平为脱敏日志行，保留下载、命令和环境变更证据。 */
function buildPluginLogs(
  installResult: PluginInstallResult,
  verifyResult: PluginVerifyResult,
): string[] {
  // 将结构化安装结果扁平化为可持久化日志；最终统一脱敏，
  // 因为 URL、命令和环境变量值都可能带凭据。
  return [
    ...installResult.logs,
    ...installResult.downloads.map((download) => `download=${download.tool}:${download.url}`),
    ...installResult.commands.map((command) => `command=${command}`),
    ...installResult.envChanges.map((change) => `${change.kind}:${change.key}=${change.value}`),
    ...verifyResult.checks.map((check) => `verify=${check}`),
  ].map((line) => sanitizeLog(line))
}

/** 合并前置插件上下文并构造当前插件的生命周期输入。 */
export function buildExecutionInput(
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
    // 优先级：前置插件上下文 < 调用方运行时上下文 < 当前插件参数。
    // 平台和 dryRun 由编排器强制覆盖，插件不能通过参数篡改执行模式。
    ...precedingContext,
    ...runtimeContext,
    ...plugin.params,
    platform,
    dryRun,
    locale: task.locale,
    signal,
  }
}

/** 仅识别结构化的取消错误。部分安装程序用 Aborting 报告失败。 */
function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') {
    return true
  }

  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'ABORT_ERR'
  )
}

/** 生成带稳定名称和错误码的用户取消异常。 */
function buildUserCancelledError(): Error {
  const error = new Error('Task cancelled by user')
  error.name = 'AbortError'
  return Object.assign(error, { code: 'USER_CANCELLED' })
}

/** 在插件生命周期的每个阶段之间检查取消，尽量缩短无法中断的外部命令窗口。 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw buildUserCancelledError()
  }
}

/**
 * 创建尚未执行的任务快照。
 *
 * 每个插件都初始化为 not_started，并复制自己的参数副本；
 * 任务 ID 使用 UUID，状态文件由调用方写入 tasksDir。
 */
export function createTask(input: CreateTaskInput): InstallTask {
  const createdAt = timestamp()

  // 冻结模板版本、参数和插件清单，后续编辑模板不会改变已创建任务的含义。
  return {
    id: randomUUID(),
    templateId: input.templateId,
    templateVersion: input.templateVersion,
    templateIds: input.templateIds,
    name: input.name,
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

/** 比较前后参数是否完全一致；JSON 序列化只用于小型 Primitive 参数对象。 */
export function shouldRerunPlugin(input: RerunComparison): boolean {
  return (
    JSON.stringify(input.previous.params) !== JSON.stringify(input.next.params) ||
    input.previous.version !== input.next.version ||
    JSON.stringify(input.previous.context) !== JSON.stringify(input.next.context)
  )
}

/**
 * 合并插件的安装/验证结果并重新计算任务状态。
 *
 * 验证成功时以验证阶段报告的版本覆盖安装结果；验证失败时保留安装结果中的
 * 路径/回滚命令，状态仍标记失败，防止半成品被当作可复用安装。
 */
export function applyPluginResult(
  task: InstallTask,
  pluginId: string,
  installResult: PluginInstallResult,
  verifyResult: PluginVerifyResult,
): InstallTask {
  return withTaskUpdate(task, (draft) => {
    recordPluginResult(draft, pluginId, installResult, verifyResult)
    updateTaskStatus(draft)
  })
}

function recordPluginResult(
  draft: InstallTask,
  pluginId: string,
  installResult: PluginInstallResult,
  verifyResult: PluginVerifyResult,
): void {
  const plugin = draft.plugins.find((entry) => entry.pluginId === pluginId)
  if (!plugin) {
    throw new Error(`Unknown plugin snapshot: ${pluginId}`)
  }

  // 安装结果可能已生成路径/回滚依据；验证版本只覆盖展示版本，不丢弃这些证据。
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
}

/** 原子性由“每次完整写 JSON”提供；调用方不能用部分字段覆盖任务文件。 */
export async function persistTask(task: InstallTask, tasksDir: string): Promise<void> {
  await mkdir(tasksDir, { recursive: true })
  await writeFile(join(tasksDir, `${task.id}.json`), JSON.stringify(task, null, 2), 'utf8')
}

/** 读取旧任务时补齐后来新增的可选字段，保持向后兼容。 */
export async function loadTask(taskId: string, tasksDir: string): Promise<InstallTask> {
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) throw new Error('Invalid task ID')
  const raw = await readFile(join(tasksDir, `${taskId}.json`), 'utf8')
  const task = JSON.parse(raw) as InstallTask
  return {
    ...task,
    locale: task.locale ?? DEFAULT_LOCALE,
  }
}

export async function listTasks(tasksDir: string): Promise<InstallTask[]> {
  await mkdir(tasksDir, { recursive: true })
  const files = (await readdir(tasksDir)).filter((name) => /^[a-zA-Z0-9_-]+\.json$/.test(name))
  const tasks = await Promise.all(
    files.map(async (name) => {
      try {
        return await loadTask(name.slice(0, -5), tasksDir)
      } catch {
        return undefined
      }
    }),
  )
  return tasks
    .filter((task): task is InstallTask => Boolean(task))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function pauseTask(options: {
  task: InstallTask
  tasksDir: string
}): Promise<InstallTask> {
  const task: InstallTask = {
    ...options.task,
    status: 'paused',
    finishedAt: undefined,
    updatedAt: timestamp(),
    plugins: options.task.plugins.map((plugin) =>
      plugin.status === 'running'
        ? {
            ...plugin,
            status: 'needs_rerun',
            error: undefined,
            errorCode: undefined,
            finishedAt: undefined,
          }
        : plugin,
    ),
  }
  await persistTask(task, options.tasksDir)
  return task
}

/**
 * 串行执行任务中的插件，并持续持久化状态与进度。
 *
 * 关键语义：
 * - 全量执行跳过已验证插件；单插件重试通过 `pluginFilter` 绕过；
 * - 未注册插件标记为依赖缺失，但继续执行后续不依赖它的插件；
 * - 用户取消会停止后续插件，并把尚未完成的项标记为 USER_CANCELLED；
 * - 单个插件抛错只标记该插件失败，任务继续跑其他独立插件；
 * - 只有 verify 成功后才调用 applyEnvironment，防止把无效路径持久化。
 * - 插件进度保留任务的运行状态，终态交给完成事件发布。
 */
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
    draft.finishedAt = undefined
    draft.resultLevel = undefined
  })
  await persistTask(nextTask, options.tasksDir)

  for (const plugin of nextTask.plugins) {
    if (options.abortSignal?.aborted) {
      nextTask = await (options.abortSignal.reason === 'paused' ? pauseTask : cancelTask)({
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

    const javaDependency =
      plugin.pluginId === 'maven-env'
        ? nextTask.plugins.find((entry) => entry.pluginId === 'java-env')
        : undefined
    if (javaDependency && javaDependency.status !== 'verified_success') {
      nextTask = withTaskUpdate(nextTask, (draft) => {
        const blocked = draft.plugins.find((entry) => entry.pluginId === plugin.pluginId)!
        blocked.status = 'failed'
        blocked.errorCode = 'PLUGIN_DEPENDENCY_MISSING'
        blocked.error = 'Java 未安装成功，Maven 已跳过 / Java must succeed before Maven.'
        blocked.finishedAt = timestamp()
      })
      await persistTask(nextTask, options.tasksDir)
      options.onProgress?.({
        taskId: nextTask.id,
        pluginId: plugin.pluginId,
        type: 'plugin_done',
        message: 'Java dependency failed; Maven skipped.',
        timestamp: timestamp(),
        taskSnapshot: nextTask,
      })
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
        // 重试模式清空历史日志，任务文件只保留本次重试的输出；
        // 安装归属（lastResult/context）由 prepareTaskPluginRetry 保留。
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
        // 检查点在外部命令之间回写，确保下一次 persistTask 不会丢失恢复信息。
        draftPlugin.lastResult = result
        await persistTask(nextTask, options.tasksDir)
      }

      // 执行顺序固定为 check -> prepare -> install -> verify，保证状态可预测。
      const reportPhase = (phase: TaskProgressEvent['phase']) =>
        options.onProgress?.({
          taskId: nextTask.id,
          pluginId: plugin.pluginId,
          type: 'phase_start',
          phase,
          message: `${plugin.pluginId}: ${phase}`,
          timestamp: timestamp(),
        })
      reportPhase('check')
      throwIfAborted(options.abortSignal)
      if (runner.check) {
        const checkResult = await runner.check(executionInput)
        if (!checkResult.pass) {
          throw new Error(checkResult.message ?? 'Plugin pre-check failed')
        }
      }

      throwIfAborted(options.abortSignal)
      if (runner.prepare) {
        reportPhase('prepare')
        await runner.prepare(executionInput)
      }

      throwIfAborted(options.abortSignal)
      reportPhase('install')
      const installResult = await runner.install(executionInput)
      // 验证失败或取消时仍保留卸载命令与服务信息，以便完整回滚。
      draftPlugin.lastResult = installResult
      await persistTask(nextTask, options.tasksDir)
      throwIfAborted(options.abortSignal)
      reportPhase('verify')
      const verifyResult = await runner.verify({
        ...executionInput,
        installResult,
      })

      if (verifyResult.status === 'verified_success') {
        reportPhase('environment')
        // 环境变量只在验证通过后写入；安装失败或验证失败都保留旧的 shell 配置。
        await options.applyEnvironment?.(installResult, plugin.pluginId)
      }

      nextTask = withTaskUpdate(nextTask, (draft) => {
        recordPluginResult(draft, plugin.pluginId, installResult, verifyResult)
      })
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
        // 取消不是插件故障：统一转入 cancelTask，避免被失败分析误分类。
        const paused = options.abortSignal?.reason === 'paused'
        nextTask = await (paused ? pauseTask : cancelTask)({
          task: nextTask,
          tasksDir: options.tasksDir,
        })
        await appendTaskLog(
          nextTask.id,
          [paused ? 'Task paused; download retained' : 'Task cancelled by user'],
          options.tasksDir,
        )
        options.onProgress?.({
          taskId: nextTask.id,
          pluginId: plugin.pluginId,
          type: 'command_error',
          message: paused ? 'Task paused; download retained' : 'Task cancelled by user',
          output: paused ? 'Task paused; download retained' : 'Task cancelled by user',
          timestamp: timestamp(),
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
        // 失败日志同时进入插件快照和任务日志文件，方便 UI 与导出诊断分工展示。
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
    updateTaskStatus(draft)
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
    // 子任务/恢复流程可关闭 task_done，避免向主任务频道发送重复完成事件。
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

/**
 * 取消未结束任务。
 *
 * 已结束任务直接返回，避免把成功/失败结果改写成 cancelled；
 * 未开始、待重跑和正在运行的插件统一标记失败，但错误码固定为
 * USER_CANCELLED，保留用户主动操作与真实故障的区别。
 */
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
    // 只改写尚未结束的插件；已经验证成功的插件保留真实结果，便于之后手动回滚。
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

/** 重置单个插件后，以 pluginFilter 模式重新进入同一任务执行器。 */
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

/**
 * 只重置目标插件，保留其他插件结果和任务级快照基线。
 *
 * 清除 verifyResult/context 是为了避免复用上次失败留下的“已验证”假象；
 * 保留 lastResult 则让插件知道上次已经安装到哪一步，从而执行幂等的补齐逻辑。
 */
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

    // 重试只重置目标插件；保留 lastResult，让插件判断已有文件是否需要幂等补齐。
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
    updateTaskStatus(draft)
  })

  await persistTask(resetTask, options.tasksDir)
  return resetTask
}
