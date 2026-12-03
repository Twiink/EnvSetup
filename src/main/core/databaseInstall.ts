import { access } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import type { MysqlPluginParams, PluginExecutionInput, RedisPluginParams } from './contracts'
import {
  databaseServicePaths,
  provisionDatabaseService,
  setDatabaseAutostart,
  type DatabaseService,
  type DatabaseTool,
} from './databaseService'
import { execFileAsync } from './exec'
import { resolveMysqlInstallPaths, resolveRedisInstallPaths } from './platform'
import { inspectInstalledPackage } from './packageInstall'

/**
 * 数据库插件与数据库服务层之间的适配器。
 *
 * 插件负责下载、解压和设置环境变量，但数据库还需要“初始化数据目录、生成
 * 凭据、启动进程、验证连接、注册登录自启”。本模块在插件安装完成、准备验证
 * 时把可执行文件路径交给 `provisionDatabaseService`，并统一处理直装与
 * Homebrew/Scoop 包管理器两种目录布局。
 */

/** 在官方归档可能的多个二进制名称中查找第一个存在项。 */
async function findBinary(root: string, names: string[], path: typeof posix): Promise<string> {
  for (const name of names) {
    const candidate = path.join(root, name)
    try {
      await access(candidate)
      return candidate
    } catch {
      /* 继续查找官方发行包中的名称。 */
    }
  }
  throw new Error(`Database binary not found in ${root}: ${names.join(', ')}`)
}

/**
 * 在数据库插件安装完成后初始化并启动受管服务。
 *
 * dry-run 或未提供 dataDir 时直接返回；真实流程先解析包管理器/直装二进制，
 * 再交给服务层初始化，最后按模板选项设置登录自启。
 */
export async function installDatabaseService(
  input: PluginExecutionInput,
  tool: DatabaseTool,
): Promise<DatabaseService | undefined> {
  const paths = databaseServicePaths(input, tool)
  // dry-run 不初始化数据目录；是否支持数据库由模板预检提前保证。
  if (!paths || input.dryRun) return undefined
  const path = input.platform === 'win32' ? win32 : posix
  const packageManager = input[`${tool}Manager`] === 'package'
  let binDir: string
  if (packageManager) {
    // 包管理器安装位置由公式/清单决定，必须向 CLI 查询，不能假定 installRootDir。
    let prefix: string
    if (input.platform === 'linux') {
      const installed = await inspectInstalledPackage(tool, input)
      if (!installed) throw new Error(`Linux package is not installed: ${tool}`)
      prefix = installed.prefix
    } else if (input.platform === 'win32') {
      // Scoop 可能不在 PATH；先查命令，再回退到默认 shims 目录中的 scoop.ps1。
      const result = await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `$ErrorActionPreference='Stop'; $scoop = Get-Command scoop -ErrorAction SilentlyContinue; if (-not $scoop) { $root = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $scoop = Join-Path $root 'shims\\scoop.ps1' }; & $scoop prefix ${tool}; if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve Scoop package path' }`,
        ],
        { signal: input.signal },
      )
      prefix = result.stdout.trim()
    } else {
      // macOS MySQL 的公式名包含主次版本系列，符合 brew 的版本化公式命名。
      const formula =
        tool === 'mysql'
          ? `mysql@${String(input.mysqlVersion ?? '8.4')
              .split('.')
              .slice(0, 2)
              .join('.')}`
          : 'redis'
      const result = await execFileAsync(
        '/bin/sh',
        [
          '-c',
          `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for candidate in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$candidate" ]; then BREW_BIN="$candidate"; break; fi; done; fi; "$BREW_BIN" --prefix '${formula.replace(/'/g, "'\\''")}'`,
        ],
        { signal: input.signal },
      )
      prefix = result.stdout.trim()
    }
    // 防止 CLI 输出警告或多行内容被当作路径，后续会在该路径下执行服务端程序。
    if (!path.isAbsolute(prefix) || /[\r\n]/.test(prefix))
      throw new Error('Package manager returned an invalid database path.')
    binDir =
      input.platform === 'linux'
        ? '/usr/bin'
        : tool === 'mysql' || input.platform === 'darwin'
          ? path.join(prefix, 'bin')
          : prefix
  } else {
    // 直装流使用插件解析出的固定 bin 目录；Windows Memurai 的 CLI 名称不同，
    // 由 findBinary 按候选顺序兼容。
    binDir =
      tool === 'mysql'
        ? resolveMysqlInstallPaths(input as MysqlPluginParams).standaloneMysqlBinDir
        : resolveRedisInstallPaths(input as RedisPluginParams).standaloneRedisBinDir
  }
  const windows = input.platform === 'win32'
  const serverPath = await findBinary(
    binDir,
    tool === 'mysql'
      ? [
          windows ? 'mysqld.exe' : 'mysqld',
          ...(input.platform === 'linux' && packageManager ? ['../sbin/mysqld'] : []),
        ]
      : windows
        ? ['memurai.exe', 'redis-server.exe']
        : ['redis-server'],
    path,
  )
  const clientPath = await findBinary(
    binDir,
    tool === 'mysql'
      ? [windows ? 'mysql.exe' : 'mysql']
      : windows
        ? ['memurai-cli.exe', 'redis-cli.exe']
        : ['redis-cli'],
    path,
  )
  const service = await provisionDatabaseService({
    tool,
    ...paths,
    serverPath,
    clientPath,
    ...(tool === 'mysql' && input.platform === 'linux' && packageManager
      ? { mysqlFilesDir: path.join(paths.dataDir, 'files') }
      : {}),
    signal: input.signal,
  })
  // 自启是模板显式选项；关闭时也要确保不残留上次任务的登录启动配置。
  await setDatabaseAutostart(service, input.autoStart === true)
  return service
}
