import type { PluginExecutionInput, Primitive } from './contracts'
import { executePlatformCommand } from './elevation'
import {
  inspectLinuxPackage,
  isLinuxMysqlClientInstalled,
  linuxMysqlRollbackCommands,
  LINUX_PACKAGES,
} from './linuxPackages'

/**
 * Homebrew/Scoop/apt 包管理器的共享安装辅助。
 *
 * 包管理器流有一个与直装流不同的关键语义：包可能“安装前就已经存在”。
 * 初始安装需要记录基线，避免任务回滚时卸载属于用户的旧包；重试时则要
 * 沿用第一次记录的基线，并检测旧包在任务外被删除的情况。
 *
 * 管理器查询都通过官方 CLI 完成，不直接解析包目录结构；输出使用
 * 固定前缀 `ENVSETUP_PACKAGE`，避免把警告或本地化提示误当成结果。
 */

type PackageTool = 'git' | 'mysql' | 'redis' | 'maven'
/** 包管理器中已安装版本的查询结果。 */
export type InstalledPackage = { version: string; prefix: string }

/** MySQL 在 macOS 上使用按主次版本命名的公式，其余工具直接使用工具名。 */
export function packageFormula(tool: PackageTool, input: PluginExecutionInput): string {
  if (input.platform === 'linux') return LINUX_PACKAGES[tool]
  return tool === 'mysql' && input.platform === 'darwin'
    ? `mysql@${String(input.mysqlVersion ?? '8.4')
        .split('.')
        .slice(0, 2)
        .join('.')}`
    : tool
}
const sh = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
const ps = (value: string) => `'${value.replace(/'/g, "''")}'`

/**
 * 查询包管理器中是否已安装指定工具及其当前版本/前缀。
 *
 * - macOS 兼容 `brew` 不在 PATH、但存在于两个标准前缀的情况；
 * - Windows 优先 `$env:SCOOP`，否则使用用户目录下的默认 Scoop 根；
 * - 明确区分“未安装”和“查询结果不可解析”，后者禁止继续安装，避免基线丢失。
 */
export async function inspectInstalledPackage(
  tool: PackageTool,
  input: PluginExecutionInput,
): Promise<InstalledPackage | undefined> {
  const formula = packageFormula(tool, input)
  const command =
    input.platform === 'darwin'
      ? `set -eu; BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for p in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$p" ]; then BREW_BIN="$p"; break; fi; done; fi; if [ -z "$BREW_BIN" ]; then printf 'ENVSETUP_PACKAGE_ABSENT\\n'; exit 0; fi; all_versions="$("$BREW_BIN" list --versions --formula)"; versions="$(printf '%s\\n' "$all_versions" | awk -v target=${sh(formula)} '$1 == target {print}')"; if [ -z "$versions" ]; then printf 'ENVSETUP_PACKAGE_ABSENT\\n'; else prefix="$("$BREW_BIN" --prefix ${sh(formula)})"; printf 'ENVSETUP_PACKAGE\\t%s\\t%s\\n' "$versions" "$prefix"; fi`
      : `$ErrorActionPreference='Stop'; $root = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $prefix = Join-Path $root ${ps(`apps\\${tool}\\current`)}; if (-not (Test-Path -LiteralPath $prefix)) { Write-Output 'ENVSETUP_PACKAGE_ABSENT' } else { $manifestPath = @('scoop-manifest.json', 'manifest.json') | ForEach-Object { Join-Path $prefix $_ } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1; if (-not $manifestPath) { throw 'Cannot find installed package manifest' }; $manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json; if (-not $manifest.version) { throw 'Cannot read installed package version' }; Write-Output ("ENVSETUP_PACKAGE" + [char]9 + $manifest.version + [char]9 + $prefix) }`
  const { stdout } =
    input.platform === 'linux'
      ? { stdout: await inspectLinuxPackage(tool, input) }
      : await executePlatformCommand(command, input.platform, {
          signal: input.signal,
          timeoutMs: 30_000,
        })
  if (stdout.trim() === 'ENVSETUP_PACKAGE_ABSENT') return undefined
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith('ENVSETUP_PACKAGE\t'))
  if (!line)
    throw new Error(
      `Cannot determine whether ${tool} was already installed; installation has not started.`,
    )
  const [, rawVersion, prefix] = line.split('\t')
  const version =
    input.platform === 'linux'
      ? rawVersion?.replace(/^\d+:/, '').match(/^\d+\.\d+(?:\.\d+)?/)?.[0]
      : rawVersion?.match(/\d+\.\d+(?:\.\d+)?(?:[_-]\d+)?/g)?.at(-1)
  if (!version || !prefix) throw new Error(`Invalid installed ${tool} package information.`)
  return { version, prefix }
}

