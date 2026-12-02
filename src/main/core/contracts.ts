/**
 * EnvSetup 的共享领域模型与跨进程契约。
 *
 * 该文件只包含类型、常量和小型纯数据定义，是主进程、preload 桥接、渲染层、
 * 内置插件和外部插件共同依赖的“单一事实来源”。修改这里通常意味着同时影响：
 * - 任务持久化 JSON 的兼容性；
 * - IPC 调用的结构；
 * - 模板/插件 manifest 的校验规则；
 * - 快照、回滚和日志导出的数据格式。
 *
 * 因此新增字段优先保持可选，并避免在这里引入 Electron、Node 文件系统等
 * 运行时依赖，确保渲染层可以安全地做纯类型导入。
 */

import type { AppLocale, LocalizedTextInput } from '../../shared/locale'
export type { AppLocale } from '../../shared/locale'
export type { DownloadResolvedArtifact } from './download'

/** 当前构建明确支持的桌面平台；其他平台在预检阶段阻断真实安装。 */
export const SUPPORTED_PLATFORMS = ['darwin', 'win32', 'linux'] as const

/** 将宿主平台映射为应用平台；未知平台仍由预检阻断。 */
export function currentAppPlatform(): AppPlatform {
  return process.platform === 'linux' ? 'linux' : process.platform === 'win32' ? 'win32' : 'darwin'
}

/**
 * 任务级状态机。
 *
 * `partially_succeeded` 表示至少一个插件成功、至少一个失败；失败任务仍保留
 * 每个插件的独立结果，允许用户只重试失败插件。状态只能由主进程任务编排器推进，
 * 渲染层不应直接写任务文件。
 */
export const TASK_STATES = [
  'draft',
  'prechecking',
  'ready',
  'running',
  'failed',
  'partially_succeeded',
  'succeeded',
  'cancelled',
  'paused',
] as const

/**
 * 单个插件的执行状态。
 *
 * `installed_unverified` 是文件已落盘但尚未通过版本/功能验证的中间态，
 * 回滚与重试都必须把它当作“可能已修改系统”处理。
 */
export const PLUGIN_STATES = [
  'not_started',
  'running',
  'installed_unverified',
  'verified_success',
  'failed',
  'needs_rerun',
] as const

/** 稳定的机器可读错误码，用于本地化提示、失败分类和 UI 决策。 */
export const ERROR_CODES = [
  'PLATFORM_UNSUPPORTED',
  'PERMISSION_DENIED',
  'PARAM_INVALID',
  'PATH_NOT_WRITABLE',
  'NETWORK_UNAVAILABLE',
  'DOWNLOAD_HOST_UNTRUSTED',
  'DOWNLOAD_FAILED',
  'DOWNLOAD_RETRY_EXHAUSTED',
  'DOWNLOAD_CHECKSUM_FAILED',
  'ENV_PERSISTENCE_FAILED',
  'EXISTING_ENV_DETECTED',
  'PLUGIN_PACKAGE_INVALID',
  'PLUGIN_DEPENDENCY_MISSING',
  'PLUGIN_EXECUTION_FAILED',
  'VERIFY_FAILED',
  'USER_CANCELLED',
  'VERSION_INCOMPATIBLE',
  'ARCH_UNSUPPORTED',
  'ELEVATION_REQUIRED',
] as const

