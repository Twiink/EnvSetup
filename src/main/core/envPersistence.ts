/**
 * 读取和写入用户保存的环境变量选择与覆盖项。
 */

import { constants } from 'node:fs'
import { access, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import type { AppPlatform, ApplyEnvChangesResult, EnvChange, EnvChangesPreview } from './contracts'
import { execFileAsync } from './exec'
import {
  BASH_LOGIN_FALLBACK_FILE_NAMES,
  UNIX_PROFILE_FILE_NAMES,
  buildBashProfileSourceLine,
  buildManagedBlockMarkers,
  containsManagedBlockMarker,
  escapeShellDoubleQuotedBody,
  isValidManagedBlockId,
  removeEmptyEnvsetupBlocks,
  removeMarkedBlocks,
  removeShellLines,
  upsertMarkedBlock,
} from './shellProfile'

// 没有指定 target 的变更同时写入 zsh 和 bash 登录 shell 的配置，与插件的 init 片段保持一致。
const DEFAULT_DARWIN_WRITE_TARGETS = ['~/.zshrc', '~/.bash_profile']
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const WINDOWS_ENV_TIMEOUT_MS = 60_000

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))]
}

export function previewEnvChanges(changes: EnvChange[]): EnvChangesPreview {
  const envCount = changes.filter((change) => change.kind === 'env').length
  const pathCount = changes.filter((change) => change.kind === 'path').length
  const profileCount = changes.filter((change) => change.kind === 'profile').length
  const targets = dedupe(changes.map((change) => change.target ?? change.key))

  return {
    envCount,
    pathCount,
    profileCount,
    targets,
  }
}

function mapProfileTarget(target: string): string {
  if (target.startsWith('~/')) {
    return join(homedir(), target.slice(2))
  }

  // 相对路径的含义取决于主进程的工作目录，从 Finder 启动时就是根目录。
  if (!isAbsolute(target)) {
    throw new Error(`Unsupported shell profile target: ${target}`)
  }

  return target
}

