/**
 * 跨平台命令执行与受控提权。
 *
 * 大部分安装只需普通用户权限；只有写入系统目录或安装 MSI 时才可能触发
 * EACCES/EPERM。本模块把提权限定为“同一条命令再执行一次”：
 * macOS 使用 osascript 的系统授权对话框，Windows 使用 Start-Process -Verb RunAs。
 * 提权后的输出仍通过编码命令返回，避免在命令行中直接拼接用户路径。
 */

import { dirname } from 'node:path'

import type { AppPlatform } from './contracts'
import { execFileAsync } from './exec'

/** POSIX 单引号转义：关闭引号、插入转义单引号、再恢复引号。 */
function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** PowerShell 单引号字符串转义：单引号重复两次。 */
function quotePowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** AppleScript 字符串需要同时转义反斜杠和双引号。 */
function quoteAppleScript(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** 将 Node 的权限位格式化为 chmod 接受的八进制字符串。 */
function formatMode(mode?: number): string | undefined {
  if (typeof mode !== 'number') {
    return undefined
  }

  return (mode & 0o777).toString(8).padStart(3, '0')
}

/**
 * 识别常见权限错误。
 *
 * 优先使用 errno code；命令包装层可能丢掉 code，因此再匹配各平台固定文案。
 * 不匹配所有包含 "denied" 的文本，避免把网络 403 误判为需要提权。
 */
export function isPermissionError(error: unknown): boolean {
  if (!error) {
    return false
  }

  const maybeErr = error as NodeJS.ErrnoException
  if (maybeErr.code === 'EACCES' || maybeErr.code === 'EPERM') {
    return true
  }

  const message = error instanceof Error ? error.message : String(error)
  const normalized = message.toLowerCase()

  return (
    normalized.includes('permission denied') ||
    normalized.includes('operation not permitted') ||
    normalized.includes('access is denied') ||
    normalized.includes('requested operation requires elevation') ||
    normalized.includes('administrator privileges') ||
    normalized.includes('run as administrator')
  )
}

/**
 * 按目标平台执行 shell 命令。
 *
 * Windows 命令统一在 PowerShell 中执行，并关闭 profile/交互式暂停；
 * macOS/Linux 使用 `/bin/sh -c`。提权模式仍在原始平台命令外再套一层系统授权器。
 */
export async function executePlatformCommand(
  command: string,
  platform: AppPlatform,
  options: {
    elevated?: boolean
    timeoutMs?: number
    signal?: AbortSignal
    /** 子进程 stdout/stderr 缓冲上限；回传大文件内容时必须显式放宽。 */
    maxBuffer?: number
  } = {},
): Promise<{ stdout: string; stderr: string }> {
  const execOptions = {
    ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
  }

  if (platform === 'win32') {
    if (options.elevated) {
      // 用 UTF-16LE + base64 传递命令，避免引号、换行和中文在多层命令中丢失。
      const encodedCommand = Buffer.from(command, 'utf16le').toString('base64')
      const launcher = [
        `$process = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -ArgumentList @(`,
        `'-NoProfile',`,
        `'-ExecutionPolicy',`,
        `'Bypass',`,
        `'-EncodedCommand',`,
        `${quotePowerShell(encodedCommand)}`,
        `)`,
        'exit $process.ExitCode',
      ].join(' ')

      return execFileAsync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launcher],
        execOptions,
      )
    }

    return execFileAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
      execOptions,
    )
  }

  if (options.elevated) {
    if (platform === 'linux') {
      return process.env.GITHUB_ACTIONS === 'true'
        ? execFileAsync('sudo', ['-n', '-H', 'sh', '-c', command], execOptions)
        : execFileAsync('pkexec', ['sh', '-c', command], execOptions)
    }
    if (process.env.GITHUB_ACTIONS === 'true') {
      // GitHub 托管 macOS runner 提供免密 sudo，没有可响应 osascript 的桌面会话。
      // 提权后的工具使用 root 的 HOME，避免在用户/测试主目录留下 root 所有的缓存。
      return execFileAsync('sudo', ['-n', '-H', 'sh', '-c', command], execOptions)
    }
    return execFileAsync(
      'osascript',
      ['-e', `do shell script ${quoteAppleScript(command)} with administrator privileges`],
      execOptions,
    )
  }

  return execFileAsync('sh', ['-c', command], execOptions)
}

/**
 * 先以普通权限执行，仅在明确权限错误时再做一次提权重试。
 *
 * `elevated` 返回值让调用方知道这次操作是否经过授权，以便 UI 或日志提示。
 */
export async function executePlatformCommandWithElevationFallback(
  command: string,
  platform: AppPlatform,
): Promise<{ stdout: string; stderr: string; elevated: boolean }> {
  try {
    const result = await executePlatformCommand(command, platform)
    return { ...result, elevated: false }
  } catch (error) {
    if (!isPermissionError(error)) {
      throw error
    }

    const result = await executePlatformCommand(command, platform, { elevated: true })
    return { ...result, elevated: true }
  }
}

/**
 * 生成删除路径命令。
 *
 * PowerShell 使用 LiteralPath，路径中的 `[`、`]`、`*` 不会被当作通配符；
 * POSIX 使用 `--` 防止以 `-` 开头的路径被当作选项。
 */
export function buildRemovePathCommand(targetPath: string, platform: AppPlatform): string {
  if (platform === 'win32') {
    return `if (Test-Path -LiteralPath ${quotePowerShell(targetPath)}) { Remove-Item -LiteralPath ${quotePowerShell(targetPath)} -Recurse -Force }`
  }

  return `rm -rf -- ${quotePosix(targetPath)}`
}

/** 生成幂等创建目录命令，并可选地在 POSIX 上设置权限。 */
export function buildEnsureDirectoryCommand(
  targetPath: string,
  platform: AppPlatform,
  mode?: number,
): string {
  if (platform === 'win32') {
    return `if (-not (Test-Path -LiteralPath ${quotePowerShell(targetPath)})) { New-Item -ItemType Directory -Force -Path ${quotePowerShell(targetPath)} | Out-Null }`
  }

  const chmodCommand = formatMode(mode)
    ? ` && chmod -- ${formatMode(mode)} ${quotePosix(targetPath)}`
    : ''
  return `mkdir -p -- ${quotePosix(targetPath)}${chmodCommand}`
}

/** 生成创建父目录并复制单个文件的命令；Windows 使用 LiteralPath 保留特殊字符。 */
export function buildCopyFileCommand(
  sourcePath: string,
  targetPath: string,
  platform: AppPlatform,
  mode?: number,
): string {
  if (platform === 'win32') {
    return [
      `$target = ${quotePowerShell(targetPath)}`,
      '$parent = Split-Path -Parent $target',
      'if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }',
      `Copy-Item -LiteralPath ${quotePowerShell(sourcePath)} -Destination $target -Force`,
    ].join('; ')
  }

  const chmodCommand = formatMode(mode)
    ? ` && chmod -- ${formatMode(mode)} ${quotePosix(targetPath)}`
    : ''
  return `mkdir -p -- ${quotePosix(dirname(targetPath))} && cp -f -- ${quotePosix(sourcePath)} ${quotePosix(targetPath)}${chmodCommand}`
}

/** 生成读取文件并输出 base64 的命令，用于跨提权边界安全回传文件内容。 */
export function buildReadFileBase64Command(targetPath: string, platform: AppPlatform): string {
  if (platform === 'win32') {
    return `[Convert]::ToBase64String([IO.File]::ReadAllBytes(${quotePowerShell(targetPath)}))`
  }

  return `base64 < ${quotePosix(targetPath)} | tr -d '\\n'`
}
