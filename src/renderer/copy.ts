/**
 * 渲染层本地化文案表与查询函数。
 *
 * 本文件把界面文案、状态标签、模板字段/选项名、插件摘要、环境检测标签和网络
 * 检测目标名集中在一处，组件只通过 `get*Label` 读取。这样可以：
 * - 保证中英文成对维护，新增键时由 TypeScript 检查完整性；
 * - 对主进程返回的稳定枚举做展示层翻译，不修改状态值本身；
 * - 在未知键或旧版本数据出现时统一回退到传入的原始值/键名，避免界面空白。
 *
 * 文案表按界面区域分组；查询函数只做查表和本地化解析，不包含业务分支。
 * 修改键名会同时影响类型检查和使用方，因此应把键名视为界面层契约。
 */

import type {
  DetectedEnvironment,
  ErrorCode,
  NetworkCheckTarget,
  PluginExecutionStatus,
  PrecheckLevel,
  TaskStatus,
} from '../main/core/contracts'
import type { AppLocale, LocalizedTextInput } from '../shared/locale'
import { resolveLocalizedText } from '../shared/locale'

/**
 * 通用界面文案。
 *
 * 分组顺序与页面阅读顺序基本一致：应用外壳 → 新手知识页 → 模板/参数 →
 * 预检 → 任务 → 快照/回滚/日志。`as const satisfies` 既保留键的字面量类型，
 * 又确保每个值都符合双语文本结构。
 */
