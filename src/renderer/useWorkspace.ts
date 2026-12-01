/**
 * 渲染层顶层工作区。
 *
 * 负责把启动时加载的模板/版本数据、模板表单、主进程预检、任务进度事件、
 * 清理与回滚、快照和日志导出串成一条用户流程。所有真正执行安装的调用都
 * 通过 `window.envSetup` preload API 转发给主进程；本组件只维护可丢弃的 UI 状态，
 * 任务结果以主进程推送的 taskSnapshot 为准。
 */

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'

import type {
  BootstrapData,
  DetectedEnvironment,
  InstallTask,
  LogLevel,
  Primitive,
  PrecheckResult,
  ResolvedTemplate,
  RollbackResult,
  RollbackSuggestion,
  SnapshotMeta,
  TaskProgressEvent,
  SavedBundle,
  ManagedInstallation,
} from '../main/core/contracts'
import {
  DEFAULT_LOCALE,
  normalizeLocale,
  resolveLocalizedText,
  type AppLocale,
} from '../shared/locale'
import { changeTemplateValue, validateResolvedTemplateValues } from '../shared/templateFields'
import { getUiText } from './copy'
import { composeTemplates } from '../shared/bundles'

/** 顶栏导航覆盖配置、执行、工作台、快照和新手指南。 */
export type AppView = 'workspace' | 'install' | 'workbench' | 'snapshots' | 'guide' | 'environments'

/**
 * 为模板生成初始参数。
 *
 * 模板默认版本可能已从远端版本列表消失：此时自动改用列表首项，避免用户
 * 一打开页面就看到不可安装的版本。这里只修正“存在于模板字段中的版本键”，
 * 不会给不相关模板注入工具参数。
 */
function buildInitialValues(
  template: ResolvedTemplate,
  nodeLtsVersions: string[],
  javaLtsVersions: string[],
  pythonVersions: string[],
  gitVersions: string[],
  mysqlVersions: string[],
  redisVersions: string[],
  mavenVersions: string[],
): Record<string, Primitive> {
  // 先使用模板默认值，再用当前可用版本列表纠正已经失效的默认版本。
  const values = Object.fromEntries(
    Object.values(template.fields).map((field) => [field.key, field.value]),
  )

  const templateNodeVersion = values['node.nodeVersion']
  if (
    'node.nodeVersion' in values &&
    nodeLtsVersions.length > 0 &&
    (typeof templateNodeVersion !== 'string' || !nodeLtsVersions.includes(templateNodeVersion))
  ) {
    values['node.nodeVersion'] = nodeLtsVersions[0]
  }

  const templateJavaVersion = values['java.javaVersion']
  if (
    'java.javaVersion' in values &&
    javaLtsVersions.length > 0 &&
    (typeof templateJavaVersion !== 'string' || !javaLtsVersions.includes(templateJavaVersion))
  ) {
    values['java.javaVersion'] = javaLtsVersions[0]
  }

  const templatePythonVersion = values['python.pythonVersion']
  if (
    'python.pythonVersion' in values &&
    pythonVersions.length > 0 &&
    (typeof templatePythonVersion !== 'string' || !pythonVersions.includes(templatePythonVersion))
  ) {
    values['python.pythonVersion'] = pythonVersions[0]
  }

  const templateGitVersion = values['git.gitVersion']
  if (
    'git.gitVersion' in values &&
    gitVersions.length > 0 &&
    (typeof templateGitVersion !== 'string' || !gitVersions.includes(templateGitVersion))
  ) {
    values['git.gitVersion'] = gitVersions[0]
  }

  const templateMysqlVersion = values['mysql.mysqlVersion']
  if (
    'mysql.mysqlVersion' in values &&
    mysqlVersions.length > 0 &&
    (typeof templateMysqlVersion !== 'string' || !mysqlVersions.includes(templateMysqlVersion))
  ) {
    values['mysql.mysqlVersion'] = mysqlVersions[0]
  }

  const templateRedisVersion = values['redis.redisVersion']
  if (
    'redis.redisVersion' in values &&
    redisVersions.length > 0 &&
    (typeof templateRedisVersion !== 'string' || !redisVersions.includes(templateRedisVersion))
  ) {
    values['redis.redisVersion'] = redisVersions[0]
  }

  const templateMavenVersion = values['maven.mavenVersion']
  if (
    'maven.mavenVersion' in values &&
    mavenVersions.length > 0 &&
    (typeof templateMavenVersion !== 'string' || !mavenVersions.includes(templateMavenVersion))
  ) {
    values['maven.mavenVersion'] = mavenVersions[0]
  }

  const managerField = Object.values(template.fields).find((field) => field.key.endsWith('Manager'))
  const prefix = template.plugins[0]?.pluginId.replace(/-env$/, '')
  const direct = prefix === 'java' ? 'jdk' : prefix === 'node' ? 'nvm' : prefix
  return managerField && direct && managerField.enum?.includes(direct)
    ? changeTemplateValue(template, values, managerField.key, direct)
    : values
}

/**
 * 为表单版本选择器提供可选项。
 *
 * 正常情况下使用远端版本列表；列表为空（离线/接口失败）且已有当前值时，
 * 至少保留当前值，避免 select 变空导致用户无法看到已选版本。
 */