/** 平台标识的字面量联合。 */
export type AppPlatform = (typeof SUPPORTED_PLATFORMS)[number]
/** 可写入任务 JSON、模板 defaults 和插件上下文的基础值。 */
export type Primitive = string | number | boolean | null
/** 任务状态机的合法取值。 */
export type TaskStatus = (typeof TASK_STATES)[number]
/** 单个插件执行状态的合法取值。 */
export type PluginExecutionStatus = (typeof PLUGIN_STATES)[number]
/** IPC、预检和插件结果共用的稳定错误码。 */
export type ErrorCode = (typeof ERROR_CODES)[number]
/** 预检总体严重度。 */
export type PrecheckLevel = 'pass' | 'warn' | 'block'
/** 模板字段允许的控件类型。 */
export type ParameterType = 'string' | 'boolean' | 'enum' | 'path' | 'version' | 'number'
/** 环境变更的落盘方式。 */
export type EnvChangeKind = 'env' | 'path' | 'profile'
/** 任务完成后的粗粒度结果等级。 */
export type TaskResultLevel = 'success' | 'partial' | 'failure'
/** 下载计划中的工件用途。 */
export type DownloadArtifactKind = 'archive' | 'mirror' | 'installer'
/** 环境检测与内置模板支持的工具集合。 */
export type EnvironmentTool = 'node' | 'java' | 'python' | 'git' | 'mysql' | 'redis' | 'maven'
/**
 * 环境检测结果的生命周期类型：
 * `managed_root`/`manager_root` 是 EnvSetup 或管理器拥有的根目录，
 * `runtime_*` 是具体运行时，`global_prefix`/`virtual_env` 则是派生环境。
 */
export type DetectedEnvironmentKind =
  | 'managed_root'
  | 'manager_root'
  | 'runtime_executable'
  | 'runtime_home'
  | 'global_prefix'
  | 'virtual_env'

/** 模板与插件版本的绑定关系；插件版本仍需满足 manifest 的兼容声明。 */
export type TemplatePluginReference = {
  pluginId: string
  version: string
}

/** 字段依赖条件：按另一字段的值决定当前字段是否可选/可编辑。 */
export type TemplateDependsOn = {
  field: string
  in?: Primitive[]
  equals?: Primitive
}

/** 模板字段的覆盖约束；默认值与字段元数据最终由 resolveTemplate 合并。 */
export type TemplateOverrideConstraint = {
  type?: ParameterType
  editable: boolean
  required?: boolean
  enum?: string[]
  range?: {
    min?: number
    max?: number
  }
  pattern?: string
  affects?: string[]
  dependsOn?: TemplateDependsOn
}

/** fixtures/templates/*.json 的磁盘格式。 */
export type TemplateManifest = {
  id: string
  name: LocalizedTextInput
  version: string
  platforms: AppPlatform[]
  description: LocalizedTextInput
  plugins: TemplatePluginReference[]
  defaults: Record<string, Primitive>
  overrides: Record<string, TemplateOverrideConstraint>
  checks: string[]
  maintainer?: LocalizedTextInput
  recommended?: boolean
}

/** 解析后的字段，带实际默认值和稳定的 `plugin.param` 形式的 key。 */
export type ResolvedTemplateField = TemplateOverrideConstraint & {
  key: string
  value: Primitive
}

/** 已解析的模板：保留 manifest 元数据，并补充扁平字段和平台路径默认值。 */
export type ResolvedTemplate = TemplateManifest & {
  fields: Record<string, ResolvedTemplateField>
  // 主进程根据平台提供管理方式对应的路径默认值，切换时保留用户自定义路径。
  managerDefaults?: { field: string; values: Record<string, Record<string, Primitive>> }
}

/** 插件 manifest 中单个参数的类型与可选值声明。 */
export type PluginParameterDefinition = {
  type: ParameterType
  description?: LocalizedTextInput
  values?: string[]
  required?: boolean
}

/** 插件之间的依赖关系；版本范围采用简化的语义版本比较。 */
export type PluginDependency = {
  pluginId: string
  versionRange?: string
}

/** 插件包的清单文件，决定入口、平台、权限和参数。 */
export type PluginManifest = {
  id: string
  name: LocalizedTextInput
  version: string
  mainAppVersion: string
  platforms: AppPlatform[]
  permissions: string[]
  parameters: Record<string, PluginParameterDefinition>
  dependencies: PluginDependency[]
  entry: string
}

/** 已导入到应用数据目录的插件快照。 */
export type ImportedPlugin = {
  manifest: PluginManifest
  sourcePath: string
  entryPath: string
  importedAt: string
  storagePath?: string
}

/** 导入插件后生成的模板绑定，用于在模板列表中展示。 */
export type ImportedPluginRegistration = ImportedPlugin & {
  templateId: string
}