const uiText = {
  // 应用外壳、语言切换和顶部视图入口。
  documentTitle: {
    'zh-CN': '开工吧',
    en: 'EnvSetup',
  },
  appBadge: {
    'zh-CN': '环境配置平台',
    en: 'Environment Platform',
  },
  appTitle: {
    'zh-CN': '开工吧',
    en: 'EnvSetup',
  },
  appDescription: {
    'zh-CN': '用模板驱动的方式交付团队开发环境，先跑预检，再冻结参数，最后按插件顺序执行。',
    en: 'Deliver team development environments through templates: precheck first, freeze inputs second, then execute plugins in order.',
  },
  languageLabel: {
    'zh-CN': '语言',
    en: 'Language',
  },
  workspaceView: {
    'zh-CN': '环境配置',
    en: 'Workspace',
  },
  guideView: {
    'zh-CN': '新手知识',
    en: 'Beginner Guide',
  },
  // 新手知识页的标题、导航、复制反馈和内容标签。
  guideBadge: {
    'zh-CN': '基础知识页',
    en: 'Beginner Guide',
  },
  guideTitle: {
    'zh-CN': '给小白用户的常用命令与基础概念',
    en: 'Common Commands and Concepts for Beginners',
  },
  guideDescription: {
    'zh-CN':
      '这里按工具整理了 Node、Java、Python、Git、MySQL、Redis、Maven 的基础知识、常见命令、环境变量和路径概念，适合第一次接触开发环境的用户按章节慢慢看。',
    en: 'This page organizes beginner-friendly notes for Node, Java, Python, Git, MySQL, Redis, and Maven, including common commands, environment variables, and path concepts.',
  },
  guideQuickNavLabel: {
    'zh-CN': '知识页快速跳转',
    en: 'Guide quick navigation',
  },
  guideToolsNavLabel: {
    'zh-CN': '工具切换',
    en: 'Tool navigation',
  },
  guideSectionsNavLabel: {
    'zh-CN': '当前工具目录',
    en: 'Current tool sections',
  },
  guideCurrentPlatformLabel: {
    'zh-CN': '当前优先平台',
    en: 'Primary platform',
  },
  guidePlatformHint: {
    'zh-CN': '另一平台内容会收在折叠块里，需要时再展开。',
    en: 'Content for the other platform is placed inside collapsible blocks.',
  },
  guideCodeSamplesLabel: {
    'zh-CN': '命令与路径示例',
    en: 'Command and Path Examples',
  },
  guideEnvVarsLabel: {
    'zh-CN': '环境变量',
    en: 'Environment Variables',
  },
  guideFaqLabel: {
    'zh-CN': '常见问题',
    en: 'Common Questions',
  },
  guideOtherPlatformLabel: {
    'zh-CN': '查看另一平台内容',
    en: 'View Other Platform Content',
  },
  guideCopyCommand: {
    'zh-CN': '复制命令',
    en: 'Copy Command',
  },
  guideCopyDone: {
    'zh-CN': '已复制',
    en: 'Copied',
  },
  guideCopyFailed: {
    'zh-CN': '复制失败',
    en: 'Copy Failed',
  },
  guideCopyUnavailable: {
    'zh-CN': '当前环境不支持复制',
    en: 'Copy Unavailable',
  },
  guideExampleLabel: {
    'zh-CN': '示例',
    en: 'Example',
  },
  guideTipLabel: {
    'zh-CN': '提醒',
    en: 'Tip',
  },
  guidePitfallLabel: {
    'zh-CN': '常见误区',
    en: 'Pitfall',
  },
  // 模板选择与参数覆盖表单。
  templatesEyebrow: {
    'zh-CN': '模板',
    en: 'Templates',
  },
  templatesTitle: {
    'zh-CN': '团队标准模板',
    en: 'Team Standard Templates',
  },
  templatesDescription: {
    'zh-CN': '先选团队模板，再做受控范围内的本地调整。',
    en: 'Start from the team template, then apply only controlled local overrides.',
  },
  overridesTitle: {
    'zh-CN': '参数覆盖',
    en: 'Overrides',
  },
  overridesDescription: {
    'zh-CN': '仅展示模板允许修改的字段，其他内容保持团队标准。',
    en: 'Only editable fields from the template are shown here. Everything else stays aligned with the team standard.',
  },
  overridesNoEditableFields: {
    'zh-CN': '当前模板没有需要调整的参数，可以直接运行预检查看现有环境。',
    en: 'This template has no editable parameters. Run precheck directly to inspect the current environment.',
  },
  overridesEmpty: {
    'zh-CN': '请选择一个模板以查看可编辑参数。',
    en: 'Select a template to review editable fields.',
  },
  requiredField: {
    'zh-CN': '必填字段',
    en: 'Required field',
  },
  optionalField: {
    'zh-CN': '可选字段',
    en: 'Optional field',
  },
  browseFolder: {
    'zh-CN': '选择文件夹',
    en: 'Choose Folder',
  },
  // 预检、网络检查和环境发现。
  precheckTitle: {
    'zh-CN': '预检',
    en: 'Precheck',
  },
  precheckDescription: {
    'zh-CN': '在执行任务前确认平台、目录、已有环境冲突和权限风险。',
    en: 'Validate platform, directories, existing environment conflicts, and permission risks before execution.',
  },
  runPrecheck: {
    'zh-CN': '运行预检',
    en: 'Run Precheck',
  },
  precheckEmpty: {
    'zh-CN': '尚未执行预检。',
    en: 'Precheck has not been run yet.',
  },
  precheckAllPassed: {
    'zh-CN': '当前预检项均已通过。',
    en: 'All current precheck items passed.',
  },
  detectedEnvironmentTitle: {
    'zh-CN': '已发现环境',
    en: 'Detected Environments',
  },
  networkCheckTitle: {
    'zh-CN': '网络检测',
    en: 'Network Check',
  },
  networkCheckDescription: {
    'zh-CN': '检查当前模板依赖的官方下载站点是否可访问。',
    en: 'Check whether the official download sites required by the current template are reachable.',
  },
  networkCheckReachable: {
    'zh-CN': '可访问',
    en: 'Reachable',
  },
  networkCheckUnreachable: {
    'zh-CN': '不可访问',
    en: 'Unreachable',
  },
  networkCheckLatency: {
    'zh-CN': '响应耗时',
    en: 'Response Time',
  },
  networkCheckStatus: {
    'zh-CN': 'HTTP 状态',
    en: 'HTTP Status',
  },
  networkCheckError: {
    'zh-CN': '错误信息',
    en: 'Error',
  },
  cleanupEnvironment: {
    'zh-CN': '一键清理',
    en: 'Clean Up',
  },
  rollbackCleanup: {
    'zh-CN': '一键回滚清理',
    en: 'Rollback Cleanup',
  },
  cleanupRollbackReady: {
    'zh-CN': '已创建清理备份，可随时一键回滚到清理前状态。',
    en: 'A cleanup backup is ready. You can roll back to the pre-cleanup state at any time.',
  },
  cleanupDryRun: {
    'zh-CN': '当前为演练模式，未删除任何内容；设置 ENVSETUP_REAL_RUN=1 后才会真正清理。',
    en: 'Dry run: nothing was removed. Set ENVSETUP_REAL_RUN=1 to run the cleanup.',
  },
  cleanupPlannedPaths: {
    'zh-CN': '计划删除',
    en: 'Planned removals',
  },
  cleanupUnavailable: {
    'zh-CN': '仅展示路径',
    en: 'Display Only',
  },
  // 任务生命周期、插件执行、日志与环境变更。
  taskTitle: {
    'zh-CN': '任务',
    en: 'Task',
  },
  taskDescription: {
    'zh-CN': '任务创建后会冻结模板参数快照，启动时按插件顺序执行。',
    en: 'Task creation freezes the template parameter snapshot and executes plugins in order when started.',
  },
  createTask: {
    'zh-CN': '创建任务',
    en: 'Create Task',
  },
  startTask: {
    'zh-CN': '开始执行',
    en: 'Start Task',
  },
  taskStatus: {
    'zh-CN': '任务状态',
    en: 'Task Status',
  },
  retryPlugin: {
    'zh-CN': '重试插件',
    en: 'Retry Plugin',
  },
  cancelTask: {
    'zh-CN': '取消任务',
    en: 'Cancel Task',
  },
  importPlugin: {
    'zh-CN': '导入插件',
    en: 'Import Plugin',
  },
  importPluginSuccess: {
    'zh-CN': '插件导入成功',
    en: 'Plugin imported successfully',
  },
  noTask: {
    'zh-CN': '还没有任务。先运行预检，再创建任务。',
    en: 'No task yet. Run precheck first, then create a task.',
  },
  cacheLabel: {
    'zh-CN': '缓存目录',
    en: 'Cache Directory',
  },
  logTerminalTitle: {
    'zh-CN': '安装日志',
    en: 'Install Log',
  },
  logTerminalExpand: {
    'zh-CN': '展开日志',
    en: 'Show Log',
  },
  logTerminalCollapse: {
    'zh-CN': '收起日志',
    en: 'Hide Log',
  },
  pluginRunningProgress: {
    'zh-CN': '正在执行命令',
    en: 'Running command',
  },
  downloadItems: {
    'zh-CN': '下载项',
    en: 'Downloads',
  },
  commandPlan: {
    'zh-CN': '命令计划',
    en: 'Command Plan',
  },
  envChangesLabel: {
    'zh-CN': '环境变更',
    en: 'Environment Changes',
  },
  applyEnvChanges: {
    'zh-CN': '应用环境变更',
    en: 'Apply Environment Changes',
  },
  applyEnvChangesSuccess: {
    'zh-CN': '环境变更已应用。',
    en: 'Environment changes applied.',
  },
  applyEnvChangesDryRun: {
    'zh-CN': '当前为演练模式，未修改任何配置；设置 ENVSETUP_REAL_RUN=1 后才会真正写入。',
    en: 'Dry run: no configuration was changed. Set ENVSETUP_REAL_RUN=1 to write the changes.',
  },
  plannedTargetsLabel: {
    'zh-CN': '计划写入',
    en: 'Planned targets',
  },
  // 快照、回滚与日志导出。
  snapshotTitle: {
    'zh-CN': '快照',
    en: 'Snapshots',
  },
  snapshotDescription: {
    'zh-CN': '为当前环境状态创建快照，并在需要时从界面直接回滚。',
    en: 'Create snapshots for the current environment state and roll back from the UI when needed.',
  },
  createSnapshot: {
    'zh-CN': '创建快照',
    en: 'Create Snapshot',
  },
  snapshotEmpty: {
    'zh-CN': '还没有快照。',
    en: 'No snapshots yet.',
  },
  snapshotTypeAuto: {
    'zh-CN': '自动',
    en: 'Auto',
  },
  snapshotTypeManual: {
    'zh-CN': '手动',
    en: 'Manual',
  },
  snapshotTaskLabel: {
    'zh-CN': '任务',
    en: 'Task',
  },
  snapshotDetails: {
    'zh-CN': '详情',
    en: 'Details',
  },
  snapshotHideDetails: {
    'zh-CN': '收起',
    en: 'Hide',
  },
  snapshotDelete: {
    'zh-CN': '删除',
    en: 'Delete',
  },
  snapshotRollback: {
    'zh-CN': '回滚到此快照',
    en: 'Rollback to Snapshot',
  },
  rollbackDialogTitle: {
    'zh-CN': '执行回滚',
    en: 'Rollback',
  },
  rollbackDialogClose: {
    'zh-CN': '关闭',
    en: 'Close',
  },
  rollbackFailureLabel: {
    'zh-CN': '失败原因',
    en: 'Failure',
  },
  rollbackSuggestedAction: {
    'zh-CN': '建议动作',
    en: 'Suggestion',
  },
  rollbackNoSnapshots: {
    'zh-CN': '当前没有可用的回滚快照。',
    en: 'No rollback snapshots available.',
  },
  rollbackSelectSnapshot: {
    'zh-CN': '选择要恢复的快照：',
    en: 'Select a snapshot to restore:',
  },
  rollbackSucceeded: {
    'zh-CN': '回滚成功',
    en: 'Rollback succeeded',
  },
  rollbackFailed: {
    'zh-CN': '回滚失败',
    en: 'Rollback failed',
  },
  rollbackFilesRestored: {
    'zh-CN': '个文件已恢复',
    en: 'files restored',
  },
  rollbackExecuting: {
    'zh-CN': '回滚中…',
    en: 'Rolling back…',
  },
  rollbackExecute: {
    'zh-CN': '执行回滚',
    en: 'Execute Rollback',
  },
  exportLogs: {
    'zh-CN': '导出日志',
    en: 'Export Logs',
  },
  exportLogsText: {
    'zh-CN': '导出文本日志',
    en: 'Export as Text',
  },
  exportLogsJson: {
    'zh-CN': '导出 JSON 日志',
    en: 'Export as JSON',
  },
  exportLogsSuccess: {
    'zh-CN': '日志已导出',
    en: 'Logs exported successfully',
  },
  exportLogsCancelled: {
    'zh-CN': '导出已取消',
    en: 'Export cancelled',
  },
  exportLogsError: {
    'zh-CN': '导出日志失败',
    en: 'Failed to export logs',
  },
} as const satisfies Record<string, LocalizedTextInput>

