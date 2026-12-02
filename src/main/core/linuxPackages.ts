import { executePlatformCommand } from './elevation'
import type { PluginExecutionInput } from './contracts'

export type LinuxPackageTool = 'git' | 'mysql' | 'redis' | 'maven'

/** 首版 Linux 包管理器支持 Debian/Ubuntu；版本由发行版仓库决定。 */
export const LINUX_PACKAGES: Record<LinuxPackageTool, string> = {
  git: 'git',
  // core 包提供二进制，不注册发行版的全局 MySQL 服务与 AppArmor 数据目录策略。
  mysql: 'mysql-server-core-8.0',
  redis: 'redis-server',
  maven: 'maven',
}

export const linuxPackagePrefix = (tool: LinuxPackageTool) =>
  tool === 'maven' ? '/usr/share/maven' : '/usr'

const sh = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

export const LINUX_MYSQL_CLIENT_PACKAGE = 'mysql-client-core-8.0'

function aptCommand(
  packages: readonly string[],
  action: 'install' | 'upgrade' | 'uninstall',
): string {
  const operation = action === 'uninstall' ? 'remove' : 'install'
  const args = `--yes --no-install-recommends ${operation} ${action === 'upgrade' ? '--only-upgrade ' : action === 'install' ? '--no-upgrade ' : ''}${packages.map(sh).join(' ')}`
  const invoke = `env DEBIAN_FRONTEND=noninteractive apt-get ${args}`
  return `set -eu; command -v apt-get >/dev/null; if [ "$(id -u)" = 0 ]; then ${invoke}; elif [ "\${GITHUB_ACTIONS:-}" = true ]; then sudo -n ${invoke}; else pkexec ${invoke}; fi`
}

/** 每次只管理明确选中的包；不执行 autoremove、purge 或整机升级。 */
export function linuxPackageCommand(
  tool: LinuxPackageTool,
  action: 'install' | 'upgrade' | 'uninstall',
): string {
  const packages = [LINUX_PACKAGES[tool]]
  if (tool === 'mysql') packages.push(LINUX_MYSQL_CLIENT_PACKAGE)
  return aptCommand(packages, action)
}

/** 回滚只移除本任务新增的 MySQL 组件，保留安装前已有的 server/client。 */
export function linuxMysqlRollbackCommands(
  serverExisted: boolean,
  clientExisted: boolean,
): string[] {
  const packages = [
    ...(!serverExisted ? [LINUX_PACKAGES.mysql] : []),
    ...(!clientExisted ? [LINUX_MYSQL_CLIENT_PACKAGE] : []),
  ]
  return packages.length ? [aptCommand(packages, 'uninstall')] : []
}

export async function isLinuxMysqlClientInstalled(input: PluginExecutionInput): Promise<boolean> {
  const { stdout } = await executePlatformCommand(
    `dpkg-query -W -f='\${db:Status-Status}' ${sh(LINUX_MYSQL_CLIENT_PACKAGE)} 2>/dev/null || true`,
    'linux',
    { signal: input.signal, timeoutMs: 30_000 },
  )
  return stdout.trim() === 'installed'
}

export async function inspectLinuxPackage(tool: LinuxPackageTool, input: PluginExecutionInput) {
  const { stdout } = await executePlatformCommand(
    `set -eu; if status=$(dpkg-query -W -f='\${db:Status-Status}\t\${Version}' ${sh(LINUX_PACKAGES[tool])} 2>/dev/null); then case "$status" in installed*) printf 'ENVSETUP_PACKAGE\\t%s\\t%s\\n' "\${status#*$(printf '\\t')}" ${sh(linuxPackagePrefix(tool))};; *) printf 'ENVSETUP_PACKAGE_ABSENT\\n';; esac; else printf 'ENVSETUP_PACKAGE_ABSENT\\n'; fi`,
    'linux',
    { signal: input.signal, timeoutMs: 30_000 },
  )
  return stdout
}