/** 构建预检输入的全部事实；预检本身只负责把这些事实映射为 pass/warn/block。 */
export type PrecheckInput = {
  platformSupported: boolean
  archSupported: boolean
  writable: boolean
  dependencySatisfied: boolean
  versionCompatible: boolean
  existingEnvConflict: boolean
  detections?: DetectedEnvironment[]
  networkAvailable?: boolean
  networkChecks?: NetworkCheckResult[]
  elevationRequired?: boolean
  dependencyErrors?: string[]
  versionErrors?: string[]
  /** 模板声明的检查项中，当前判定为失败的条目。 */
  failedTemplateChecks?: string[]
  /** Windows + SDKMAN 场景下，PATH 中缺少 Git Bash（bash.exe）。 */
  gitBashMissing?: boolean
}

/** 单条预检结论；`code` 用于本地化，`message` 是已经解析好的可展示文本。 */
export type PrecheckItem = {
  code: ErrorCode
  level: PrecheckLevel
  message: string
}

/** 环境检测结果；清理时必须基于 `cleanupPath`/`cleanupEnvKey`，而不是重复推断。 */
export type DetectedEnvironment = {
  id: string
  tool: EnvironmentTool
  kind: DetectedEnvironmentKind
  path: string
  source: string
  cleanupSupported: boolean
  cleanupPath?: string
  cleanupEnvKey?: string
  serviceDataDir?: string
}

/** 预检聚合结果；`level` 取所有 item 中最严重的级别。 */
export type PrecheckResult = {
  level: PrecheckLevel
  items: PrecheckItem[]
  detections: DetectedEnvironment[]
  networkChecks?: NetworkCheckResult[]
  createdAt: string
  enhanced?: EnhancedPrecheckResult
}

/** 单个检测环境的清理结果；dry-run 使用 planned* 字段返回计划。 */
export type CleanupEnvironmentResult = {
  detectionId?: string
  executionMode?: 'dry_run' | 'real_run'
  message: string
  removedPath?: string
  clearedEnvKey?: string
  executedCommands?: string[]
  plannedRemovePaths?: string[]
  plannedEnvKeys?: string[]
  plannedCommands?: string[]
}

/** 批量清理事务结果。真跑清理前会创建快照，dry-run 不创建。 */
export type CleanupTransactionResult = {
  // dry-run 不创建快照，此时没有 snapshotId。
  snapshotId?: string
  executionMode?: 'dry_run' | 'real_run'
  results: CleanupEnvironmentResult[]
  errors: Array<{ path: string; error: string }>
  message: string
}

/**
 * 安装插件希望持久化的环境变更。
 *
 * `kind` 决定写入方式：普通变量、PATH 条目或 shell profile 片段；
 * `scope` 区分当前会话与用户级持久化。真正落盘前会再次做 key 和平台校验。
 */
export type EnvChange = {
  kind: EnvChangeKind
  key: string
  value: string
  scope: 'user' | 'session'
  target?: string
  description: string
}

/**
 * 一个可下载工件的声明。
 *
 * `official` 表示来源属于规划器白名单；checksum 信息用于下载后完整性校验。
 * `mirror` 类型通常指包管理器脚本或辅助资源，`installer` 是需要执行的安装器。
 */
export type DownloadArtifact = {
  kind: DownloadArtifactKind
  tool:
    | 'node'
    | 'nvm'
    | 'nvm-windows'
    | 'temurin'
    | 'sdkman'
    | 'sdkman-cli'
    | 'sdkman-native'
    | 'python'
    | 'miniconda'
    | 'git'
    | 'git-for-windows'
    | 'mysql'
    | 'redis'
    | 'maven'
    | 'homebrew'
    | 'scoop'
  url: string
  official: boolean
  checksumUrl?: string
  checksumAlgorithm?: 'sha256'
  note?: string
  fileName?: string
}

/** 网络预检的抽象目标，通常由 DownloadArtifact 去重派生。 */
export type NetworkCheckTarget = {
  id: string
  tool: DownloadArtifact['tool']
  kind: DownloadArtifactKind
  url: string
  host: string
  note?: string
}