/** 语言切换按钮上的语言名称；这里不用当前语言翻译另一端语言名。 */
const localeButtonLabelMap: Record<AppLocale, string> = {
  'zh-CN': '简体中文',
  en: 'English',
}

/** 任务级状态的中文/英文展示名；状态值本身由主进程持有。 */
const taskStatusLabelMap: Record<TaskStatus, LocalizedTextInput> = {
  draft: { 'zh-CN': '草稿', en: 'Draft' },
  prechecking: { 'zh-CN': '预检中', en: 'Prechecking' },
  ready: { 'zh-CN': '就绪', en: 'Ready' },
  running: { 'zh-CN': '执行中', en: 'Running' },
  failed: { 'zh-CN': '失败', en: 'Failed' },
  partially_succeeded: { 'zh-CN': '部分成功', en: 'Partially Succeeded' },
  succeeded: { 'zh-CN': '成功', en: 'Succeeded' },
  cancelled: { 'zh-CN': '已取消', en: 'Cancelled' },
  paused: { 'zh-CN': '已暂停', en: 'Paused' },
}

/** 单个插件执行状态；与任务状态分开，避免把“插件成功”误显示成“任务成功”。 */
const pluginStatusLabelMap: Record<PluginExecutionStatus, LocalizedTextInput> = {
  not_started: { 'zh-CN': '未开始', en: 'Not Started' },
  running: { 'zh-CN': '执行中', en: 'Running' },
  installed_unverified: { 'zh-CN': '已安装待校验', en: 'Installed, Awaiting Verification' },
  verified_success: { 'zh-CN': '校验成功', en: 'Verified' },
  failed: { 'zh-CN': '失败', en: 'Failed' },
  needs_rerun: { 'zh-CN': '待重跑', en: 'Needs Rerun' },
}

