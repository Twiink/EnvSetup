/**
 * 把插件规划的环境变更持久化到当前用户环境。
 *
 * macOS 写入 zsh/bash 登录配置文件中的托管块；Windows 直接写 HKCU\Environment
 * 注册表并广播 WM_SETTINGCHANGE。选择注册表而不是 `setx`，是为了避免 PATH
 * 被整体覆盖、1024 字符截断以及 `%USERPROFILE%` 等变量被提前展开。
 *
 * 所有写入都先做结构校验；dry-run 只返回计划，不触碰文件或注册表。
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

/** 去除空白项和重复值，同时保留首次出现的顺序，供界面稳定展示。 */
function dedupe(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))]
}

/** 统计不同类型的变更及目标配置文件，供确认对话框展示。 */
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

/** 将 `~/...` 展开到用户主目录；拒绝相对路径，避免依赖不确定的工作目录。 */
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

/** shell 与注册表都要求变量名符合 POSIX 标识符形式。 */
function assertValidEnvKey(key: string): void {
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid environment variable key: ${key}`)
  }
}

/**
 * 校验单条环境变更。
 *
 * profile 片段允许包含多行，但不能包含 EnvSetup 自己的块标记，否则嵌套块会
 * 破坏 upsert/remove 的边界。普通 env/path 必须是单行；PATH 只能通过
 * `kind: 'path'` 写入，以保证现有条目不被覆盖。
 */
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

/** 判断 profile 是否存在；仅用于决定是否需要补充登录 shell 兼容片段。 */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/** 只有文件不存在才当作空文件；权限等其他错误必须向上抛出，避免覆盖用户的配置。 */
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

/**
 * 新建 `~/.bash_profile` 时保持原有登录配置继续生效。
 *
 * bash 登录 shell 只读取 `.bash_profile`、`.bash_login`、`.profile` 中第一个
 * 存在的文件；如果我们凭空创建 `.bash_profile`，原来的 `.profile` 会被忽略。
 */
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

/** 将一条变更转换为 shell 语句；PATH 追加在用户现有 PATH 之后。 */
function buildShellLine(change: EnvChange): string {
  if (change.kind === 'profile') {
    return change.value
  }

  if (change.kind === 'path') {
    return `export PATH="${escapeShellDoubleQuotedBody(change.value)}:$PATH"`
  }

  return `export ${change.key}="${escapeShellDoubleQuotedBody(change.value)}"`
}

/** 生成完整托管块；同一个块内的变更按插件给出的顺序逐行执行。 */
function buildManagedBlock(changes: EnvChange[], blockId?: string): string {
  const markers = buildManagedBlockMarkers(blockId)
  return [markers.start, ...changes.map(buildShellLine), markers.end].join('\n')
}

/**
 * 删除被新块完全覆盖的旧版无 id 托管块。
 *
 * 旧版本所有插件共用一个块；升级后每个插件使用独立 blockId。只有旧块正文
 * 全部出现在新块中时才删除，避免误删其他插件仍依赖的旧配置。
 */
function removeSupersededLegacyBlock(content: string, block: string): string {
  const blockLines = new Set(block.split('\n').map((line) => line.trim()))
  return removeMarkedBlocks(content, buildManagedBlockMarkers(), (bodyLines) =>
    bodyLines.every((line) => line.trim().length === 0 || blockLines.has(line.trim())),
  )
}

/**
 * 把托管块写入指定 profile。
 *
 * 返回是否实际写入：内容未变化时返回 false，避免无意义地更新 mtime。
 * 新建 `.bash_profile` 时先补上读取原 `.profile` 的前导行。
 */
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
    // 先清掉旧版公共块，再 upsert 当前插件的命名块；两步都是幂等的。
    base = removeSupersededLegacyBlock(base, block)
  }

  const next = upsertMarkedBlock(base, buildManagedBlockMarkers(blockId), block)
  if (next === existing) {
    // 内容完全一致时避免无意义的 mtime 变化，也便于把结果报告为“已存在”。
    return false
  }

  await writeFile(profilePath, next, 'utf8')
  return true
}

/** 按 Windows PATH 分隔符拆分，忽略空段和首尾空白。 */
function splitWindowsPathEntries(value: string): string[] {
  return value
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/** 对 PATH 条目做用于比较的归一化：去尾部斜杠并忽略大小写。 */
function normalizeWindowsPathEntry(entry: string): string {
  return entry.replace(/[\\/]+$/, '').toLowerCase()
}

/** 通过 base64 传值，绕过 PowerShell 的多层引号/变量展开规则。 */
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
    // 原值是 ExpandString 或新值包含 % 时保留可展开类型，避免破坏 %USERPROFILE%。
    '  $kind = [Microsoft.Win32.RegistryValueKind]::String',
    "  if ($value.Contains('%') -or (($target.GetValueNames() -contains $name) -and $target.GetValueKind($name) -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)) {",
    '    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString',
    '  }',
    '  $target.SetValue($name, $value, $kind)',
    '}',
    "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    'try {',
    ...variables.map(
      (change) =>
        `  Set-EnvSetupUserValue $key '${change.key}' ${encodePowerShellText(change.value)}`,
    ),
  ]

  if (pathEntries.length > 0) {
    // PATH 是把新增条目放在前面，再与注册表现有值去重合并；
    // 不读取进程 PATH，因为它可能来自当前终端而非用户持久值。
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
    '    Add-Type -Namespace EnvSetup -Name NativeMethods -MemberDefinition \'[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);\'',
    '  }',
    '  $result = [UIntPtr]::Zero',
    "  [void][EnvSetup.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)",
    '} catch {',
    "  Write-Warning ('Failed to broadcast the environment change: ' + $_.Exception.Message)",
    '}',
  )

  return lines.join('\n')
}

/**
 * 通过 PowerShell 执行 Windows 用户环境变量写入。
 *
 * profile 类型在 Windows 没有对应持久化位置，因此明确归入 skipped；
 * 其他变更一次性提交，避免 PATH 被多条命令分步覆盖。
 */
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

/**
 * 从 shell 内容中删除指定变量的赋值/export/unset 行。
 *
 * 只匹配变量名本身，不做宽松子串匹配；删除后清理空托管块，并用
 * removeShellLines 维护控制结构完整性。
 */
function removeEnvKeyFromShellContent(content: string, key: string): string {
  const pattern = new RegExp(`^\\s*(?:(?:export\\s+)?${key}=|(?:unset|export)\\s+${key}\\s*$)`)
  // 按逻辑行删除，if/then 等结构内部留下 `:`，避免配置出现语法错误。
  return removeEmptyEnvsetupBlocks(removeShellLines(content, (line) => pattern.test(line)))
}

/** 在已知 Unix profile 中清除变量；不存在或未变化的文件不会重写。 */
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

/** 将任意文本嵌入 PowerShell 单引号字面量。 */
function quotePowerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** 删除当前用户注册表中的变量；`$null` 值等价于移除。 */
async function clearWindowsEnvKey(key: string): Promise<void> {
  await execFileAsync('powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `[Environment]::SetEnvironmentVariable(${quotePowerShellString(key)}, $null, 'User')`,
  ])
}

/**
 * 清理回滚/环境清理阶段持久化的变量。
 *
 * 与 apply 使用相同的 key 校验；Unix 默认扫描全部已知 profile，
 * 即使变量不在当前应用的托管块内也能清除旧版本残留。
 */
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

export function buildWindowsRemoveEnvScript(changes: EnvChange[]): string {
  for (const change of changes) assertValidChange(change, 'win32')
  const payload = Buffer.from(
    JSON.stringify(changes.filter((change) => change.kind !== 'profile')),
  ).toString('base64')
  return [
    "$ErrorActionPreference = 'Stop'",
    `$changes = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
    "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    'try { foreach ($change in $changes) {',
    "  $raw = [string]$key.GetValue($change.key, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    "  if ($change.kind -eq 'path' -and $key.GetValueNames() -contains 'Path') {",
    "    $kind = $key.GetValueKind('Path')",
    "    $target = $change.value.Trim().TrimEnd([char[]]'\\/').ToLowerInvariant()",
    "    $entries = @($raw -split ';' | Where-Object { $_.Trim().TrimEnd([char[]]'\\/').ToLowerInvariant() -ne $target })",
    "    $key.SetValue('Path', ($entries -join ';'), $kind)",
    "  } elseif ($change.kind -eq 'env' -and $raw -eq $change.value) { $key.DeleteValue($change.key, $false) }",
    '} } finally { $key.Close() }',
    buildWindowsUserEnvScript([]),
  ].join('\n')
}