/** 单个目标的探测结果；失败时 `error` 是面向诊断的文本。 */
export type NetworkCheckResult = NetworkCheckTarget & {
  reachable: boolean
  durationMs: number
  statusCode?: number
  error?: string
}

/**
 * 安装阶段的插件返回值。
 *
 * 即使 `status` 为 failed，也可能已经产生部分路径、环境变量和回滚命令；
 * 任务编排和快照层必须保留这些信息，不能因为失败就丢弃清理依据。
 */
export type PluginInstallResult = {
  status: Extract<PluginExecutionStatus, 'installed_unverified' | 'failed'>
  executionMode: 'dry_run' | 'real_run'
  version: string
  paths: Record<string, string>
  envChanges: EnvChange[]
  downloads: DownloadArtifact[]
  commands: string[]
  rollbackCommands?: string[]
  logs: string[]
  summary: string
  context?: Record<string, Primitive>
  error?: string
  errorCode?: ErrorCode
}

/** 验证阶段的插件返回值；成功必须给出可对照的版本或检查列表。 */
export type PluginVerifyResult = {
  status: Extract<PluginExecutionStatus, 'verified_success' | 'failed'>
  checks: string[]
  version?: string
  error?: string
}

/**
 * 通过 preload 推送到渲染层的任务进度事件。
 *
 * 小事件携带行号与命令输出，`taskSnapshot` 只在状态发生实质变化时附带，
 * 让 UI 可以在不重复轮询任务文件的情况下刷新整体状态。
 */
export type TaskProgressEvent = {
  taskId: string
  pluginId: string
  type:
    | 'plugin_start'
    | 'command_start'
    | 'command_done'
    | 'command_error'
    | 'plugin_done'
    | 'task_done'
    | 'phase_start'
    | 'download_progress'
  phase?: 'snapshot' | 'check' | 'prepare' | 'download' | 'install' | 'verify' | 'environment'
  download?: {
    fileName: string
    receivedBytes: number
    totalBytes?: number
    bytesPerSecond: number
    cacheHit?: boolean
    complete?: boolean
  }
  message: string
  commandIndex?: number
  commandTotal?: number
  output?: string
  timestamp: string
  taskSnapshot?: InstallTask
}

/** 插件生命周期函数的公共输入；额外参数由各工具的 PluginParams 扩展。 */
export type PluginExecutionInput = {
  platform: AppPlatform
  dryRun?: boolean
  locale?: AppLocale
  onProgress?: (event: TaskProgressEvent) => void
  onInstallCheckpoint?: (result: PluginInstallResult) => Promise<void>
  previousInstallResult?: PluginInstallResult
  signal?: AbortSignal
  [key: string]:
    | Primitive
    | undefined
    | AbortSignal
    | PluginInstallResult
    | ((event: TaskProgressEvent) => void)
    | ((result: PluginInstallResult) => Promise<void>)
}

/** Node 插件参数；安装方式决定根目录与命令分支。 */
export type NodePluginParams = PluginExecutionInput & {
  nodeManager: 'node' | 'nvm'
  nodeVersion: string
  installRootDir: string
  npmCacheDir: string
  npmGlobalPrefix: string
  downloadCacheDir?: string
  extractedCacheDir?: string
}

/** Java 插件参数；SDKMAN 流把管理器目录作为安装根。 */
export type JavaPluginParams = PluginExecutionInput & {
  javaManager: 'jdk' | 'sdkman'
  javaVersion: string
  installRootDir: string
  downloadCacheDir?: string
  extractedCacheDir?: string
}

/** Python 插件参数；macOS 直装使用固定系统框架目录。 */
export type PythonPluginParams = PluginExecutionInput & {
  pythonManager: 'python' | 'conda' | 'pkg'
  pythonVersion: string
  installRootDir: string
  condaEnvName?: string
  downloadCacheDir?: string
  extractedCacheDir?: string
}

/** Git 插件参数；Windows 直装使用 Git for Windows 便携归档。 */
export type GitPluginParams = PluginExecutionInput & {
  gitManager: 'git' | 'homebrew' | 'scoop' | 'package'
  gitVersion?: string
  installRootDir: string
  downloadCacheDir?: string
  extractedCacheDir?: string
}