/** 预检总体级别：pass/warn/block 的固定展示名。 */
const precheckLevelLabelMap: Record<PrecheckLevel, LocalizedTextInput> = {
  pass: { 'zh-CN': '通过', en: 'Pass' },
  warn: { 'zh-CN': '警告', en: 'Warn' },
  block: { 'zh-CN': '阻塞', en: 'Block' },
}

/**
 * 预检错误码的展示文案。
 *
 * 使用 `Partial` 是有意的：主进程可能新增错误码，或返回不带已知码的提示；
 * 查询函数会回退到主进程提供的 `fallback`，避免未知错误在界面上变成空白。
 */
const precheckItemTextMap: Partial<Record<ErrorCode, LocalizedTextInput>> = {
  PLATFORM_UNSUPPORTED: {
    'zh-CN': '所选模板不支持当前操作系统。',
    en: 'The selected template does not support the current operating system.',
  },
  ARCH_UNSUPPORTED: {
    'zh-CN': '当前 CPU 架构不在 MVP 支持范围内。',
    en: 'The current CPU architecture is outside the MVP support matrix.',
  },
  PATH_NOT_WRITABLE: {
    'zh-CN': '一个或多个目标目录当前不可写。',
    en: 'One or more target directories are not writable.',
  },
  PLUGIN_DEPENDENCY_MISSING: {
    'zh-CN': '存在缺失或未解析的插件依赖。',
    en: 'A plugin dependency is missing or unresolved.',
  },
  VERSION_INCOMPATIBLE: {
    'zh-CN': '模板或插件版本与当前应用版本不兼容。',
    en: 'Template or plugin versions are not compatible with this app build.',
  },
  NETWORK_UNAVAILABLE: {
    'zh-CN': '当前网络不可用，无法执行需要下载的步骤。',
    en: 'Network access is unavailable for download-based steps.',
  },
  ELEVATION_REQUIRED: {
    'zh-CN': '部分操作可能需要管理员授权。',
    en: 'Some requested operations may require administrator approval.',
  },
}