function buildFieldOptions(
  values: Record<string, Primitive>,
  nodeLtsVersions: string[],
  javaLtsVersions: string[],
  pythonVersions: string[],
  gitVersions: string[],
  mysqlVersions: string[],
  redisVersions: string[],
  mavenVersions: string[],
): Record<string, string[]> {
  const currentNodeVersion =
    typeof values['node.nodeVersion'] === 'string' ? values['node.nodeVersion'] : undefined
  const nodeVersions =
    nodeLtsVersions.length > 0 ? nodeLtsVersions : currentNodeVersion ? [currentNodeVersion] : []

  const currentJavaVersion =
    typeof values['java.javaVersion'] === 'string' ? values['java.javaVersion'] : undefined
  const javaVersionsList =
    javaLtsVersions.length > 0 ? javaLtsVersions : currentJavaVersion ? [currentJavaVersion] : []

  const currentPythonVersion =
    typeof values['python.pythonVersion'] === 'string' ? values['python.pythonVersion'] : undefined
  const pythonVersionsList =
    pythonVersions.length > 0 ? pythonVersions : currentPythonVersion ? [currentPythonVersion] : []

  const currentGitVersion =
    typeof values['git.gitVersion'] === 'string' ? values['git.gitVersion'] : undefined
  const gitVersionsList =
    gitVersions.length > 0 ? gitVersions : currentGitVersion ? [currentGitVersion] : []

  const currentMysqlVersion =
    typeof values['mysql.mysqlVersion'] === 'string' ? values['mysql.mysqlVersion'] : undefined
  const mysqlVersionsList =
    mysqlVersions.length > 0 ? mysqlVersions : currentMysqlVersion ? [currentMysqlVersion] : []

  const currentRedisVersion =
    typeof values['redis.redisVersion'] === 'string' ? values['redis.redisVersion'] : undefined
  const redisVersionsList =
    redisVersions.length > 0 ? redisVersions : currentRedisVersion ? [currentRedisVersion] : []

  const currentMavenVersion =
    typeof values['maven.mavenVersion'] === 'string' ? values['maven.mavenVersion'] : undefined
  const mavenVersionsList =
    mavenVersions.length > 0 ? mavenVersions : currentMavenVersion ? [currentMavenVersion] : []

  return {
    'node.nodeVersion': nodeVersions,
    'java.javaVersion': javaVersionsList,
    'python.pythonVersion': pythonVersionsList,
    'git.gitVersion': gitVersionsList,
    'mysql.mysqlVersion': mysqlVersionsList,
    'redis.redisVersion': redisVersionsList,
    'maven.mavenVersion': mavenVersionsList,
  }
}

/** 按稳定模板 ID 查找模板。 */
function getTemplateById(
  templates: ResolvedTemplate[],
  templateId: string,
): ResolvedTemplate | undefined {
  return templates.find((template) => template.id === templateId)
}

/** preload 可能处于旧版本、没有该可选方法；卸载时保持静默兼容。 */
function removeTaskProgressListenerSafely() {
  window.envSetup.removeTaskProgressListener?.()
}

/** 订阅主进程任务进度；只保留一个渲染层回调。 */
function registerTaskProgressListener(callback: (event: TaskProgressEvent) => void) {
  window.envSetup.onTaskProgress?.(callback)
}

/**
 * 应用根组件。
 *
 * 负责启动数据加载、模板/参数选择、预检、任务进度、快照与回滚等页面编排；
 * 所有会改变系统状态的操作都通过 `window.envSetup` 交给主进程执行。组件在
 * 参数或模板变化时清空预检结果；已完成任务独立保留，供工作台与历史记录查看。
 */