/** MySQL 插件参数；数据库服务层会另外接收数据目录和端口。 */
export type MysqlPluginParams = PluginExecutionInput & {
  mysqlManager: 'mysql' | 'package'
  mysqlVersion?: string
  installRootDir: string
  downloadCacheDir?: string
}

/** Redis 插件参数；Windows 直装实际安装 Memurai Developer。 */
export type RedisPluginParams = PluginExecutionInput & {
  redisManager: 'redis' | 'package'
  redisVersion?: string
  installRootDir: string
  downloadCacheDir?: string
}

/** Maven 插件参数；包管理器流忽略自定义安装根目录。 */
export type MavenPluginParams = PluginExecutionInput & {
  mavenManager: 'maven' | 'package'
  mavenVersion?: string
  installRootDir: string
  downloadCacheDir?: string
}

/** 插件可选的前置检查结果，用于快速判断环境是否已满足。 */
export type PluginCheckResult = {
  pass: boolean
  message?: string
}

/**
 * 插件生命周期：
 * `check` 只读探测 -> `prepare` 可复用缓存/解析已有安装 -> `install` 产生变更
 * -> `verify` 在实际系统中验证。任务编排确保失败后不会把未验证状态当成功。
 */
export type PluginLifecycle = {
  check?: (input: PluginExecutionInput) => Promise<PluginCheckResult>
  prepare?: (input: PluginExecutionInput) => Promise<void>
  install: (input: PluginExecutionInput) => Promise<PluginInstallResult>
  verify: (
    input: PluginExecutionInput & { installResult: PluginInstallResult },
  ) => Promise<PluginVerifyResult>
}

/** 任务文件中每个插件的持久化快照。 */
export type TaskPluginSnapshot = {
  pluginId: string
  version: string
  status: PluginExecutionStatus
  params: Record<string, Primitive>
  logs: string[]
  lastResult?: PluginInstallResult
  verifyResult?: PluginVerifyResult
  context: Record<string, Primitive>
  errorCode?: ErrorCode
  error?: string
  startedAt?: string
  finishedAt?: string
  health?: EnvironmentHealth
  failureAnalysis?: FailureAnalysis
}

/**
 * 可持久化的安装任务。
 *
 * `params` 是已解析的扁平字段（key 形如 `node.nodeVersion`），插件执行前再
 * 映射为工具专属参数。快照 ID 记录任务开始前的基线，供失败回滚使用。
 */
export type InstallTask = {
  id: string
  templateId: string
  templateVersion: string
  templateIds?: string[]
  name?: string
  locale: AppLocale
  status: TaskStatus
  params: Record<string, Primitive>
  precheck?: PrecheckResult
  plugins: TaskPluginSnapshot[]
  resultLevel?: TaskResultLevel
  createdAt: string
  updatedAt: string
  startedAt?: string
  finishedAt?: string
  // 快照回滚集成
  snapshotId?: string
  rollbackBaseSnapshotId?: string
  enhancedPrecheck?: EnhancedPrecheckResult
  rollbackSuggestions?: RollbackSuggestion[]
}

// ============================================================
// 快照回滚系统类型定义
// ============================================================

/** 一份完整快照；文件内容按 hash 存入对象存储，这里只保存清单和元数据。 */
export type Snapshot = {
  id: string
  taskId: string
  createdAt: string
  type: 'auto' | 'manual'
  label?: string
  trackedPaths: string[]
  // 文件系统快照
  files: {
    [filePath: string]: {
      hash: string // SHA-256 哈希，对应对象存储中的内容
      mode: number // 文件权限（如 0o755）
      size: number // 文件大小（字节）
    }
  }
  directories?: {
    [dirPath: string]: {
      mode: number
    }
  }
  symlinks?: {
    [symlinkPath: string]: {
      target: string
      type: 'file' | 'dir' | 'junction'
    }
  }
  // 环境变量快照；名称像凭据的变量不记录
  environment: {
    variables: Record<string, string>
    path: string[]
    // Windows 用户环境变量。记录了 userVariableKinds 时保存的是注册表原始值，%VAR% 未展开
    userVariables?: Record<string, string>
    userVariableKinds?: Record<string, 'String' | 'ExpandString'>
  }
  // Shell 配置文件快照
  shellConfigs: {
    [configPath: string]: {
      hash: string
      lines: number
      mode?: number
    }
  }
  // 快照时还不存在的 shell 配置文件，回滚时清理之后新建的 EnvSetup 内容
  missingShellConfigs?: string[]
  // 元数据
  metadata: {
    platform: AppPlatform
    diskUsage: number // 快照占用磁盘空间（字节）
    fileCount: number // 快照包含的文件数量
    directoryCount?: number
  }
}