/** 模板字段 key（`工具.字段`）到可读标签的映射；未知字段回退显示 key。 */
const templateFieldLabelMap: Record<string, LocalizedTextInput> = {
  'mysql.dataDir': { 'zh-CN': 'MySQL 数据目录', en: 'MySQL Data Directory' },
  'mysql.port': { 'zh-CN': 'MySQL 本机端口', en: 'MySQL Local Port' },
  'mysql.autoStart': { 'zh-CN': 'MySQL 登录后自动启动', en: 'Start MySQL at login' },
  'redis.dataDir': { 'zh-CN': 'Redis 数据目录', en: 'Redis Data Directory' },
  'redis.port': { 'zh-CN': 'Redis 本机端口', en: 'Redis Local Port' },
  'redis.autoStart': { 'zh-CN': 'Redis 登录后自动启动', en: 'Start Redis at login' },
  'node.nodeManager': {
    'zh-CN': 'Node 管理方式',
    en: 'Node Management',
  },
  'node.nodeVersion': {
    'zh-CN': 'Node 版本',
    en: 'Node Version',
  },
  'node.installRootDir': {
    'zh-CN': '工具安装根目录',
    en: 'Tool Install Root',
  },
  'node.npmCacheDir': {
    'zh-CN': 'npm 缓存目录',
    en: 'npm Cache Directory',
  },
  'node.npmGlobalPrefix': {
    'zh-CN': 'npm 全局安装目录',
    en: 'npm Global Install Directory',
  },
  'git.gitManager': {
    'zh-CN': 'Git 安装方式',
    en: 'Git Installation Mode',
  },
  'git.installRootDir': {
    'zh-CN': '工具安装根目录',
    en: 'Tool Install Root',
  },
  'mysql.mysqlManager': {
    'zh-CN': 'MySQL 安装方式',
    en: 'MySQL Installation Mode',
  },
  'mysql.installRootDir': {
    'zh-CN': '工具安装根目录',
    en: 'Tool Install Root',
  },
  'redis.redisManager': {
    'zh-CN': 'Redis 安装方式',
    en: 'Redis Installation Mode',
  },
  'redis.installRootDir': {
    'zh-CN': '工具安装根目录',
    en: 'Tool Install Root',
  },
  'maven.mavenManager': {
    'zh-CN': 'Maven 安装方式',
    en: 'Maven Installation Mode',
  },
  'maven.mavenVersion': {
    'zh-CN': 'Maven 版本',
    en: 'Maven Version',
  },
  'maven.installRootDir': {
    'zh-CN': '工具安装根目录',
    en: 'Tool Install Root',
  },
}