/** 只撤销这个工具的托管块和仍匹配安装值的变量，保留用户后续修改。 */
export async function removeManagedEnvironment(
  blockId: string,
  changes: EnvChange[],
  platform: AppPlatform,
): Promise<void> {
  for (const change of changes) assertValidChange(change, platform)
  if (platform !== 'win32') {
    for (const target of UNIX_PROFILE_FILE_NAMES.map((name) => join(homedir(), name))) {
      const previous = await readProfileFile(target)
      if (previous === undefined) continue
      const next = removeMarkedBlocks(previous, buildManagedBlockMarkers(blockId))
      if (next !== previous) await writeFile(target, next, 'utf8')
    }
  } else {
    const command = buildWindowsRemoveEnvScript(changes)
    await execFileAsync('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64'),
    ])
  }
  const separator = platform === 'win32' ? ';' : ':'
  for (const change of changes) {
    if (change.kind === 'env' && process.env[change.key] === change.value)
      delete process.env[change.key]
    if (change.kind === 'path')
      process.env.PATH = (process.env.PATH ?? '')
        .split(separator)
        .filter((entry) => entry !== change.value)
        .join(separator)
  }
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
    // 没有指定 target 的变更按插件默认写入 zsh 与 bash 登录配置；
    // 同一个 profile 的多条变更共享一个托管块，避免重复标记。
    for (const change of scopedChanges) {
      const targets = change.target
        ? [change.target]
        : options.platform === 'linux'
          ? ['~/.bashrc', '~/.profile', '~/.zshrc']
          : DEFAULT_DARWIN_WRITE_TARGETS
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
    // Windows 的 profile 变更没有意义，applyWindowsEnvChanges 会将其归入 skipped。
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
