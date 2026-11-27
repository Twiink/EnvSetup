import type { PluginExecutionInput, Primitive } from './contracts'
import { executePlatformCommand } from './elevation'

type PackageTool = 'git' | 'mysql' | 'redis' | 'maven'
export type InstalledPackage = { version: string; prefix: string }
export function packageFormula(tool: PackageTool, input: PluginExecutionInput): string {
  return tool === 'mysql' && input.platform === 'darwin'
    ? `mysql@${String(input.mysqlVersion ?? '8.4')
        .split('.')
        .slice(0, 2)
        .join('.')}`
    : tool
}
const sh = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
const ps = (value: string) => `'${value.replace(/'/g, "''")}'`

export async function inspectInstalledPackage(
  tool: PackageTool,
  input: PluginExecutionInput,
): Promise<InstalledPackage | undefined> {
  const formula = packageFormula(tool, input)
  const command =
    input.platform === 'darwin'
      ? `set -eu; BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for p in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$p" ]; then BREW_BIN="$p"; break; fi; done; fi; if [ -z "$BREW_BIN" ]; then printf 'ENVSETUP_PACKAGE_ABSENT\\n'; exit 0; fi; all_versions="$("$BREW_BIN" list --versions --formula)"; versions="$(printf '%s\\n' "$all_versions" | awk -v target=${sh(formula)} '$1 == target {print}')"; if [ -z "$versions" ]; then printf 'ENVSETUP_PACKAGE_ABSENT\\n'; else prefix="$("$BREW_BIN" --prefix ${sh(formula)})"; printf 'ENVSETUP_PACKAGE\\t%s\\t%s\\n' "$versions" "$prefix"; fi`
      : `$ErrorActionPreference='Stop'; $root = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $prefix = Join-Path $root ${ps(`apps\\${tool}\\current`)}; if (-not (Test-Path -LiteralPath $prefix)) { Write-Output 'ENVSETUP_PACKAGE_ABSENT' } else { $manifest = Get-Content -Raw -LiteralPath (Join-Path $prefix 'manifest.json') | ConvertFrom-Json; if (-not $manifest.version) { throw 'Cannot read installed package version' }; Write-Output ("ENVSETUP_PACKAGE" + [char]9 + $manifest.version + [char]9 + $prefix) }`
  const { stdout } = await executePlatformCommand(command, input.platform, {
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
  const version = rawVersion?.match(/\d+\.\d+(?:\.\d+)?(?:[_-]\d+)?/g)?.at(-1)
  if (!version || !prefix) throw new Error(`Invalid installed ${tool} package information.`)
  return { version, prefix }
}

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
  if (input.dryRun || !['package', 'homebrew', 'scoop'].includes(String(manager)))
    return { reuseExisting: false, rollbackCommands, context: {} }
  const installed = await inspectInstalledPackage(tool, input)
  const previous = input.previousInstallResult?.context
  const existedBefore =
    previous?.packageBaselineRecorded === true
      ? previous.packageExistedBefore === true
      : Boolean(installed)
  if (previous?.packageExistedBefore === true && !installed)
    throw new Error(
      `The pre-existing ${tool} package was removed outside this task. Refresh the environment before creating another installation task.`,
    )
  if (installed && input.platform === 'win32' && ['mysql', 'redis'].includes(tool)) {
    const requested = String(input[`${tool}Version`] ?? '')
    if (requested && installed.version !== requested)
      throw new Error(
        `Existing ${tool} ${installed.version} is preserved. Select that version or remove it explicitly before installing ${requested}.`,
      )
  }
  return {
    reuseExisting: Boolean(installed),
    rollbackCommands: existedBefore ? [] : rollbackCommands,
    context: {
      packageBaselineRecorded: true,
      packageExistedBefore: existedBefore,
      packageVersionBefore: previous?.packageVersionBefore ?? installed?.version ?? '',
      packagePrefixBefore: previous?.packagePrefixBefore ?? installed?.prefix ?? '',
      packageFormula: packageFormula(tool, input),
    },
  }
}