/** 枚举字段值的展示名；同一字段的 dynamic 版本选项也复用这里的翻译。 */
const templateOptionLabelMap: Record<string, LocalizedTextInput> = {
  node: {
    'zh-CN': '直接安装 Node.js',
    en: 'Install Node.js Directly',
  },
  nvm: {
    'zh-CN': '使用 nvm 管理 Node.js',
    en: 'Use nvm to Manage Node.js',
  },
  jdk: {
    'zh-CN': '直接安装 JDK (Temurin)',
    en: 'Install JDK Directly (Temurin)',
  },
  sdkman: {
    'zh-CN': '使用 SDKMAN 管理 Java',
    en: 'Use SDKMAN to Manage Java',
  },
  python: {
    'zh-CN': '直接安装 Python',
    en: 'Install Python Directly',
  },
  conda: {
    'zh-CN': '使用 Miniconda 管理 Python',
    en: 'Use Miniconda to Manage Python',
  },
  pkg: {
    'zh-CN': '使用 macOS 安装包 (.pkg)',
    en: 'Use macOS Installer Package (.pkg)',
  },
  git: {
    'zh-CN': '直接安装 Git',
    en: 'Install Git Directly',
  },
  homebrew: {
    'zh-CN': '使用 Homebrew 安装 Git',
    en: 'Install Git with Homebrew',
  },
  scoop: {
    'zh-CN': '使用 Scoop 安装 Git',
    en: 'Install Git with Scoop',
  },
  package: {
    'zh-CN': '使用平台包管理器安装',
    en: 'Install with the Platform Package Manager',
  },
  mysql: {
    'zh-CN': '直接安装 MySQL 官方归档',
    en: 'Install MySQL from the Official Archive',
  },
  redis: {
    'zh-CN': '直接安装 Redis 官方发行版',
    en: 'Install Redis Directly',
  },
  maven: {
    'zh-CN': '直接安装 Maven',
    en: 'Install Maven Directly',
  },
}

/** 插件摘要按 `pluginId.executionMode` 索引，区分演练和真实执行。 */
const pluginSummaryMap: Record<string, LocalizedTextInput> = {
  'node-env.dry_run': {
    'zh-CN': '已生成 Node.js 环境安装的演练计划。',
    en: 'Prepared a dry-run plan for the Node.js environment.',
  },
  'node-env.real_run': {
    'zh-CN': 'Node.js 环境安装命令已执行完成。',
    en: 'Completed Node.js environment install commands.',
  },
  'git-env.dry_run': {
    'zh-CN': '已生成 Git 环境安装的演练计划。',
    en: 'Prepared a dry-run plan for the Git environment.',
  },
  'git-env.real_run': {
    'zh-CN': 'Git 环境安装命令已执行完成。',
    en: 'Completed Git environment install commands.',
  },
  'mysql-env.dry_run': {
    'zh-CN': '已生成 MySQL 环境安装的演练计划。',
    en: 'Prepared a dry-run plan for the MySQL environment.',
  },
  'mysql-env.real_run': {
    'zh-CN': 'MySQL 环境安装命令已执行完成。',
    en: 'Completed MySQL environment install commands.',
  },
  'redis-env.dry_run': {
    'zh-CN': '已生成 Redis 环境安装的演练计划。',
    en: 'Prepared a dry-run plan for the Redis environment.',
  },
  'redis-env.real_run': {
    'zh-CN': 'Redis 环境安装命令已执行完成。',
    en: 'Completed Redis environment install commands.',
  },
  'maven-env.dry_run': {
    'zh-CN': '已生成 Maven 环境安装的演练计划。',
    en: 'Prepared a dry-run plan for the Maven environment.',
  },
  'maven-env.real_run': {
    'zh-CN': 'Maven 环境安装命令已执行完成。',
    en: 'Completed Maven environment install commands.',
  },
}

/**
 * 环境发现类型到分类名称的映射。
 *
 * 第一层按 `kind`（受管根目录、可执行文件、运行时目录等）分组，第二层按
 * `tool` 细分。某些组合没有专门文案时，查询函数回退到 kind 本身。
 */
const detectedEnvironmentKindMap: Record<
  DetectedEnvironment['kind'],
  Partial<Record<DetectedEnvironment['tool'], LocalizedTextInput>>