/** 快照列表的轻量元数据；删除权限由任务状态决定，未完成任务不能删除基线。 */
export type SnapshotMeta = {
  snapshots: Array<{
    id: string
    taskId: string
    createdAt: string
    type: 'auto' | 'manual'
    label?: string
    canDelete: boolean // 成功任务的快照可删除
  }>
  maxSnapshots: number // 最大保留数量（默认 5）
}

/** 内容寻址对象存储的引用计数：hash -> 被多少快照引用。 */
export type ObjectRefs = {
  [hash: string]: number // hash -> 引用计数
}

// ============================================================
// 增强预检类型
// ============================================================

/** 增强预检推导出的单条文件变更。 */
export type FileOperation = {
  type: 'create' | 'modify' | 'delete' | 'symlink'
  path: string
  size?: number // 字节
}

/** 增强预检根据插件安装结果/命令计划推导出的预期变更。 */
export type InstallPlan = {
  fileOperations: FileOperation[]
  envChanges: Array<{ key: string; value: string; action: 'set' | 'append' | 'remove' }>
  estimatedDiskUsage: number // 字节
  estimatedDownloadSize: number // 字节
  estimatedDurationMs: number
  pluginCount: number
}

/** 执行前发现的冲突；存在冲突项时 `canProceed` 由上层按严重度决定。 */
export type ConflictItem = {
  type: 'file_exists' | 'env_conflict' | 'version_mismatch'
  path?: string
  key?: string
  detail: string
  severity?: 'warn' | 'block'
}

/** 用户可读的影响摘要，数值用于 UI 卡片和确认提示。 */
export type ImpactSummary = {
  filesCreated: number
  filesModified: number
  filesDeleted: number
  envVarsChanged: number
  totalDiskUsage: number
  estimatedDurationMs: number
}

/** 安装前增强预检的聚合结果。 */
export type EnhancedPrecheckResult = {
  plan: InstallPlan
  conflicts: ConflictItem[]
  impact: ImpactSummary
  canProceed: boolean // false 表示有阻断性冲突
}

// ============================================================
// 失败分析类型
// ============================================================

/** 故障分析的稳定分类，用于选择重试或回滚建议。 */
export type FailureCategory =
  | 'network' // 网络下载失败
  | 'permission' // 权限不足
  | 'conflict' // 文件/环境冲突
  | 'dependency' // 依赖缺失
  | 'unknown' // 未知原因

/** 故障分析的稳定输出；分类决定重试策略，suggestedAction 直接展示给用户。 */
export type FailureAnalysis = {
  category: FailureCategory
  message: string
  detail?: string
  retryable: boolean
  suggestedAction?: string
}

/** 对某个历史快照的回滚建议；confidence 不是自动执行授权，仅用于排序。 */
export type RollbackSuggestion = {
  snapshotId: string
  snapshotLabel?: string
  createdAt: string
  reason: string // 为什么建议这个快照
  confidence: 'high' | 'medium' | 'low'
}

/** 回滚执行结果；errors 不应被 success=false 之外的字段掩盖。 */
export type RollbackResult = {
  success: boolean
  executionMode: 'dry_run' | 'real_run'
  snapshotId: string
  filesRestored: number
  envVariablesRestored: number
  shellConfigsRestored: number
  directoriesRemoved: number
  errors: Array<{ path: string; error: string }>
  message: string
}

