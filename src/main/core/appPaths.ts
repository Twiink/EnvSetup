/**
 * 统一管理 EnvSetup 的运行时数据目录。
 *
 * 任务记录、插件、快照、下载与解包缓存、应用日志都存放在独立子目录中，
 * 与用户实际安装的 Node/Java/Python 等工具目录解耦。这样清理工具或回滚快照
 * 时不会误删应用自身数据，也允许测试通过环境变量替换整个数据根目录。
 */

import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 应用自身运行数据的所有目录；路径在计算阶段不保证已经存在。 */
export type AppPaths = {
  rootDir: string
  tasksDir: string
  pluginsDir: string
  pluginStagingDir: string
  snapshotsDir: string
  downloadCacheDir: string
  extractedCacheDir: string
  logsDir: string
}

let configuredDefaultAppDataDir: string | undefined

/**
 * 由主进程在 `app.whenReady()` 后注入 Electron userData 目录。
 * 测试或独立脚本也可以显式设置；`undefined` 会清除之前注入的值。
 */
export function setDefaultAppDataDir(baseDir?: string): void {
  const normalized = baseDir?.trim()
  configuredDefaultAppDataDir = normalized && normalized.length > 0 ? normalized : undefined
}

/** 按“显式环境变量 -> 应用注入目录 -> 用户主目录兜底”的顺序决定数据根目录。 */
function resolveDefaultAppDataDir(): string {
  const overriddenBaseDir = process.env.ENVSETUP_DATA_DIR

  if (overriddenBaseDir && overriddenBaseDir.trim().length > 0) {
    return overriddenBaseDir
  }

  if (configuredDefaultAppDataDir) {
    return configuredDefaultAppDataDir
  }

  // 工作目录随启动方式变化（从 Finder 启动时是 `/`），兜底目录放在用户主目录下。
  return join(homedir(), '.envsetup-data')
}

/** 读取可选的目录覆盖变量；空字符串视为未设置，避免拼出相对路径或当前目录。 */
function resolveOptionalDirOverride(envKey: string): string | undefined {
  const value = process.env[envKey]
  return value && value.trim().length > 0 ? value : undefined
}

/**
 * 计算所有应用数据目录，但不会触碰文件系统。
 *
 * 下载缓存和解包缓存支持单独覆盖，便于把体积较大的缓存放到其他磁盘；
 * 其余目录始终相对同一个数据根目录，保证快照和任务引用关系稳定。
 */
export function getAppPaths(baseDir = resolveDefaultAppDataDir()): AppPaths {
  const downloadCacheDir =
    resolveOptionalDirOverride('ENVSETUP_DOWNLOAD_CACHE_DIR') ?? join(baseDir, 'downloads-cache')
  const extractedCacheDir =
    resolveOptionalDirOverride('ENVSETUP_EXTRACTED_CACHE_DIR') ?? join(baseDir, 'extracted-cache')

  return {
    rootDir: baseDir,
    tasksDir: join(baseDir, 'tasks'),
    pluginsDir: join(baseDir, 'plugins'),
    pluginStagingDir: join(baseDir, 'plugin-staging'),
    snapshotsDir: join(baseDir, 'snapshots'),
    downloadCacheDir,
    extractedCacheDir,
    logsDir: join(baseDir, 'logs'),
  }
}

/**
 * 创建全部应用目录并返回路径集合。
 *
 * 使用 `recursive: true` 保证首次启动、目录被用户删除或父目录尚不存在时
 * 都能幂等恢复。所有目录并行创建，减少 Electron 启动时的串行 I/O 延迟。
 */
export async function ensureAppPaths(baseDir?: string): Promise<AppPaths> {
  const paths = getAppPaths(baseDir)
  await Promise.all([
    mkdir(paths.rootDir, { recursive: true }),
    mkdir(paths.tasksDir, { recursive: true }),
    mkdir(paths.pluginsDir, { recursive: true }),
    mkdir(paths.pluginStagingDir, { recursive: true }),
    mkdir(paths.snapshotsDir, { recursive: true }),
    mkdir(paths.downloadCacheDir, { recursive: true }),
    mkdir(paths.extractedCacheDir, { recursive: true }),
    mkdir(paths.logsDir, { recursive: true }),
  ])
  return paths
}