> = {
  managed_root: {
    node: {
      'zh-CN': '模板管理目录',
      en: 'Template-Managed Directory',
    },
    git: {
      'zh-CN': 'Git 管理目录',
      en: 'Git Managed Directory',
    },
    mysql: {
      'zh-CN': 'MySQL 管理目录',
      en: 'MySQL Managed Directory',
    },
    redis: {
      'zh-CN': 'Redis 管理目录',
      en: 'Redis Managed Directory',
    },
    maven: {
      'zh-CN': 'Maven 管理目录',
      en: 'Maven Managed Directory',
    },
  },
  manager_root: {
    node: {
      'zh-CN': 'Node 管理器目录',
      en: 'Node Manager Directory',
    },
    python: {
      'zh-CN': 'Python 管理器目录',
      en: 'Python Manager Directory',
    },
    git: {
      'zh-CN': 'Git 管理器目录',
      en: 'Git Manager Directory',
    },
    mysql: {
      'zh-CN': 'MySQL 管理器目录',
      en: 'MySQL Manager Directory',
    },
    redis: {
      'zh-CN': 'Redis 管理器目录',
      en: 'Redis Manager Directory',
    },
  },
  runtime_executable: {
    node: {
      'zh-CN': 'Node 可执行文件',
      en: 'Node Executable',
    },
    java: {
      'zh-CN': 'Java 可执行文件',
      en: 'Java Executable',
    },
    python: {
      'zh-CN': 'Python 可执行文件',
      en: 'Python Executable',
    },
    git: {
      'zh-CN': 'Git 可执行文件',
      en: 'Git Executable',
    },
    mysql: {
      'zh-CN': 'MySQL 可执行文件',
      en: 'MySQL Executable',
    },
    redis: {
      'zh-CN': 'Redis 可执行文件',
      en: 'Redis Executable',
    },
    maven: {
      'zh-CN': 'Maven 可执行文件',
      en: 'Maven Executable',
    },
  },
  runtime_home: {
    java: {
      'zh-CN': 'JAVA_HOME',
      en: 'JAVA_HOME',
    },
    mysql: {
      'zh-CN': 'MYSQL_HOME',
      en: 'MYSQL_HOME',
    },
    redis: {
      'zh-CN': 'REDIS_HOME',
      en: 'REDIS_HOME',
    },
    maven: {
      'zh-CN': 'MAVEN_HOME',
      en: 'MAVEN_HOME',
    },
  },
  global_prefix: {
    node: {
      'zh-CN': 'npm 全局目录',
      en: 'npm Global Prefix',
    },
  },
  virtual_env: {
    python: {
      'zh-CN': 'Python 虚拟环境',
      en: 'Python Virtual Environment',
    },
  },
}

/** 网络检测目标（官方源/管理器源）到展示名的映射。 */
const networkCheckToolLabelMap: Record<NetworkCheckTarget['tool'], LocalizedTextInput> = {
  'sdkman-cli': { 'zh-CN': 'SDKMAN CLI 官方源', en: 'SDKMAN CLI Official Source' },
  'sdkman-native': { 'zh-CN': 'SDKMAN 原生组件官方源', en: 'SDKMAN Native Official Source' },
  mysql: { 'zh-CN': 'MySQL 官方源', en: 'MySQL Official Source' },
  redis: { 'zh-CN': 'Redis 官方源', en: 'Redis Official Source' },
  node: {
    'zh-CN': 'Node.js 官方源',
    en: 'Node.js Official Source',
  },
  nvm: {
    'zh-CN': 'nvm 官方源',
    en: 'nvm Official Source',
  },
  'nvm-windows': {
    'zh-CN': 'nvm-windows 官方源',
    en: 'nvm-windows Official Source',
  },
  temurin: {
    'zh-CN': 'Temurin 官方源',
    en: 'Temurin Official Source',
  },
  sdkman: {
    'zh-CN': 'SDKMAN 官方源',
    en: 'SDKMAN Official Source',
  },
  python: {
    'zh-CN': 'Python 官方源',
    en: 'Python Official Source',
  },
  miniconda: {
    'zh-CN': 'Miniconda 官方源',
    en: 'Miniconda Official Source',
  },
  git: {
    'zh-CN': 'Git 官方源',
    en: 'Git Official Source',
  },
  'git-for-windows': {
    'zh-CN': 'Git for Windows 官方源',
    en: 'Git for Windows Official Source',
  },
  maven: {
    'zh-CN': 'Maven 官方源',
    en: 'Maven Official Source',
  },
  homebrew: {
    'zh-CN': 'Homebrew 官方源',
    en: 'Homebrew Official Source',
  },
  scoop: {
    'zh-CN': 'Scoop 官方源',
    en: 'Scoop Official Source',
  },
}