/** 环境变量应用结果；dry-run 通过 planned* 字段返回将写入的内容。 */
export type ApplyEnvChangesResult = {
  executionMode?: 'dry_run' | 'real_run'
  applied: EnvChange[]
  skipped: EnvChange[]
  // dry-run 时返回计划写入的变更和配置文件，实际不做任何修改。
  planned?: EnvChange[]
  plannedTargets?: string[]
}

/** 首次启动一次性加载的数据，减少渲染层并发 IPC 数量。 */
export type BootstrapData = {
  templates: ResolvedTemplate[]
  nodeLtsVersions: string[]
  javaLtsVersions: string[]
  pythonVersions: string[]
  gitVersions: string[]
  mysqlVersions: string[]
  redisVersions: string[]
  mavenVersions: string[]
  loadedAt: string
  platform?: string
  arch?: string
  executionMode?: 'dry_run' | 'real_run'
}

/** 环境变量变更的预览统计，不包含实际值。 */
export type EnvChangesPreview = {
  envCount: number
  pathCount: number
  profileCount: number
  targets: string[]
}

// ============================================================
// 日志系统类型定义
// ============================================================

/** 应用日志级别。 */
export type LogLevel = 'info' | 'warn' | 'error'

/** 日志导出格式；文本适合人工阅读，JSON 保留结构化上下文。 */
export type LogExportFormat = 'text' | 'json'

/** 应用日志条目；context/error 会在落盘时序列化并脱敏。 */
export type LogEntry = {
  timestamp: string
  level: LogLevel
  source: string
  message: string
  context?: Record<string, unknown>
  error?: {
    name: string
    message: string
    stack?: string
    code?: string
  }
}

/** 诊断日志导出的系统快照。 */
export type SystemInfo = {
  platform: string
  arch: string
  osVersion: string
  osRelease: string
  cpuModel: string
  cpuCores: number
  totalMemory: number
  freeMemory: number
  electronVersion: string
  nodeVersion: string
  chromeVersion: string
  appVersion: string
  locale: string
  userData: string
}

/** 日志导出完成后的统计信息。 */
export type LogExportResult = {
  filePath: string
  totalEntries: number
  infoCount: number
  errorCount: number
}

/**
 * preload 暴露给渲染层的完整 API。
 *
 * 渲染层只能通过这里的有限方法访问主进程能力；新增 IPC 时应同时更新
 * preload 实现、主进程 handler 和调用方，避免出现“类型存在但通道未注册”。
 */