export function useWorkspace() {
  // ref 保存“最新值”，供异步 IPC/事件回调读取，不触发额外渲染。
  const selectedTemplateIdRef = useRef('')
  const activeTaskIdRef = useRef<string | undefined>(undefined)
  const [locale, setLocale] = useState<AppLocale>(() => {
    // 语言偏好持久化在 localStorage，刷新后直接恢复。
    if (typeof window === 'undefined') {
      return DEFAULT_LOCALE
    }

    return normalizeLocale(window.localStorage.getItem('envsetup.locale'))
  })
  const [currentView, setCurrentView] = useState<AppView>('workspace')
  const [templates, setTemplates] = useState<ResolvedTemplate[]>([])
  const [selectedTemplateIds, setSelectedTemplateIds] = useState<string[]>([])
  const [bootstrapInfo, setBootstrapInfo] = useState<BootstrapData>()
  const [tasks, setTasks] = useState<InstallTask[]>([])
  const [savedBundles, setSavedBundles] = useState<SavedBundle[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const [nodeLtsVersions, setNodeLtsVersions] = useState<string[]>([])
  const [javaLtsVersions, setJavaLtsVersions] = useState<string[]>([])
  const [pythonVersions, setPythonVersions] = useState<string[]>([])
  const [gitVersions, setGitVersions] = useState<string[]>([])
  const [mysqlVersions, setMysqlVersions] = useState<string[]>([])
  const [redisVersions, setRedisVersions] = useState<string[]>([])
  const [mavenVersions, setMavenVersions] = useState<string[]>([])
  const [values, setValues] = useState<Record<string, Primitive>>({})
  const [precheck, setPrecheck] = useState<PrecheckResult>()
  const [task, setTask] = useState<InstallTask>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [importMessage, setImportMessage] = useState<string>()
  const [taskProgressEvents, setTaskProgressEvents] = useState<TaskProgressEvent[]>([])
  const [taskMessage, setTaskMessage] = useState<string>()
  const [cleanupBackup, setCleanupBackup] = useState<{ snapshotId: string; message: string }>()
  const [snapshots, setSnapshots] = useState<SnapshotMeta>()
  const [rollbackResult, setRollbackResult] = useState<RollbackResult>()
  const [rollbackDialogOpen, setRollbackDialogOpen] = useState(false)
  const [rollbackSuggestions, setRollbackSuggestions] = useState<RollbackSuggestion[]>([])
  const [exportMessage, setExportMessage] = useState<string>()

  useEffect(() => {
    // 导出提示是一次性 toast，3 秒后自动消失。
    if (!exportMessage) {
      return undefined
    }

    const timeoutId = window.setTimeout(() => {
      setExportMessage(undefined)
    }, 3000)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [exportMessage])

  /** 向主进程日志服务发送一条渲染层事件；日志失败不影响当前操作。 */
  function emitLog(
    level: LogLevel,
    source: string,
    message: string,
    context?: Record<string, unknown>,
  ) {
    // 日志上报属于旁路能力，失败不应该打断用户操作。
    window.envSetup.writeLog({ level, source, message, context }).catch(() => {})
  }
  const syncBootstrapData = useCallback(
    (
      bootstrap: BootstrapData,
      preferredTemplateId?: string,
      options: { resetWorkspaceState?: boolean } = {},
    ) => {
      // preferredTemplateId 用于导入插件后自动选中新模板；
      // 否则尽量保持用户当前选择的模板，只有模板被移除才回退首项。
      const {
        templates: nextTemplates,
        nodeLtsVersions: nextNodeLtsVersions,
        javaLtsVersions: nextJavaLtsVersions,
        pythonVersions: nextPythonVersions,
        gitVersions: nextGitVersions,
        mysqlVersions: nextMysqlVersions,
        redisVersions: nextRedisVersions,
        mavenVersions: nextMavenVersions,
      } = bootstrap

      if (nextTemplates.length === 0) {
        setError('No templates found — fixtures/templates may be missing or empty')
        return
      }

      const nextSelectedTemplate =
        getTemplateById(nextTemplates, preferredTemplateId ?? selectedTemplateIdRef.current) ??
        nextTemplates[0]

      setTemplates(nextTemplates)
      setBootstrapInfo(bootstrap)
      setSelectedTemplateIds((current) => {
        const available = current.filter((id) => nextTemplates.some((t) => t.id === id))
        if (preferredTemplateId) return [nextSelectedTemplate.id]
        if (available.length) return available
        const preset = ['java-template', 'maven-template', 'git-template', 'mysql-template']
        return preset.every((id) => nextTemplates.some((t) => t.id === id))
          ? preset
          : [nextSelectedTemplate.id]
      })
      setNodeLtsVersions(nextNodeLtsVersions)
      setJavaLtsVersions(nextJavaLtsVersions)
      setPythonVersions(nextPythonVersions)
      setGitVersions(nextGitVersions)
      setMysqlVersions(nextMysqlVersions)
      setRedisVersions(nextRedisVersions)
      setMavenVersions(nextMavenVersions)
      setSelectedTemplateId(nextSelectedTemplate.id)
      selectedTemplateIdRef.current = nextSelectedTemplate.id
      setValues((previous) =>
        Object.assign(
          {},
          ...nextTemplates.map((template) =>
            buildInitialValues(
              template,
              nextNodeLtsVersions,
              nextJavaLtsVersions,
              nextPythonVersions,
              nextGitVersions,
              nextMysqlVersions,
              nextRedisVersions,
              nextMavenVersions,
            ),
          ),
          options.resetWorkspaceState ? {} : previous,
        ),
      )

      if (options.resetWorkspaceState) {
        // 导入插件/重新加载模板后，旧预检和任务结果都属于另一套模板，必须清空。
        setPrecheck(undefined)
        setTask(undefined)
        setTaskProgressEvents([])
        setTaskMessage(undefined)
        setCleanupBackup(undefined)
        setRollbackResult(undefined)
        setRollbackSuggestions([])
        setRollbackDialogOpen(false)
        activeTaskIdRef.current = undefined
      }
    },
    [],
  )

  const refreshSnapshots = useCallback(async () => {
    // 快照列表是主进程权威数据，不在渲染层合并增量。
    const nextSnapshots = await window.envSetup.listSnapshots()
    setSnapshots(nextSnapshots)
  }, [])

  const refreshBundles = useCallback(async () => {
    setSavedBundles((await window.envSetup.listBundles?.()) ?? [])
  }, [])

  useEffect(() => {
    void refreshBundles().catch((cause) => setError(String(cause)))
  }, [refreshBundles])

  const handleTaskProgressEvent = useEffectEvent((event: TaskProgressEvent) => {
    if (event.taskSnapshot)
      setTasks((history) => [
        event.taskSnapshot!,
        ...history.filter((entry) => entry.id !== event.taskId),
      ])
    // 只处理当前活动任务，防止旧任务事件污染新建任务视图。
    if (!activeTaskIdRef.current || event.taskId !== activeTaskIdRef.current) {
      return
    }

    setTaskProgressEvents((currentEvents) => {
      const last = currentEvents.at(-1)
      if (
        event.type === 'download_progress' &&
        last?.type === 'download_progress' &&
        last.pluginId === event.pluginId &&
        last.download?.fileName === event.download?.fileName
      )
        return [...currentEvents.slice(0, -1), event]
      return [...currentEvents.slice(-1999), event]
    })

    if (event.taskSnapshot) {
      // snapshot 携带主进程的完整任务状态；任务级状态和插件结果都以它为准。
      activeTaskIdRef.current = event.taskSnapshot.id
      setTask(event.taskSnapshot)

      if (
        event.taskSnapshot.rollbackSuggestions &&
        event.taskSnapshot.rollbackSuggestions.length > 0
      ) {
        // 失败任务返回回滚建议时自动打开对话框，但仍需用户确认才执行回滚。
        setRollbackSuggestions(event.taskSnapshot.rollbackSuggestions)
        setRollbackDialogOpen(true)
      }
    }

    if (event.type === 'task_done') {
      // 任务结束可能改变快照可删除状态，刷新列表。
      void refreshSnapshots().catch((cause) => setError(String(cause)))
    }
  })

  useEffect(() => {
    // 语言变化同步到 <html lang>、窗口标题和持久化存储。
    document.documentElement.lang = locale
    document.title = getUiText(locale, 'documentTitle')
    window.localStorage.setItem('envsetup.locale', locale)
  }, [locale])

  useEffect(() => {
    // 启动时只抓取一次首屏数据；active 防止组件卸载后 setState。
    selectedTemplateIdRef.current = selectedTemplateId
  }, [selectedTemplateId])

  useEffect(() => {
    // 任务进度是全局单通道；组件重新挂载时替换回调并清掉旧监听器。
    activeTaskIdRef.current = task?.id
  }, [task?.id])

  useEffect(() => {
    let active = true

    /** 首次挂载时加载模板与版本数据，并丢弃卸载后才返回的结果。 */
    async function loadTemplates() {
      try {
        // 启动时一次性加载模板和版本清单，避免页面初始化阶段多次请求主进程。
        const bootstrap = await window.envSetup.loadBootstrap()
        if (!active) {
          return
        }
        if (bootstrap.templates.length === 0) {
          setLoading(false)
          setError('No templates found — fixtures/templates may be missing or empty')
          return
        }

        syncBootstrapData(bootstrap)
        setLoading(false)
      } catch (loadError) {
        setLoading(false)
        if (!active) {
          return
        }
        setError(loadError instanceof Error ? loadError.message : String(loadError))
      }
    }

    void loadTemplates()

    return () => {
      active = false
    }
  }, [syncBootstrapData])

  useEffect(() => {
    registerTaskProgressListener((event) => {
      handleTaskProgressEvent(event)
    })

    void refreshSnapshots().catch((cause) => setError(String(cause)))

    return () => {
      // 组件卸载时清理 IPC 监听器，防止重复挂载后收到旧任务事件。
      removeTaskProgressListenerSafely()
    }
  }, [refreshSnapshots])

  const selectedTemplate =
    selectedTemplateIds.length && templates.length
      ? composeTemplates(templates, selectedTemplateIds)
      : undefined
  // 表单校验在渲染层即时执行，但主进程仍会再次校验/解析；这里用于禁用按钮。
  const validationErrors = selectedTemplate
    ? validateResolvedTemplateValues(selectedTemplate, values, locale)
    : {}
  const canCreateTask =
    Boolean(selectedTemplate) &&
    (selectedTemplate?.plugins.length ?? 0) > 0 &&
    Object.keys(validationErrors).length === 0 &&
    precheck !== undefined &&
    precheck.level !== 'block'

  /** 单独配置一个工具，保留已有任务并清空旧配置的预检与回滚提示。 */
  function handleSelectTemplate(templateId: string) {
    emitLog('info', 'renderer', 'template:select', { templateId })
    const template = getTemplateById(templates, templateId)
    if (!template) {
      return
    }

    // 新配置需要重新预检；已有任务仍使用创建时保存的参数。
    setSelectedTemplateId(templateId)
    setSelectedTemplateIds([templateId])
    setValues((previous) => ({
      ...previous,
      ...buildInitialValues(
        template,
        nodeLtsVersions,
        javaLtsVersions,
        pythonVersions,
        gitVersions,
        mysqlVersions,
        redisVersions,
        mavenVersions,
      ),
    }))
    setPrecheck(undefined)
    setTaskProgressEvents([])
    setTaskMessage(undefined)
    setError(undefined)
    setCleanupBackup(undefined)
    setRollbackResult(undefined)
    setRollbackSuggestions([])
    setRollbackDialogOpen(false)
  }

  /** 更新一个模板字段，并让旧预检和回滚建议立即失效。 */
  function handleChange(key: string, value: Primitive) {
    // 表单字段联动同时更新依赖路径，已有任务的参数保持不变。
    emitLog('info', 'renderer', 'form:change', { key, value })
    setValues((currentValues) =>
      changeTemplateValue(
        templates.find((template) => key in template.fields),
        currentValues,
        key,
        value,
      ),
    )
    setPrecheck(undefined)
    setTaskProgressEvents([])
    setTaskMessage(undefined)
    setError(undefined)
    setRollbackResult(undefined)
    setRollbackSuggestions([])
    setRollbackDialogOpen(false)
  }

  /** 调用主进程执行只读预检，结果用于解锁任务创建。 */
  async function handleRunPrecheck() {
    // 预检是只读操作，不创建任务，也不开始快照。
    if (!selectedTemplate) {
      return
    }

    emitLog('info', 'renderer', 'precheck:run', { templateId: selectedTemplate.id })
    setBusy(true)
    setError(undefined)

    try {
      const nextPrecheck = await window.envSetup.runPrecheck({
        templateId: selectedTemplate.id,
        templateIds: selectedTemplateIds,
        values,
        locale,
      })
      setPrecheck(nextPrecheck)
    } catch (runError) {
      const msg = runError instanceof Error ? runError.message : String(runError)
      emitLog('error', 'renderer', 'precheck:run failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 校验通过后创建任务快照，此时尚未执行任何安装命令。 */
  async function handleCreateTask() {
    if (!selectedTemplate || !canCreateTask) {
      return
    }

    emitLog('info', 'renderer', 'task:create', { templateId: selectedTemplate.id, values })
    setBusy(true)
    setError(undefined)

    try {
      const nextTask = await window.envSetup.createTask({
        templateId: selectedTemplate.id,
        templateIds: selectedTemplateIds,
        name: resolveLocalizedText(selectedTemplate.name, locale),
        values,
        precheck,
        locale,
        rollbackBaseSnapshotId: cleanupBackup?.snapshotId,
      })
      setTask(nextTask)
      setTaskProgressEvents([])
      activeTaskIdRef.current = nextTask.id
    } catch (createError) {
      const msg = createError instanceof Error ? createError.message : String(createError)
      emitLog('error', 'renderer', 'task:create failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 启动当前任务；实际进度通过 task:progress 事件回传。 */
  async function handleStartTask() {
    if (!task) {
      return
    }

    emitLog('info', 'renderer', 'task:start', { taskId: task.id })
    setBusy(true)
    setError(undefined)
    setTaskProgressEvents([])
    setRollbackResult(undefined)
    setRollbackSuggestions([])
    setRollbackDialogOpen(false)

    try {
      activeTaskIdRef.current = task.id
      const nextTask = await window.envSetup.startTask(task.id)
      acceptTask(nextTask)
      await refreshSnapshots()
    } catch (startError) {
      const msg = startError instanceof Error ? startError.message : String(startError)
      emitLog('error', 'renderer', 'task:start failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 请求主进程取消当前任务，并接收收口后的最终任务状态。 */
  async function handleCancelTask() {
    // 取消通过 AbortController 传递给正在执行的命令；主进程负责收口状态。
    if (!task) {
      return
    }

    emitLog('info', 'renderer', 'task:cancel', { taskId: task.id })
    setBusy(true)
    setError(undefined)

    try {
      const nextTask = await window.envSetup.cancelTask(task.id)
      setTask(nextTask)
    } catch (cancelError) {
      const msg = cancelError instanceof Error ? cancelError.message : String(cancelError)
      emitLog('error', 'renderer', 'task:cancel failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  async function handlePauseTask() {
    if (!task || busy) return
    setBusy(true)
    try {
      acceptTask(await window.envSetup.pauseTask(task.id))
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 选择并导入插件，成功后重新加载模板并自动选中新模板。 */
  async function handleImportPlugin() {
    emitLog('info', 'renderer', 'plugin:import')
    setBusy(true)
    setError(undefined)
    setImportMessage(undefined)

    try {
      const pluginPath = await window.envSetup.pickPluginImportPath()
      if (!pluginPath) {
        return
      }
      const importedPlugin = await window.envSetup.importPluginFromPath(pluginPath)
      // 导入完成后重新加载 bootstrap，并选中刚刚生成的新模板。
      syncBootstrapData(await window.envSetup.loadBootstrap(), importedPlugin.templateId, {
        resetWorkspaceState: true,
      })
      setImportMessage(getUiText(locale, 'importPluginSuccess'))
    } catch (importError) {
      const msg = importError instanceof Error ? importError.message : String(importError)
      emitLog('error', 'renderer', 'plugin:import failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 只重试指定失败插件，保留任务内其他插件的既有结果。 */
  async function handleRetryPlugin(pluginId: string) {
    if (!task) {
      return
    }

    emitLog('info', 'renderer', 'task:retry', { taskId: task.id, pluginId })
    setBusy(true)
    setError(undefined)
    setTaskProgressEvents([])
    setRollbackResult(undefined)
    setRollbackSuggestions([])
    setRollbackDialogOpen(false)

    try {
      activeTaskIdRef.current = task.id
      const nextTask = await window.envSetup.retryPlugin(task.id, pluginId)
      acceptTask(nextTask)
      await refreshSnapshots()
    } catch (retryError) {
      const msg = retryError instanceof Error ? retryError.message : String(retryError)
      emitLog('error', 'renderer', 'task:retry failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 将某个插件的环境变更预览并写入独立的用户级托管块。 */
  async function handleApplyEnvChanges(pluginId: string) {
    if (!task) {
      return
    }

    emitLog('info', 'renderer', 'env:apply', { pluginId })
    const plugin = task.plugins.find((entry) => entry.pluginId === pluginId)
    const changes = plugin?.lastResult?.envChanges ?? []
    if (changes.length === 0) {
      return
    }

    setBusy(true)
    setError(undefined)

    try {
      // preview 只做统计；真正的写入按插件 ID 使用独立托管块。
      await window.envSetup.previewEnvChanges(changes)
      // 每个插件写入自己的托管块，后应用的插件不会覆盖之前插件写入的配置。
      const result = await window.envSetup.applyEnvChanges({ changes, blockId: pluginId })
      if (result.executionMode === 'dry_run') {
        const targets = result.plannedTargets ?? []
        setTaskMessage(
          targets.length > 0
            ? `${getUiText(locale, 'applyEnvChangesDryRun')} ${getUiText(locale, 'plannedTargetsLabel')}: ${targets.join(', ')}`
            : getUiText(locale, 'applyEnvChangesDryRun'),
        )
      } else {
        setTaskMessage(
          `${getUiText(locale, 'applyEnvChangesSuccess')} (${result.applied.length}/${changes.length})`,
        )
      }
    } catch (applyError) {
      const msg = applyError instanceof Error ? applyError.message : String(applyError)
      emitLog('error', 'renderer', 'env:apply failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 批量清理用户选中的受支持环境，并在真实清理后刷新预检。 */
  async function handleCleanupDetections(detections: DetectedEnvironment[]) {
    if (!selectedTemplate || detections.length === 0) {
      return
    }

    emitLog('info', 'renderer', 'cleanup:batch', { count: detections.length })
    setBusy(true)
    setError(undefined)

    try {
      const cleanupTargets = detections.filter((detection) => detection.cleanupSupported)
      // 主进程会在 real-run 时自行创建清理前快照；渲染层不用也不应伪造快照。
      const cleanupResult = await window.envSetup.cleanupEnvironments(cleanupTargets)
      const cleanupErrors = cleanupResult.errors.map((entry) => entry.error)

      if (cleanupResult.executionMode === 'dry_run') {
        // 演练模式不删除任何内容，也没有备份快照，只展示计划删除的路径。
        const plannedPaths = cleanupResult.results.flatMap(
          (entry) => entry.plannedRemovePaths ?? [],
        )
        setTaskMessage(
          plannedPaths.length > 0
            ? `${getUiText(locale, 'cleanupDryRun')} ${getUiText(locale, 'cleanupPlannedPaths')}: ${plannedPaths.join(', ')}`
            : getUiText(locale, 'cleanupDryRun'),
        )
        if (cleanupErrors.length > 0) {
          setError(cleanupErrors.join(' | '))
        }
        return
      }

      if (cleanupResult.snapshotId) {
        // 记录清理备份，允许用户在同一页面一键恢复到清理前状态。
        setCleanupBackup({
          snapshotId: cleanupResult.snapshotId,
          message: cleanupResult.message,
        })
      }
      setTaskMessage(cleanupResult.message)

      const nextPrecheck = await window.envSetup.runPrecheck({
        templateId: selectedTemplate.id,
        templateIds: selectedTemplateIds,
        values,
        locale,
      })
      // 清理会改变本地环境状态，因此完成后立刻重跑预检刷新界面。
      setPrecheck(nextPrecheck)

      if (cleanupErrors.length > 0) {
        setError(cleanupErrors.join(' | '))
      }
    } catch (cleanupError) {
      const msg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      emitLog('error', 'renderer', 'cleanup:batch failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 使用清理前自动快照恢复，仅成功后移除备份入口。 */
  async function handleRollbackCleanup() {
    if (!selectedTemplate || !cleanupBackup) {
      return
    }

    emitLog('info', 'renderer', 'rollback:cleanup', { snapshotId: cleanupBackup.snapshotId })
    setBusy(true)
    setError(undefined)

    try {
      const rollbackResult = await window.envSetup.executeRollback({
        snapshotId: cleanupBackup.snapshotId,
      })
      setTaskMessage(rollbackResult.message)

      const nextPrecheck = await window.envSetup.runPrecheck({
        templateId: selectedTemplate.id,
        templateIds: selectedTemplateIds,
        values,
        locale,
      })
      // 回滚后同样需要重新探测环境，保证后续创建任务使用的是恢复后的状态。
      setPrecheck(nextPrecheck)

      if (rollbackResult.success) {
        // 成功后不再提供相同备份按钮；失败则保留以便修复后重试。
        setCleanupBackup(undefined)
        await refreshSnapshots()
      } else {
        setError(
          rollbackResult.errors.map((entry) => entry.error).join(' | ') || rollbackResult.message,
        )
      }
    } catch (rollbackError) {
      const msg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      emitLog('error', 'renderer', 'rollback:cleanup failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 打开目录选择器并把结果作为普通字段变更写回表单。 */
  async function handlePickDirectory(key: string) {
    // 目录选择只修改一个 path 字段，后续联动与普通表单输入一致。
    const selectedPath = await window.envSetup.pickDirectory(
      typeof values[key] === 'string' ? values[key] : undefined,
    )

    if (!selectedPath) {
      return
    }

    handleChange(key, selectedPath)
  }

  /** 为当前任务创建手动快照，并刷新主进程返回的快照列表。 */
  async function handleCreateSnapshot() {
    if (!task) {
      setError(
        locale === 'zh-CN'
          ? '请先创建任务，再创建快照。'
          : 'Create a task before creating a snapshot.',
      )
      return
    }

    emitLog('info', 'renderer', 'snapshot:create', { taskId: task.id })
    setBusy(true)
    setError(undefined)

    try {
      await window.envSetup.createSnapshot({
        taskId: task.id,
        label: `${task.templateId}-manual`,
      })
      await refreshSnapshots()
      setTaskMessage(locale === 'zh-CN' ? '快照已创建。' : 'Snapshot created.')
    } catch (snapshotError) {
      const msg = snapshotError instanceof Error ? snapshotError.message : String(snapshotError)
      emitLog('error', 'renderer', 'snapshot:create failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 删除快照；对象回收和引用计数由主进程负责。 */
  async function handleDeleteSnapshot(snapshotId: string) {
    // 删除由主进程做引用计数 GC；成功后刷新列表。
    emitLog('info', 'renderer', 'snapshot:delete', { snapshotId })
    setBusy(true)
    setError(undefined)

    try {
      await window.envSetup.deleteSnapshot(snapshotId)
      await refreshSnapshots()
    } catch (deleteError) {
      const msg = deleteError instanceof Error ? deleteError.message : String(deleteError)
      emitLog('error', 'renderer', 'snapshot:delete failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 把手动选择的快照包装成高置信度建议，复用统一回滚确认流程。 */
  function handleOpenSnapshotRollback(snapshotId: string) {
    // 手动选择快照时构造一个 high confidence 建议，复用统一回滚确认对话框。
    const snapshot = snapshots?.snapshots.find((entry) => entry.id === snapshotId)
    if (!snapshot) {
      return
    }

    setRollbackResult(undefined)
    setRollbackSuggestions([
      {
        snapshotId,
        snapshotLabel: snapshot.label,
        createdAt: snapshot.createdAt,
        reason:
          locale === 'zh-CN'
            ? '由快照列表手动选择，立即恢复到该状态。'
            : 'Manually selected from the snapshot list for immediate restore.',
        confidence: 'high',
      },
    ])
    setRollbackDialogOpen(true)
  }

  /** 执行回滚并刷新快照、预检和任务中的回滚建议。 */
  async function handleExecuteRollback(snapshotId: string) {
    emitLog('info', 'renderer', 'rollback:execute', { snapshotId })
    setBusy(true)
    setError(undefined)
    setRollbackResult(undefined)

    try {
      const result = await window.envSetup.executeRollback({
        snapshotId,
      })
      setRollbackResult(result)
      setTaskMessage(result.message)
      await refreshSnapshots()

      if (selectedTemplate) {
        // 回滚会改变工具链/环境变量，必须重新预检才能继续创建任务。
        const nextPrecheck = await window.envSetup.runPrecheck({
          templateId: selectedTemplate.id,
          templateIds: selectedTemplateIds,
          values,
          locale,
        })
        setPrecheck(nextPrecheck)
      }

      if (result.success) {
        setRollbackDialogOpen(false)
        setRollbackSuggestions([])
        setTask((currentTask) =>
          currentTask ? { ...currentTask, rollbackSuggestions: undefined } : currentTask,
        )
        const history = await window.envSetup.listTasks?.()
        if (history) {
          setTasks(history)
          const restored = history.find((entry) => entry.id === activeTaskIdRef.current)
          if (restored) acceptTask(restored)
        }
      }
    } catch (rollbackError) {
      const msg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
      emitLog('error', 'renderer', 'rollback:execute failed', { error: msg })
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  /** 导出诊断日志；用户取消保存时不视为错误。 */
  async function handleExportLogs(format: 'text' | 'json') {
    emitLog('info', 'renderer', 'log:export', { format })
    setBusy(true)
    setExportMessage(undefined)
    setError(undefined)

    try {
      const result = await window.envSetup.exportLogs(format)
      if (result) {
        setExportMessage(getUiText(locale, 'exportLogsSuccess'))
      } else {
        setExportMessage(getUiText(locale, 'exportLogsCancelled'))
      }
    } catch (exportError) {
      const msg = exportError instanceof Error ? exportError.message : String(exportError)
      emitLog('error', 'renderer', 'log:export failed', { error: msg })
      setError(`${getUiText(locale, 'exportLogsError')}: ${msg}`)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    let active = true
    window.envSetup
      .listTasks?.()
      .then((history) => {
        if (!active) return
        setTasks(history)
        if (!activeTaskIdRef.current && history[0]) {
          activeTaskIdRef.current = history[0].id
          setTask(history[0])
        }
      })
      .catch((cause) => {
        if (active) setError(String(cause))
      })
    return () => {
      active = false
    }
  }, [])

  function handleSelectTemplates(ids: string[]) {
    if (busy || task?.status === 'running') return
    try {
      if (ids.length) composeTemplates(templates, ids)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return
    }
    setSelectedTemplateIds(ids)
    setPrecheck(undefined)
    setError(undefined)
    setCleanupBackup(undefined)
  }

  function handleLoadBundle(bundle: SavedBundle) {
    if (busy || task?.status === 'running') return
    try {
      composeTemplates(templates, bundle.templateIds)
    } catch (cause) {
      setError(String(cause))
      return
    }
    setSelectedTemplateIds(bundle.templateIds)
    setValues((current) => ({ ...current, ...bundle.values }))
    setPrecheck(undefined)
    setCleanupBackup(undefined)
    setError(undefined)
    setCurrentView('workspace')
  }

  function handleConfigureVersion(installation: ManagedInstallation, version: string) {
    if (busy || task?.status === 'running') return
    const template = templates.find((entry) =>
      entry.plugins.some((plugin) => plugin.pluginId === installation.pluginId),
    )
    if (!template) {
      setError('对应模板不可用 / The installation template is unavailable.')
      return
    }
    const prefix = installation.pluginId.replace(/-env$/, '')
    const next = Object.fromEntries(
      Object.entries(installation.params).map(([key, value]) => [`${prefix}.${key}`, value]),
    )
    next[`${prefix}.${prefix}Version`] = version
    setSelectedTemplateIds([template.id])
    setValues((current) => ({ ...current, ...next }))
    setPrecheck(undefined)
    setCleanupBackup(undefined)
    setCurrentView('workspace')
  }

  function acceptTask(next: InstallTask) {
    if (activeTaskIdRef.current !== next.id) setTaskProgressEvents([])
    activeTaskIdRef.current = next.id
    const latest = (current: InstallTask | undefined) =>
      current?.id === next.id &&
      (current.updatedAt > next.updatedAt ||
        (current.updatedAt === next.updatedAt && current.finishedAt && !next.finishedAt))
        ? current
        : next
    setTask(latest)
    setTasks((history) => [
      latest(history.find((entry) => entry.id === next.id)),
      ...history.filter((entry) => entry.id !== next.id),
    ])
  }

  async function handleInstallBundle(confirmWarnings = false) {
    if (
      !selectedTemplate ||
      busy ||
      task?.status === 'running' ||
      Object.keys(validationErrors).length
    )
      return
    setBusy(true)
    setError(undefined)
    try {
      const checked =
        precheck ??
        (await window.envSetup.runPrecheck({
          templateId: selectedTemplate.id,
          templateIds: selectedTemplateIds,
          values,
          locale,
        }))
      setPrecheck(checked)
      if (!precheck && checked.enhanced) return
      if (checked.level === 'block' || (checked.level === 'warn' && !confirmWarnings)) return
      const next = await window.envSetup.createTask({
        templateId: selectedTemplate.id,
        templateIds: selectedTemplateIds,
        name: resolveLocalizedText(selectedTemplate.name, locale),
        values,
        precheck: checked,
        locale,
        rollbackBaseSnapshotId: cleanupBackup?.snapshotId,
      })
      acceptTask(next)
      setTaskProgressEvents([])
      setCurrentView('install')
      const running = await window.envSetup.startTask(next.id)
      acceptTask(running)
      await refreshSnapshots()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return {
    locale,
    setLocale,
    currentView,
    setCurrentView,
    templates,
    selectedTemplate,
    selectedTemplateId,
    selectedTemplateIds,
    values,
    validationErrors,
    precheck,
    task,
    tasks,
    savedBundles,
    refreshBundles,
    handleLoadBundle,
    handleConfigureVersion,
    loading,
    bootstrapInfo,
    busy,
    error,
    setError,
    importMessage,
    taskProgressEvents,
    taskMessage,
    cleanupBackup,
    snapshots,
    rollbackResult,
    rollbackDialogOpen,
    setRollbackDialogOpen,
    rollbackSuggestions,
    setRollbackSuggestions,
    setRollbackResult,
    exportMessage,
    canCreateTask,
    handleSelectTemplate,
    handleSelectTemplates,
    handleChange,
    handleRunPrecheck,
    handleCreateTask,
    handleStartTask,
    handleCancelTask,
    handlePauseTask,
    handleImportPlugin,
    handleCleanupDetections,
    handleRollbackCleanup,
    handlePickDirectory,
    handleCreateSnapshot,
    handleDeleteSnapshot,
    handleOpenSnapshotRollback,
    handleExecuteRollback,
    handleExportLogs,
    handleRetryPlugin,
    handleApplyEnvChanges,
    handleInstallBundle,
    acceptTask,
    fieldOptions: buildFieldOptions(
      values,
      nodeLtsVersions,
      javaLtsVersions,
      pythonVersions,
      gitVersions,
      mysqlVersions,
      redisVersions,
      mavenVersions,
    ),
  }
}

export type Workspace = ReturnType<typeof useWorkspace>