/**
 * 在包管理器安装前记录基线，并决定是否可以复用已有包。
 *
 * 已存在的包不会被本任务卸载；重试沿用首次基线，基线包被外部删除时
 * 明确失败，避免回滚操作指向错误版本。
 */
export async function preparePackageInstall(
  tool: PackageTool,
  input: PluginExecutionInput,
  rollbackCommands: string[],
): Promise<{
  reuseExisting: boolean
  rollbackCommands: string[]
  context: Record<string, Primitive>
}> {
  const manager = input[`${tool}Manager`]
  // 直装流和 dry-run 无需记录包管理器基线。
  if (input.dryRun || !['package', 'homebrew', 'scoop'].includes(String(manager)))
    return { reuseExisting: false, rollbackCommands, context: {} }
  const installed = await inspectInstalledPackage(tool, input)
  const previous = input.previousInstallResult?.context
  // 重试必须沿用首次任务的基线，不能把“本任务刚装的包”误当成用户原有包。
  const existedBefore =
    previous?.packageBaselineRecorded === true
      ? previous.packageExistedBefore === true
      : Boolean(installed)
  if (previous?.packageExistedBefore === true && !installed)
    // 基线包被任务外删除时，后续卸载/回滚会指向不存在的包；此时应让用户
    // 重新检测环境，而不是静默继续或把当前状态当成全新安装。
    throw new Error(
      `The pre-existing ${tool} package was removed outside this task. Refresh the environment before creating another installation task.`,
    )
  if (installed && input.platform === 'win32' && ['mysql', 'redis'].includes(tool)) {
    // Windows Scoop 的数据库包版本切换不可靠；若已安装版本与选择不一致，
    // 明确要求用户选择现有版本或先手动移除，避免覆盖式升级留下混合数据目录。
    const requested = String(input[`${tool}Version`] ?? '')
    if (requested && installed.version !== requested)
      throw new Error(
        `Existing ${tool} ${installed.version} is preserved. Select that version or remove it explicitly before installing ${requested}.`,
      )
  }
  const linuxMysql = input.platform === 'linux' && tool === 'mysql'
  const clientInstalled = linuxMysql ? await isLinuxMysqlClientInstalled(input) : false
  const clientExistedBefore =
    previous?.packageBaselineRecorded === true
      ? previous.packageClientExistedBefore === true
      : clientInstalled
  if (linuxMysql && clientExistedBefore && !clientInstalled)
    throw new Error(
      'The pre-existing MySQL client package was removed outside this task. Refresh the environment before creating another installation task.',
    )
  return {
    reuseExisting: Boolean(installed) && (!linuxMysql || clientInstalled),
    // 复用安装前已存在的包时，任务不得生成卸载命令，否则回滚会破坏用户环境。
    rollbackCommands: linuxMysql
      ? linuxMysqlRollbackCommands(existedBefore, clientExistedBefore)
      : existedBefore
        ? []
        : rollbackCommands,
    context: {
      // 记录完整基线供重试与回滚判断，取值在首次检查后不再变化。
      packageBaselineRecorded: true,
      packageExistedBefore: existedBefore,
      packageVersionBefore: previous?.packageVersionBefore ?? installed?.version ?? '',
      packagePrefixBefore: previous?.packagePrefixBefore ?? installed?.prefix ?? '',
      packageFormula: packageFormula(tool, input),
      ...(linuxMysql ? { packageClientExistedBefore: clientExistedBefore } : {}),
    },
  }
}