export type EnvSetupApi = {
  pauseTask: (taskId: string) => Promise<InstallTask>
  refreshTaskEnvironment: (taskId: string) => Promise<InstallTask>
  listBundles: () => Promise<SavedBundle[]>
  saveBundle: (bundle: BundleDraft) => Promise<SavedBundle>
  deleteBundle: (id: string) => Promise<void>
  exportBundle: (id: string) => Promise<boolean>
  importBundle: () => Promise<SavedBundle | undefined>
  listInstallations: () => Promise<ManagedInstallation[]>
  activateInstallation: (target: InstallationTarget) => Promise<InstallationActionResult>
  upgradeInstallation: (target: InstallationTarget) => Promise<InstallationActionResult>
  uninstallInstallation: (
    target: InstallationTarget & { removeData?: boolean },
  ) => Promise<InstallationActionResult>
  listTasks: () => Promise<InstallTask[]>
  openInstalledPath: (payload: { taskId: string; pluginId: string }) => Promise<void>
  openTerminal: (taskId: string) => Promise<void>
  copyText: (text: string) => Promise<void>
  verifyInstalledTool: (payload: { taskId: string; pluginId: string }) => Promise<{
    command: string
    output: string
    success: boolean
    task?: InstallTask
  }>
  getDatabaseStatus: (payload: {
    tool: 'mysql' | 'redis'
    dataDir: string
  }) => Promise<import('./databaseService').DatabaseStatus>
  controlDatabase: (payload: {
    tool: 'mysql' | 'redis'
    dataDir: string
    action: 'start' | 'stop' | 'restart' | 'enable_autostart' | 'disable_autostart'
  }) => Promise<import('./databaseService').DatabaseStatus>
  loadBootstrap: () => Promise<BootstrapData>
  listTemplates: () => Promise<ResolvedTemplate[]>
  listNodeLtsVersions: () => Promise<string[]>
  listJavaLtsVersions: () => Promise<string[]>
  listPythonVersions: () => Promise<string[]>
  listGitVersions: () => Promise<string[]>
  listMysqlVersions: () => Promise<string[]>
  listRedisVersions: () => Promise<string[]>
  listMavenVersions: () => Promise<string[]>
  runPrecheck: (payload: {
    templateId: string
    templateIds?: string[]
    values: Record<string, Primitive>
    locale: AppLocale
  }) => Promise<PrecheckResult>
  createTask: (payload: {
    templateId: string
    templateIds?: string[]
    name?: string
    values: Record<string, Primitive>
    precheck?: PrecheckResult
    locale: AppLocale
    rollbackBaseSnapshotId?: string
  }) => Promise<InstallTask>
  startTask: (taskId: string) => Promise<InstallTask>
  cancelTask: (taskId: string) => Promise<InstallTask>
  retryPlugin: (taskId: string, pluginId: string) => Promise<InstallTask>
  cleanupEnvironment: (detection: DetectedEnvironment) => Promise<CleanupEnvironmentResult>
  cleanupEnvironments: (detections: DetectedEnvironment[]) => Promise<CleanupTransactionResult>
  planCleanupEnvironments: (detections: DetectedEnvironment[]) => Promise<CleanupTransactionResult>
  pickDirectory: (defaultPath?: string) => Promise<string | undefined>
  pickPluginImportPath: () => Promise<string | undefined>
  importPluginFromPath: (pluginPath: string) => Promise<ImportedPluginRegistration>
  previewEnvChanges: (changes: EnvChange[]) => Promise<EnvChangesPreview>
  applyEnvChanges: (payload: {
    changes: EnvChange[]
    blockId?: string
  }) => Promise<ApplyEnvChangesResult>
  // 快照管理
  listSnapshots: () => Promise<SnapshotMeta>
  createSnapshot: (payload: { taskId: string; label?: string }) => Promise<Snapshot>
  deleteSnapshot: (snapshotId: string) => Promise<void>
  // 回滚
  suggestRollback: (payload: {
    taskId: string
    failureAnalysis?: FailureAnalysis
  }) => Promise<RollbackSuggestion[]>
  executeRollback: (payload: {
    snapshotId: string
    trackedPaths?: string[]
    installPaths?: string[]
  }) => Promise<RollbackResult>
  // 增强预检
  runEnhancedPrecheck: (pluginResults: PluginInstallResult[]) => Promise<EnhancedPrecheckResult>
  // 进度事件
  onTaskProgress: (callback: (event: TaskProgressEvent) => void) => void
  removeTaskProgressListener: () => void
  // 日志
  writeLog: (entry: {
    level: LogLevel
    source: string
    message: string
    context?: Record<string, unknown>
  }) => Promise<void>
  exportLogs: (format: LogExportFormat) => Promise<LogExportResult | undefined>
}

export type EnvironmentHealth = {
  status: 'healthy' | 'unhealthy' | 'unknown' | 'removed'
  checkedAt: string
  checks: string[]
  version?: string
}

export type BundleDraft = {
  id?: string
  name: string
  templateIds: string[]
  values: Record<string, Primitive>
}
export type SavedBundle = BundleDraft & {
  id: string
  schemaVersion: 1
  platform: string
  updatedAt: string
}
export type InstallationTarget = { taskId: string; pluginId: string }
export type ManagedInstallation = InstallationTarget & {
  name: string
  version: string
  manager: string
  paths: string[]
  health?: EnvironmentHealth
  params: Record<string, Primitive>
  canActivate: boolean
  active: boolean
}
export type InstallationActionResult = {
  executionMode: 'dry_run' | 'real_run'
  message: string
  snapshotId?: string
  commands?: string[]
}