/** `uiText` 的所有合法键；调用方传入未知键会在编译期报错。 */
export type UiTextKey = keyof typeof uiText

/**
 * 读取通用界面文案。
 *
 * 所有键都在类型层面保证存在；如果当前语言缺少字段，`resolveLocalizedText`
 * 会回退到 key，帮助开发者快速定位漏翻译的文案。
 */
export function getUiText(locale: AppLocale, key: UiTextKey): string {
  return resolveLocalizedText(uiText[key], locale, key)
}

/** 读取语言切换按钮显示名；语言名保持自身语言，不随界面语言翻译。 */
export function getLocaleButtonLabel(locale: AppLocale): string {
  return localeButtonLabelMap[locale]
}

/** 将任务状态枚举翻译为界面文本，未知值回退状态本身。 */
export function getTaskStatusLabel(locale: AppLocale, status: TaskStatus): string {
  return resolveLocalizedText(taskStatusLabelMap[status], locale, status)
}

/** 将插件执行状态翻译为界面文本。 */
export function getPluginStatusLabel(locale: AppLocale, status: PluginExecutionStatus): string {
  return resolveLocalizedText(pluginStatusLabelMap[status], locale, status)
}

/** 将预检总体级别翻译为界面文本。 */
export function getPrecheckLevelLabel(locale: AppLocale, level: PrecheckLevel): string {
  return resolveLocalizedText(precheckLevelLabelMap[level], locale, level)
}

/**
 * 翻译预检错误码。
 *
 * 没有命中文案时使用主进程消息作为 fallback，保证旧数据或新增错误码仍然
 * 能显示具体原因，而不是只显示一个错误码。
 */
export function getPrecheckItemMessage(
  locale: AppLocale,
  code: ErrorCode,
  fallback: string,
): string {
  return resolveLocalizedText(precheckItemTextMap[code], locale, fallback)
}

/** 读取模板字段标签；未知字段回退到原始 key。 */
export function getTemplateFieldLabel(locale: AppLocale, key: string): string {
  return resolveLocalizedText(templateFieldLabelMap[key], locale, key)
}

/** 读取模板枚举/版本选项标签；未知选项回退到选项值。 */
export function getTemplateOptionLabel(locale: AppLocale, key: string): string {
  return resolveLocalizedText(templateOptionLabelMap[key], locale, key)
}

/**
 * 读取插件执行摘要。
 *
 * 键由插件 ID 与执行模式拼接而成；模式只允许 dry_run/real_run，避免把
 * 其他字符串误当成演练结果。没有对应文案时使用插件返回的原始 summary。
 */
export function getPluginSummary(
  locale: AppLocale,
  pluginId: string,
  executionMode: 'dry_run' | 'real_run',
  fallback: string,
): string {
  return resolveLocalizedText(pluginSummaryMap[`${pluginId}.${executionMode}`], locale, fallback)
}

/** 根据检测类型和工具读取分类标签；没有专用组合时回退到 kind。 */
export function getDetectedEnvironmentKindLabel(
  locale: AppLocale,
  detection: DetectedEnvironment,
): string {
  return resolveLocalizedText(
    detectedEnvironmentKindMap[detection.kind]?.[detection.tool],
    locale,
    detection.kind,
  )
}

/** 给环境发现的来源字符串补上当前语言的前缀。 */
export function getDetectedEnvironmentSourceLabel(
  locale: AppLocale,
  detection: DetectedEnvironment,
): string {
  return locale === 'zh-CN' ? `来源：${detection.source}` : `Source: ${detection.source}`
}

/** 读取网络检测目标的展示名；未知目标回退到工具标识。 */
export function getNetworkCheckToolLabel(
  locale: AppLocale,
  tool: NetworkCheckTarget['tool'],
): string {
  return resolveLocalizedText(networkCheckToolLabelMap[tool], locale, tool)
}
