import { realpath, stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { homedir } from 'node:os'
import type {
  AppPlatform,
  InstallTask,
  ManagedInstallation,
  TaskPluginSnapshot,
  EnvChange,
} from './contracts'
import { collectPluginInstallPaths } from './installTracking'
import { psQuote, shQuote, nativePythonCleanup } from './nativePython'
import { buildRemovePathCommand } from './elevation'
import { isCleanupAllowedPath } from './protectedPaths'
import { packageFormula } from './packageInstall'
import { linuxPackageCommand, linuxPackagePrefix, type LinuxPackageTool } from './linuxPackages'

const prefixOf = (plugin: TaskPluginSnapshot) => plugin.pluginId.replace(/-env$/, '')
export const managerOf = (plugin: TaskPluginSnapshot) =>
  String(plugin.params[`${prefixOf(plugin)}Manager`] ?? '')
export const versionOf = (plugin: TaskPluginSnapshot) =>
  String(
    plugin.health?.version ??
      plugin.verifyResult?.version ??
      plugin.lastResult?.version ??
      plugin.params[`${prefixOf(plugin)}Version`] ??
      '',
  )
const isPackage = (manager: string) => ['package', 'homebrew', 'scoop'].includes(manager)
const safeSegment = (value: string, platform: AppPlatform) =>
  platform === 'linux'
    ? value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    : value.replace(/[^a-zA-Z0-9._-]/g, '_')
export function installationPaths(plugin: TaskPluginSnapshot, platform: AppPlatform): string[] {
  const paths = plugin.lastResult?.paths ?? {}
  const manager = managerOf(plugin)
  const version = String(plugin.params[`${prefixOf(plugin)}Version`] ?? versionOf(plugin))
  const root = String(plugin.params.installRootDir ?? '')
  const path = platform === 'win32' ? win32 : posix
  if (manager === 'nvm')
    return [path.join(root, platform === 'win32' ? `v${version}` : `versions/node/v${version}`)]
  if (manager === 'sdkman')
    return [path.join(root, 'local', `java-${safeSegment(version, platform)}`)]
  if (manager === 'conda') return paths.condaEnvDir ? [paths.condaEnvDir] : []
  if (isPackage(manager)) {
    const recorded = paths.packagePrefix || plugin.context.packagePrefixBefore
    if (typeof recorded === 'string' && recorded) return [recorded]
    if (platform === 'linux') return [linuxPackagePrefix(prefixOf(plugin) as LinuxPackageTool)]
    if (platform !== 'win32') {
      const bin = plugin.lastResult?.envChanges.find(
        (change) => change.kind === 'path' && change.value.includes('/opt/'),
      )?.value
      return bin ? [bin.replace(/\/bin\/?$/, '')] : []
    }
    const scoop = process.env.SCOOP ?? win32.join(process.env.USERPROFILE ?? homedir(), 'scoop')
    return [win32.join(scoop, 'apps', prefixOf(plugin), 'current')]
  }
  return collectPluginInstallPaths(plugin.pluginId, plugin.params, platform)
}

export function collectInstallations(
  tasks: InstallTask[],
  platform: AppPlatform,
  active: Record<string, string>,
): ManagedInstallation[] {
  const entries = new Map<string, ManagedInstallation>()
  for (const task of [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    for (const plugin of task.plugins) {
      if (plugin.lastResult?.executionMode !== 'real_run') continue
      const paths = installationPaths(plugin, platform)
      const version = versionOf(plugin)
      const key = `${plugin.pluginId}:${paths.join('|')}:${isPackage(managerOf(plugin)) ? '' : version}`
      if (entries.has(key)) continue
      entries.set(key, {
        taskId: task.id,
        pluginId: plugin.pluginId,
        name: prefixOf(plugin),
        version,
        manager: managerOf(plugin),
        paths,
        params: plugin.params,
        health: plugin.health,
        canActivate:
          paths.length > 0 &&
          plugin.health?.status !== 'removed' &&
          !['mysql-env', 'redis-env'].includes(plugin.pluginId),
        active:
          active[plugin.pluginId] === task.id ||
          tasks.some(
            (source) =>
              source.id === active[plugin.pluginId] &&
              source.plugins.some(
                (record) =>
                  record.pluginId === plugin.pluginId &&
                  installationPaths(record, platform).join('|') === paths.join('|') &&
                  versionOf(record) === version,
              ),
          ),
      })
    }
  }
  return [...entries.values()]
}

/** 所有路径来自主进程保存的任务，参数版本只进入转义后的字面量。 */
export function activationCommands(plugin: TaskPluginSnapshot, platform: AppPlatform): string[] {
  const root = String(plugin.params.installRootDir)
  const version = String(plugin.params[`${prefixOf(plugin)}Version`] ?? versionOf(plugin))
  if (managerOf(plugin) === 'nvm') {
    return platform !== 'win32'
      ? [
          `export NVM_DIR=${shQuote(root)}; . ${shQuote(posix.join(root, 'nvm.sh'))}; nvm use ${shQuote(version)} && nvm alias default ${shQuote(version)}`,
        ]
      : [
          `$env:NVM_HOME=${psQuote(root)}; $env:NVM_SYMLINK=${psQuote(win32.join(root, 'node-current'))}; & ${psQuote(win32.join(root, 'nvm.exe'))} use ${psQuote(version)}; if ($LASTEXITCODE -ne 0) { throw 'Cannot activate Node version' }`,
        ]
  }
  if (managerOf(plugin) === 'sdkman') {
    const path = platform === 'win32' ? win32 : posix
    const target = path.join(root, 'local', `java-${safeSegment(version, platform)}`)
    const alias = `${version.split('.')[0].split('+')[0]}-local`
    return [alias, 'current'].map((name) => {
      const link = path.join(root, 'candidates', 'java', name)
      return platform !== 'win32'
        ? `test -d ${shQuote(target)}; if [ -e ${shQuote(link)} ] && [ ! -L ${shQuote(link)} ]; then echo 'SDKMAN candidate is not a managed link' >&2; exit 1; fi; ln -sfn ${shQuote(target)} ${shQuote(link)}`
        : `$ErrorActionPreference='Stop'; $link=${psQuote(link)}; if (Test-Path -LiteralPath $link) { if (-not (Get-Item -LiteralPath $link).LinkType) { throw 'SDKMAN candidate is not a managed link' }; Remove-Item -LiteralPath $link -Force }; New-Item -ItemType Junction -Path $link -Target ${psQuote(target)} | Out-Null`
    })
  }
  return []
}

export function activationTrackedPaths(
  plugin: TaskPluginSnapshot,
  platform: AppPlatform,
): string[] {
  const path = platform === 'win32' ? win32 : posix
  const root = String(plugin.params.installRootDir)
  if (managerOf(plugin) === 'nvm')
    return platform !== 'win32'
      ? [path.join(root, 'alias/default')]
      : [path.join(root, 'node-current'), path.join(root, 'settings.txt')]
  if (managerOf(plugin) === 'sdkman') {
    const version = String(plugin.params.javaVersion)
    return [
      path.join(root, 'candidates/java/current'),
      path.join(root, `candidates/java/${version.split('.')[0].split('+')[0]}-local`),
    ]
  }
  return []
}
export function activationEnvironment(
  plugin: TaskPluginSnapshot,
  platform: AppPlatform,
): EnvChange[] {
  const changes = [...(plugin.lastResult?.envChanges ?? [])]
  const path = platform === 'win32' ? win32 : posix
  const target = installationPaths(plugin, platform)[0]
  if (managerOf(plugin) === 'sdkman')
    return [
      {
        kind: 'env',
        key: 'JAVA_HOME',
        value: target,
        scope: 'user',
        description: 'Use the selected JDK.',
      },
      {
        kind: 'path',
        key: 'PATH',
        value: path.join(target, 'bin'),
        scope: 'user',
        description: 'Use the selected JDK commands.',
      },
    ]
  if (managerOf(plugin) === 'nvm' && platform !== 'win32')
    changes.push({
      kind: 'path',
      key: 'PATH',
      value: path.join(target, 'bin'),
      scope: 'user',
      description: 'Use the selected Node version.',
    })
  return changes
}

export async function uninstallPlan(
  plugin: TaskPluginSnapshot,
  platform: AppPlatform,
  removeData: boolean,
) {
  const manager = managerOf(plugin)
  const packageManaged = isPackage(manager)
  // apt owns the binaries. Only application-managed data belongs in the snapshot.
  const targets = platform === 'linux' && packageManaged ? [] : installationPaths(plugin, platform)
  const root = String(plugin.params.installRootDir ?? '')
  const version = String(plugin.params[`${prefixOf(plugin)}Version`] ?? versionOf(plugin))
  const path = platform === 'win32' ? win32 : posix
  const commands: string[] = []
  const metadataPaths: string[] = []
  if (packageManaged) {
    // 显式卸载只调用所选包的官方命令，保留共享管理器。
    commands.push(packageActionCommand(plugin, platform, 'uninstall'))
  } else if (manager === 'nvm') {
    if (platform !== 'win32') metadataPaths.push(path.join(root, 'alias', 'default'))
    else metadataPaths.push(path.join(root, 'node-current'), path.join(root, 'settings.txt'))
    commands.push(
      platform !== 'win32'
        ? `export NVM_DIR=${shQuote(root)}; . ${shQuote(path.join(root, 'nvm.sh'))}; if [ "$(nvm version default)" = ${shQuote(`v${version}`)} ]; then nvm unalias default; fi; nvm deactivate; nvm uninstall ${shQuote(version)}`
        : `$nvm=${psQuote(path.join(root, 'nvm.exe'))}; $current=(& $nvm current | Out-String).Trim(); if ($current -eq ${psQuote(version)} -or $current -eq ${psQuote(`v${version}`)}) { & $nvm off; if ($LASTEXITCODE -ne 0) { throw 'Cannot deactivate the current Node version' } }; & $nvm uninstall ${psQuote(version)}; if ($LASTEXITCODE -ne 0) { throw 'Node uninstall failed' }`,
    )
  } else if (manager === 'conda' && targets[0] !== root) {
    commands.push(
      platform !== 'win32'
        ? `${shQuote(path.join(root, 'bin/conda'))} env remove -y --prefix ${shQuote(targets[0])}`
        : `& ${psQuote(path.join(root, 'Scripts/conda.exe'))} env remove -y --prefix ${psQuote(targets[0])}; if ($LASTEXITCODE -ne 0) { throw 'Conda environment removal failed' }`,
    )
  } else if (plugin.pluginId === 'python-env' && manager !== 'conda' && platform !== 'linux') {
    const native = await nativePythonCleanup(targets[0])
    if (!native)
      throw new Error(
        'Python 卸载登记不可用，无法安全卸载 / Python uninstall metadata is unavailable.',
      )
    commands.push(...native.commands)
    targets.push(...native.links)
  }
  if (manager === 'sdkman') {
    const candidateRoot = path.join(root, 'candidates', 'java')
    const alias = `${version.split('.')[0].split('+')[0]}-local`
    // 清除指向所选 JDK 的候选链接；绝不递归删除管理器根。
    for (const name of [alias, 'current']) {
      const link = path.join(candidateRoot, name)
      metadataPaths.push(link)
      if (
        (await realpath(link).catch(() => undefined)) ===
        (await realpath(targets[0]).catch(() => 'missing'))
      )
        commands.push(
          platform !== 'win32'
            ? `rm -f ${shQuote(link)}`
            : `Remove-Item -LiteralPath ${psQuote(link)} -Force`,
        )
    }
  }
  const dataDir = plugin.params.dataDir
  if (removeData && typeof dataDir === 'string') targets.push(dataDir)
  const removePaths = packageManaged
    ? removeData && typeof dataDir === 'string'
      ? [dataDir]
      : []
    : [...new Set(targets)]
  for (const target of removePaths) {
    if (!isCleanupAllowedPath(target))
      throw new Error(`拒绝删除受保护目录 / Protected directory: ${target}`)
    // Conda/nvm 命令已负责删除其版本目录，后续命令幂等清理残留。
    commands.push(buildRemovePathCommand(target, platform))
  }
  return {
    commands,
    trackedPaths: [
      ...new Set([...targets, ...metadataPaths, ...(typeof dataDir === 'string' ? [dataDir] : [])]),
    ].filter((target) => isCleanupAllowedPath(target)),
    removePaths,
  }
}

export function packageActionCommand(
  plugin: TaskPluginSnapshot,
  platform: AppPlatform,
  action: 'upgrade' | 'uninstall',
) {
  const tool = prefixOf(plugin)
  if (!['git', 'mysql', 'redis', 'maven'].includes(tool) || !isPackage(managerOf(plugin)))
    throw new Error('该安装不使用系统包管理器 / This installation does not use a package manager.')
  const formula = packageFormula(tool as 'git' | 'mysql' | 'redis' | 'maven', {
    ...plugin.params,
    platform,
  })
  if (platform === 'linux') return linuxPackageCommand(tool as LinuxPackageTool, action)
  return platform !== 'win32'
    ? `set -eu; BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for p in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$p" ]; then BREW_BIN="$p"; break; fi; done; fi; test -n "$BREW_BIN"; HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 "$BREW_BIN" ${action} --formula ${shQuote(formula)}`
    : `$ErrorActionPreference='Stop'; $root = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $scoop = Join-Path $root 'shims/scoop.ps1'; if (-not (Test-Path -LiteralPath $scoop)) { throw 'Scoop not found' }; & $scoop ${action === 'upgrade' ? 'update' : 'uninstall'} ${psQuote(tool)}; if ($LASTEXITCODE -ne 0) { throw 'Package ${action} failed' }`
}

export async function assertInstallationExists(plugin: TaskPluginSnapshot, platform: AppPlatform) {
  const paths = installationPaths(plugin, platform)
  if (!paths.length || !(await stat(paths[0]).catch(() => undefined))?.isDirectory())
    throw new Error('安装目录已不存在，请刷新环境 / Installation directory is missing.')
}