function assertValidEnvKey(key: string): void {
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid environment variable key: ${key}`)
  }
}

function assertValidChange(change: EnvChange, platform: AppPlatform): void {
  if (typeof change.value !== 'string') {
    throw new Error(`Invalid value for environment change: ${change.key}`)
  }

  if (change.kind === 'profile') {
    if (platform !== 'win32' && containsManagedBlockMarker(change.value)) {
      throw new Error(`Profile snippet must not contain managed block markers: ${change.key}`)
    }
    return
  }

  // 换行会把一个值拆成多行配置，也会破坏托管块的边界。
  if (/[\r\n\0]/.test(change.value)) {
    throw new Error(`Environment value must be a single line: ${change.key}`)
  }

  if (change.kind === 'env') {
    assertValidEnvKey(change.key)
    if (change.key.toUpperCase() === 'PATH') {
      throw new Error('PATH must be changed with kind "path" so existing entries are kept')
    }
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

// 只有文件不存在才当作空文件；其他读取错误直接抛出，避免用新内容覆盖读不到的配置。
async function readProfileFile(profilePath: string): Promise<string | undefined> {
  try {
    return await readFile(profilePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

// bash 登录 shell 只读取 ~/.bash_profile、~/.bash_login、~/.profile 中第一个存在的文件。
// 新建 ~/.bash_profile 时先加载原本生效的文件，否则用户已有的配置会失效。
async function buildBashProfilePreamble(profilePath: string): Promise<string | undefined> {
  const home = homedir()
  if (profilePath !== join(home, '.bash_profile')) {
    return undefined
  }

  for (const fileName of BASH_LOGIN_FALLBACK_FILE_NAMES) {
    if (await pathExists(join(home, fileName))) {
      return buildBashProfileSourceLine(fileName)
    }
  }

  return undefined
}

function buildShellLine(change: EnvChange): string {
  if (change.kind === 'profile') {
    return change.value
  }

  if (change.kind === 'path') {
    return `export PATH="${escapeShellDoubleQuotedBody(change.value)}:$PATH"`
  }

  return `export ${change.key}="${escapeShellDoubleQuotedBody(change.value)}"`
}

function buildManagedBlock(changes: EnvChange[], blockId?: string): string {
  const markers = buildManagedBlockMarkers(blockId)
  return [markers.start, ...changes.map(buildShellLine), markers.end].join('\n')
}

// 旧版本所有插件共用一个无 id 的托管块；新块包含旧块的全部内容时，旧块已经被取代，可以删掉。
function removeSupersededLegacyBlock(content: string, block: string): string {
  const blockLines = new Set(block.split('\n').map((line) => line.trim()))
  return removeMarkedBlocks(content, buildManagedBlockMarkers(), (bodyLines) =>
    bodyLines.every((line) => line.trim().length === 0 || blockLines.has(line.trim())),
  )
}

async function writeShellProfile(
  profilePath: string,
  block: string,
  blockId?: string,
): Promise<boolean> {
  const existing = await readProfileFile(profilePath)
  let base = existing ?? ''

  if (existing === undefined) {
    const preamble = await buildBashProfilePreamble(profilePath)
    if (preamble) {
      base = `${preamble}\n`
    }
  }

  if (blockId) {
    base = removeSupersededLegacyBlock(base, block)
  }

  const next = upsertMarkedBlock(base, buildManagedBlockMarkers(blockId), block)
  if (next === existing) {
    return false
  }

  await writeFile(profilePath, next, 'utf8')
  return true
}

function splitWindowsPathEntries(value: string): string[] {
  return value
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function normalizeWindowsPathEntry(entry: string): string {
  return entry.replace(/[\\/]+$/, '').toLowerCase()
}

function encodePowerShellText(value: string): string {
  // 值统一按 base64 传入，不依赖 PowerShell 的引号转义规则。
  return `(ConvertFrom-EnvSetupBase64 '${Buffer.from(value, 'utf8').toString('base64')}')`
}

/**
 * 生成写入 Windows 用户环境变量的 PowerShell 脚本。
 * PATH 读取注册表原始值后去重合并，并保留 REG_EXPAND_SZ，%USERPROFILE% 这类引用不会被展开或丢失。
 */
export function buildWindowsUserEnvScript(changes: EnvChange[]): string {
  const variables = changes.filter((change) => change.kind === 'env')
  const pathEntries: string[] = []
  const seenPathEntries = new Set<string>()

  for (const change of changes.filter((entry) => entry.kind === 'path')) {
    for (const entry of splitWindowsPathEntries(change.value)) {
      const normalized = normalizeWindowsPathEntry(entry)
      if (!seenPathEntries.has(normalized)) {
        seenPathEntries.add(normalized)
        pathEntries.push(entry)
      }
    }
  }

  const lines = [
    "$ErrorActionPreference = 'Stop'",
    'function ConvertFrom-EnvSetupBase64([string]$text) {',
    '  [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($text))',
    '}',
    'function Set-EnvSetupUserValue([Microsoft.Win32.RegistryKey]$target, [string]$name, [string]$value) {',
    '  $kind = [Microsoft.Win32.RegistryValueKind]::String',
    "  if ($value.Contains('%') -or (($target.GetValueNames() -contains $name) -and $target.GetValueKind($name) -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)) {",
    '    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString',
    '  }',
    '  $target.SetValue($name, $value, $kind)',
    '}',
    "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    'try {',
    ...variables.map(
      (change) => `  Set-EnvSetupUserValue $key '${change.key}' ${encodePowerShellText(change.value)}`,
    ),
  ]

  if (pathEntries.length > 0) {
    lines.push(
      `  $additions = @(${pathEntries.map(encodePowerShellText).join(', ')})`,
      "  $current = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
      "  $candidates = @($additions) + @($current -split ';')",
      '  $seen = @{}',
      '  $entries = @()',
      '  foreach ($entry in $candidates) {',
      '    if ([string]::IsNullOrWhiteSpace($entry)) { continue }',
      "    $normalized = $entry.Trim().TrimEnd([char[]]'\\/').ToLowerInvariant()",
      '    if ($seen.ContainsKey($normalized)) { continue }',
      '    $seen[$normalized] = $true',
      '    $entries += $entry.Trim()',
      '  }',
      "  $key.SetValue('Path', ($entries -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)",
    )
  }

  lines.push(
    '} finally {',
    '  $key.Close()',
    '}',
    // 通知资源管理器等进程重新读取环境变量；失败时注册表已经写好，新登录后仍会生效。
    'try {',
    "  if (-not ('EnvSetup.NativeMethods' -as [Type])) {",
    "    Add-Type -Namespace EnvSetup -Name NativeMethods -MemberDefinition '[DllImport(\"user32.dll\", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'",
    '  }',
    '  $result = [UIntPtr]::Zero',
    "  [void][EnvSetup.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)",
    '} catch {',
    "  Write-Warning ('Failed to broadcast the environment change: ' + $_.Exception.Message)",
    '}',
  )

  return lines.join('\n')
}

async function applyWindowsEnvChanges(changes: EnvChange[]): Promise<ApplyEnvChangesResult> {
  const applied = changes.filter((change) => change.kind !== 'profile')
  const skipped = changes.filter((change) => change.kind === 'profile')

  if (applied.length > 0) {
    // setx 会用新值整体覆盖用户 PATH，还会把超过 1024 个字符的值截断，所以直接写注册表。
    const encodedCommand = Buffer.from(buildWindowsUserEnvScript(applied), 'utf16le').toString(
      'base64',
    )
    await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encodedCommand,
      ],
      { timeout: WINDOWS_ENV_TIMEOUT_MS },
    )
  }

  return { executionMode: 'real_run', applied, skipped }
}

function removeEnvKeyFromShellContent(content: string, key: string): string {
  const pattern = new RegExp(`^\\s*(?:(?:export\\s+)?${key}=|(?:unset|export)\\s+${key}\\s*$)`)
  // 按逻辑行删除，if/then 等结构内部留下 `:`，避免配置出现语法错误。
  return removeEmptyEnvsetupBlocks(removeShellLines(content, (line) => pattern.test(line)))
}

async function clearUnixEnvKey(key: string, profileTargets?: string[]): Promise<void> {
  const targets =
    profileTargets?.map(mapProfileTarget) ??
    UNIX_PROFILE_FILE_NAMES.map((target) => join(homedir(), target))

  for (const target of [...new Set(targets)]) {
    const existing = await readProfileFile(target)
    if (existing === undefined) {
      continue
    }

    const next = removeEnvKeyFromShellContent(existing, key)
    if (next !== existing) {
      await writeFile(target, next, 'utf8')
    }
  }
}

function quotePowerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

async function clearWindowsEnvKey(key: string): Promise<void> {
  await execFileAsync('powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `[Environment]::SetEnvironmentVariable(${quotePowerShellString(key)}, $null, 'User')`,
  ])
}

export async function clearPersistedEnvKey(options: {
  key: string
  platform: AppPlatform
  profileTargets?: string[]
}): Promise<void> {
  assertValidEnvKey(options.key)

  if (options.platform === 'win32') {
    await clearWindowsEnvKey(options.key)
    return
  }

  await clearUnixEnvKey(options.key, options.profileTargets)
}

/**
 * 持久化用户级环境变更。
 * blockId 通常是插件 id：每个插件写入自己的托管块，后应用的插件不会覆盖之前的配置。
 * dryRun 时只校验并返回计划，不修改任何文件或注册表。
 */
export async function applyEnvChanges(options: {
  changes: EnvChange[]
  platform: AppPlatform
  blockId?: string
  dryRun?: boolean
}): Promise<ApplyEnvChangesResult> {
  if (options.blockId !== undefined && !isValidManagedBlockId(options.blockId)) {
    throw new Error(`Invalid managed block id: ${options.blockId}`)
  }

  const scopedChanges = options.changes.filter((change) => change.scope === 'user')
  for (const change of scopedChanges) {
    assertValidChange(change, options.platform)
  }

  const grouped = new Map<string, EnvChange[]>()
  if (options.platform !== 'win32') {
    for (const change of scopedChanges) {
      const targets = change.target ? [change.target] : DEFAULT_DARWIN_WRITE_TARGETS
      for (const target of new Set(targets.map(mapProfileTarget))) {
        const bucket = grouped.get(target) ?? []
        bucket.push(change)
        grouped.set(target, bucket)
      }
    }
  }

  if (options.dryRun) {
    return {
      executionMode: 'dry_run',
      applied: [],
      skipped: [],
      planned: scopedChanges,
      plannedTargets: options.platform === 'win32' ? [] : [...grouped.keys()],
    }
  }

  if (options.platform === 'win32') {
    return applyWindowsEnvChanges(scopedChanges)
  }

  // 同一个变更可能写入多个配置文件，只要有一个文件发生变化就算已应用。
  const appliedChanges = new Set<EnvChange>()

  for (const [target, changes] of grouped.entries()) {
    const block = buildManagedBlock(changes, options.blockId)
    if (await writeShellProfile(target, block, options.blockId)) {
      changes.forEach((change) => appliedChanges.add(change))
    }
  }

  return {
    executionMode: 'real_run',
    applied: scopedChanges.filter((change) => appliedChanges.has(change)),
    skipped: scopedChanges.filter((change) => !appliedChanges.has(change)),
  }
}
