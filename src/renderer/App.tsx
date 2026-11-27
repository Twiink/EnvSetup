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
} from '../main/core/contracts'
import { DEFAULT_LOCALE, normalizeLocale, type AppLocale } from '../shared/locale'
import { changeTemplateValue, validateResolvedTemplateValues } from '../shared/templateFields'
import { getLocaleButtonLabel, getUiText } from './copy'
import { BeginnerGuidePanel } from './components/BeginnerGuidePanel'
import { OverrideForm } from './components/OverrideForm'
import { PrecheckPanel } from './components/PrecheckPanel'
import { RollbackDialog } from './components/RollbackDialog'
import { SnapshotPanel } from './components/SnapshotPanel'
import { TaskPanel } from './components/TaskPanel'
import { TemplatePanel } from './components/TemplatePanel'
import { DatabasePanel } from './components/DatabasePanel'

/** 顶栏可切换的两个视图：安装工作区和新手知识中心。 */
type AppView = 'workspace' | 'guide'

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

  return values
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
 * 参数或模板变化时主动让派生结果失效，避免继续展示上一套环境的数据。
 */
export default function App() {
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
      setNodeLtsVersions(nextNodeLtsVersions)
      setJavaLtsVersions(nextJavaLtsVersions)
      setPythonVersions(nextPythonVersions)
      setGitVersions(nextGitVersions)
      setMysqlVersions(nextMysqlVersions)
      setRedisVersions(nextRedisVersions)
      setMavenVersions(nextMavenVersions)
      setSelectedTemplateId(nextSelectedTemplate.id)
      selectedTemplateIdRef.current = nextSelectedTemplate.id
      setValues(
        buildInitialValues(
          nextSelectedTemplate,
          nextNodeLtsVersions,
          nextJavaLtsVersions,
          nextPythonVersions,
          nextGitVersions,
          nextMysqlVersions,
          nextRedisVersions,
          nextMavenVersions,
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

  const handleTaskProgressEvent = useEffectEvent((event: TaskProgressEvent) => {
    // 只处理当前活动任务，防止旧任务事件污染新建任务视图。
    if (!activeTaskIdRef.current || event.taskId !== activeTaskIdRef.current) {
      return
    }

    setTaskProgressEvents((currentEvents) => [...currentEvents, event])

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
      void refreshSnapshots()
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
          setError('No templates found — fixtures/templates may be missing or empty')
          return
        }

        syncBootstrapData(bootstrap)
      } catch (loadError) {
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

    void refreshSnapshots()

    return () => {
      // 组件卸载时清理 IPC 监听器，防止重复挂载后收到旧任务事件。
      removeTaskProgressListenerSafely()
    }
  }, [refreshSnapshots])

  const selectedTemplate = getTemplateById(templates, selectedTemplateId)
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

  /** 切换模板并清空所有依赖旧参数与旧环境的预检、任务和回滚状态。 */
  function handleSelectTemplate(templateId: string) {
    emitLog('info', 'renderer', 'template:select', { templateId })
    const template = getTemplateById(templates, templateId)
    if (!template) {
      return
    }

    // 切换模板后，预检、任务结果和清理备份都不再可信，需要整体重置。
    setSelectedTemplateId(templateId)
    setValues(
      buildInitialValues(
        template,
        nodeLtsVersions,
        javaLtsVersions,
        pythonVersions,
        gitVersions,
        mysqlVersions,
        redisVersions,
        mavenVersions,
      ),
    )
    setPrecheck(undefined)
    setTask(undefined)
    setTaskProgressEvents([])
    setTaskMessage(undefined)
    setError(undefined)
    setCleanupBackup(undefined)
    setRollbackResult(undefined)
    setRollbackSuggestions([])
    setRollbackDialogOpen(false)
    activeTaskIdRef.current = undefined
  }

  /** 更新一个模板字段，并让旧预检、任务和回滚建议立即失效。 */
  function handleChange(key: string, value: Primitive) {
    // 表单字段联动同时更新依赖路径；任何参数变化都使旧预检/任务失效。
    emitLog('info', 'renderer', 'form:change', { key, value })
    setValues((currentValues) => changeTemplateValue(selectedTemplate, currentValues, key, value))
    setPrecheck(undefined)
    setTask(undefined)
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
      setTask(nextTask)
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
      setTask(nextTask)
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

  return (
    // 样式以内联为主，保持组件独立；颜色/间距与桌面应用浅色主题一致。
    <main
      style={{
        minHeight: '100vh',
        padding: '2.5rem 2rem',
        background: 'linear-gradient(135deg, #FFFDFB 0%, #F7F3EE 100%)',
        color: '#3D3531',
        fontFamily: '"Inter", "Helvetica Neue", sans-serif',
      }}
    >
      <div style={{ maxWidth: '1200px', margin: '0 auto', display: 'grid', gap: '2rem' }}>
        <header
          style={{
            display: 'grid',
            gap: '0.75rem',
            padding: '2rem',
            borderRadius: '16px',
            background: '#FFFFFF',
            border: '1px solid #EFEAE4',
            boxShadow: '0 4px 16px rgba(169, 132, 103, 0.04)',
          }}
        >
          <p
            style={{
              margin: 0,
              fontSize: '0.8rem',
              letterSpacing: '0.15em',
              textTransform: 'uppercase',
              color: '#D47A6A',
              fontWeight: 600,
            }}
          >
            {getUiText(locale, 'appBadge')}
          </p>
          <h1
            style={{
              margin: 0,
              fontSize: 'clamp(2rem, 4vw, 3rem)',
              fontWeight: 500,
              letterSpacing: '-0.02em',
              color: '#2A2421',
            }}
          >
            {getUiText(locale, 'appTitle')}
          </h1>
          <p style={{ margin: 0, maxWidth: '54rem', color: '#7D746D', lineHeight: 1.6 }}>
            {getUiText(locale, 'appDescription')}
          </p>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              gap: '1rem',
              flexWrap: 'wrap',
              marginTop: '0.5rem',
            }}
          >
            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
              {(
                [
                  ['workspace', 'workspaceView'],
                  ['guide', 'guideView'],
                ] as const
              ).map(([view, labelKey]) => (
                <button
                  key={view}
                  type="button"
                  onClick={() => {
                    emitLog('info', 'renderer', 'view:switch', { to: view })
                    setCurrentView(view)
                  }}
                  aria-pressed={currentView === view}
                  style={{
                    borderRadius: '999px',
                    border: currentView === view ? '1px solid #D47A6A' : '1px solid #EFEAE4',
                    padding: '0.45rem 0.95rem',
                    background: currentView === view ? '#FFF0EE' : '#FFFFFF',
                    color: currentView === view ? '#D47A6A' : '#7D746D',
                    cursor: 'pointer',
                    fontSize: '0.85rem',
                    fontWeight: currentView === view ? 600 : 500,
                    transition: 'all 0.2s',
                  }}
                >
                  {getUiText(locale, labelKey)}
                </button>
              ))}
            </div>

            <div
              style={{
                display: 'flex',
                gap: '0.75rem',
                alignItems: 'center',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: '0.85rem', color: '#7D746D' }}>
                {getUiText(locale, 'languageLabel')}
              </span>
              {(['zh-CN', 'en'] as const).map((targetLocale) => (
                <button
                  key={targetLocale}
                  type="button"
                  onClick={() => {
                    emitLog('info', 'renderer', 'locale:switch', { to: targetLocale })
                    setLocale(targetLocale)
                  }}
                  aria-pressed={locale === targetLocale}
                  style={{
                    borderRadius: '6px',
                    border: locale === targetLocale ? '1px solid #D47A6A' : '1px solid #EFEAE4',
                    padding: '0.4rem 0.8rem',
                    background: locale === targetLocale ? '#FFF0EE' : '#FFFFFF',
                    color: locale === targetLocale ? '#D47A6A' : '#7D746D',
                    cursor: 'pointer',
                    fontSize: '0.85rem',
                    fontWeight: locale === targetLocale ? 500 : 400,
                    transition: 'all 0.2s',
                  }}
                >
                  {getLocaleButtonLabel(targetLocale)}
                </button>
              ))}
              <span style={{ color: '#EFEAE4' }}>|</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleExportLogs('text')}
                style={{
                  borderRadius: '6px',
                  border: '1px solid #EFEAE4',
                  padding: '0.4rem 0.8rem',
                  background: busy ? '#F7F3EE' : '#FFFFFF',
                  color: busy ? '#A49C95' : '#7D746D',
                  cursor: busy ? 'not-allowed' : 'pointer',
                  fontSize: '0.85rem',
                  fontWeight: 400,
                  transition: 'all 0.2s',
                }}
              >
                {getUiText(locale, 'exportLogsText')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleExportLogs('json')}
                style={{
                  borderRadius: '6px',
                  border: '1px solid #EFEAE4',
                  padding: '0.4rem 0.8rem',
                  background: busy ? '#F7F3EE' : '#FFFFFF',
                  color: busy ? '#A49C95' : '#7D746D',
                  cursor: busy ? 'not-allowed' : 'pointer',
                  fontSize: '0.85rem',
                  fontWeight: 400,
                  transition: 'all 0.2s',
                }}
              >
                {getUiText(locale, 'exportLogsJson')}
              </button>
            </div>
          </div>
        </header>

        {error ? (
          <div
            role="alert"
            style={{
              padding: '1.25rem',
              borderRadius: '12px',
              background: '#FFF0F0',
              color: '#C65D5D',
              border: '1px solid #F5D5D5',
              fontSize: '0.95rem',
            }}
          >
            {error}
          </div>
        ) : null}

        {exportMessage ? (
          <div
            role="status"
            style={{
              padding: '1.25rem',
              borderRadius: '12px',
              background: '#F2F6ED',
              color: '#6B8E53',
              border: '1px solid #DEE8D5',
              fontSize: '0.95rem',
            }}
          >
            {exportMessage}
          </div>
        ) : null}

        {currentView === 'workspace' && importMessage ? (
          <div
            role="status"
            style={{
              padding: '1.25rem',
              borderRadius: '12px',
              background: '#F2F6ED',
              color: '#6B8E53',
              border: '1px solid #DEE8D5',
              fontSize: '0.95rem',
            }}
          >
            {importMessage}
          </div>
        ) : null}

        {currentView === 'workspace' && taskMessage ? (
          <div
            role="status"
            style={{
              padding: '1.25rem',
              borderRadius: '12px',
              background: '#F2F6ED',
              color: '#6B8E53',
              border: '1px solid #DEE8D5',
              fontSize: '0.95rem',
            }}
          >
            {taskMessage}
          </div>
        ) : null}

        {currentView === 'workspace' && cleanupBackup ? (
          <div
            role="status"
            style={{
              padding: '1.25rem',
              borderRadius: '12px',
              background: '#FFF8EC',
              color: '#8B5A2B',
              border: '1px solid #F3D8AC',
              fontSize: '0.95rem',
              display: 'flex',
              justifyContent: 'space-between',
              gap: '1rem',
              alignItems: 'center',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'grid', gap: '0.35rem' }}>
              <strong>{getUiText(locale, 'cleanupRollbackReady')}</strong>
              <span>{cleanupBackup.message}</span>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={handleRollbackCleanup}
              style={{
                borderRadius: '6px',
                border: '1px solid #D47A6A',
                padding: '0.5rem 1rem',
                background: busy ? '#F7F3EE' : '#FFF0EE',
                color: busy ? '#A49C95' : '#D47A6A',
                cursor: busy ? 'not-allowed' : 'pointer',
                fontSize: '0.875rem',
                fontWeight: 500,
              }}
            >
              {getUiText(locale, 'rollbackCleanup')}
            </button>
          </div>
        ) : null}

        {currentView === 'workspace' ? (
          <>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={handleImportPlugin}
                disabled={busy}
                style={{
                  borderRadius: '6px',
                  border: '1px solid #EFEAE4',
                  padding: '0.5rem 1.25rem',
                  background: busy ? '#F7F3EE' : '#FFFFFF',
                  color: busy ? '#A49C95' : '#4A403A',
                  cursor: busy ? 'not-allowed' : 'pointer',
                  fontSize: '0.875rem',
                  fontWeight: 500,
                  boxShadow: '0 2px 4px rgba(0,0,0,0.02)',
                }}
              >
                {getUiText(locale, 'importPlugin')}
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '2rem' }}>
              <TemplatePanel
                locale={locale}
                templates={templates}
                selectedTemplateId={selectedTemplateId}
                onSelect={handleSelectTemplate}
              />

              <OverrideForm
                locale={locale}
                template={selectedTemplate}
                values={values}
                errors={validationErrors}
                busy={busy}
                fieldOptions={buildFieldOptions(
                  values,
                  nodeLtsVersions,
                  javaLtsVersions,
                  pythonVersions,
                  gitVersions,
                  mysqlVersions,
                  redisVersions,
                  mavenVersions,
                )}
                onChange={handleChange}
                onPickDirectory={handlePickDirectory}
              />

              {(selectedTemplate?.id === 'mysql-template' ||
                selectedTemplate?.id === 'redis-template') && (
                <DatabasePanel
                  key={selectedTemplate.id}
                  tool={selectedTemplate.id === 'mysql-template' ? 'mysql' : 'redis'}
                  dataDir={String(
                    values[
                      selectedTemplate.id === 'mysql-template' ? 'mysql.dataDir' : 'redis.dataDir'
                    ] ?? '',
                  )}
                  locale={locale}
                  busy={busy || task?.status === 'running'}
                  refreshKey={task?.updatedAt}
                />
              )}

              <PrecheckPanel
                locale={locale}
                precheck={precheck}
                disabled={!selectedTemplate || busy || Object.keys(validationErrors).length > 0}
                busy={busy}
                onRun={handleRunPrecheck}
                onCleanup={handleCleanupDetections}
              />

              <TaskPanel
                locale={locale}
                task={task}
                progressEvents={taskProgressEvents}
                busy={busy}
                canCreate={canCreateTask}
                onCreateTask={handleCreateTask}
                onStartTask={handleStartTask}
                onCancelTask={handleCancelTask}
                onRetryPlugin={handleRetryPlugin}
                onApplyEnvChanges={handleApplyEnvChanges}
              />

              <SnapshotPanel
                locale={locale}
                snapshots={snapshots}
                busy={busy}
                onCreateSnapshot={handleCreateSnapshot}
                onDeleteSnapshot={handleDeleteSnapshot}
                onRollbackSnapshot={handleOpenSnapshotRollback}
              />
            </div>
          </>
        ) : (
          <BeginnerGuidePanel locale={locale} />
        )}
      </div>
      {currentView === 'workspace' && rollbackDialogOpen ? (
        <RollbackDialog
          locale={locale}
          suggestions={rollbackSuggestions}
          busy={busy}
          result={rollbackResult}
          onExecute={handleExecuteRollback}
          onClose={() => {
            setRollbackDialogOpen(false)
            setRollbackResult(undefined)
            setRollbackSuggestions([])
          }}
        />
      ) : null}
    </main>
  )
}
// 开始前清空上一轮进度；主进程会先创建自动快照再执行插件。
