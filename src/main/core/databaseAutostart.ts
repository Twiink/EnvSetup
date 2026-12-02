import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import type { DatabaseService } from './databaseService'
import { execFileAsync } from './exec'

/**
 * 数据库登录启动配置的生成与注册。
 *
 * macOS 使用当前用户的 LaunchAgent plist，Windows 使用当前用户登录计划任务；
 * Linux 使用用户级 systemd；各平台只启动本任务登记的数据目录和配置文件。启动 ID 由
 * 数据目录哈希生成，保证同一数据目录幂等、不同目录互不覆盖。
 */

/** 将任意路径安全嵌入 XML 文本节点和属性值。 */
const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** 将路径安全嵌入 PowerShell 单引号字符串。 */
const ps = (value: string) => `'${value.replace(/'/g, "''")}'`

/** 根据数据目录生成稳定且不暴露完整路径的启动项名称。 */
export function databaseStartupId(service: DatabaseService): string {
  return `com.envsetup.${service.tool}.${createHash('sha256')
    .update(process.platform === 'win32' ? service.dataDir.toLowerCase() : service.dataDir)
    .digest('hex')
    .slice(0, 16)}`
}

/** Redis 从数据目录启动并使用相对配置路径，兼容原生、MSYS2 和 Cygwin 版本。 */
export function databaseStartupArguments(service: DatabaseService): string[] {
  if (service.tool === 'mysql') return [`--defaults-file=${service.configPath}`]
  return [win32.basename(service.configPath)]
}

/**
 * 生成 macOS LaunchAgent plist。
 *
 * `RunAtLoad=true` 让用户登录后启动，`KeepAlive=false` 表示进程异常退出时
 * 不自动拉起，尊重用户在服务面板中的显式停止操作。
 */
export function databaseLaunchAgent(service: DatabaseService): string {
  const args = [service.serverPath, ...databaseStartupArguments(service)]
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${databaseStartupId(service)}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><false/>
<key>WorkingDirectory</key><string>${xml(service.dataDir)}</string>
<key>StandardOutPath</key><string>${xml(join(service.dataDir, 'startup.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(service.dataDir, 'startup.log'))}</string>
</dict></plist>\n`
}

/**
 * 生成 Windows 计划任务的注册/注销命令。
 *
 * 使用当前用户交互式令牌（Limited），因此数据库以普通权限运行；这与安装
 * 阶段是否需要管理员权限无关，避免长期驻留高权限进程。
 */
export function windowsDatabaseStartupCommand(service: DatabaseService, enabled: boolean): string {
  const name = ps(databaseStartupId(service))
  if (!enabled)
    return `$ErrorActionPreference='Stop'; $task = Get-ScheduledTask -TaskName ${name} -ErrorAction SilentlyContinue; if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }`
  const args = databaseStartupArguments(service)
    .map((arg) => `"${arg.replace(/"/g, '\\"')}"`)
    .join(' ')
  return [
    "$ErrorActionPreference='Stop'",
    '$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name',
    `$action = New-ScheduledTaskAction -Execute ${ps(service.serverPath)} -Argument ${ps(args)} -WorkingDirectory ${ps(service.dataDir)}`,
    '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
    '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
    '$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
    `Register-ScheduledTask -TaskName ${name} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`,
  ].join('; ')
}

/** systemd 字符串同时转义路径中的引号、换行、百分号与变量替换。 */
const systemdQuote = (value: string) =>
  `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`

export function databaseSystemdUnit(service: DatabaseService): string {
  return `[Unit]
Description=EnvSetup ${service.tool}

[Service]
Type=simple
WorkingDirectory=${systemdQuote(service.dataDir)}
ExecStart=${[service.serverPath, ...databaseStartupArguments(service)].map((value) => systemdQuote(value).replace(/\$/g, '$$$$')).join(' ')}
Restart=no

[Install]
WantedBy=default.target
`
}

function linuxUnitPath(service: DatabaseService): string {
  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'systemd',
    'user',
    `${databaseStartupId(service)}.service`,
  )
}

/**
 * 注册或撤销当前用户的数据库登录启动项。
 *
 * macOS 写 LaunchAgent plist，Windows 注册当前用户计划任务，Linux 写用户 systemd；其他平台仅在
 * 尝试开启时抛错，关闭操作可安全忽略。
 */
export async function configureDatabaseAutostart(
  service: DatabaseService,
  enabled: boolean,
): Promise<void> {
  if (process.platform === 'darwin') {
    const directory = join(homedir(), 'Library', 'LaunchAgents')
    const file = join(directory, `${databaseStartupId(service)}.plist`)
    if (enabled) {
      await mkdir(directory, { recursive: true })
      // 仅当前用户可读写，配置中可能包含数据目录和服务路径。
      await writeFile(file, databaseLaunchAgent(service), { mode: 0o600 })
    } else await rm(file, { force: true })
  } else if (process.platform === 'win32') {
    await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', windowsDatabaseStartupCommand(service, enabled)],
      { timeout: 30_000 },
    )
  } else if (process.platform === 'linux') {
    const file = linuxUnitPath(service)
    const name = `${databaseStartupId(service)}.service`
    if (!enabled) {
      try {
        await readFile(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      await execFileAsync('systemctl', ['--user', 'disable', name], { timeout: 30_000 })
      await rm(file, { force: true })
    } else {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, databaseSystemdUnit(service), { mode: 0o600 })
      await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 30_000 })
      // 不使用 --now：运行中的实例由服务面板管理，避免重复启动。
      await execFileAsync('systemctl', ['--user', 'enable', file], { timeout: 30_000 })
    }
    await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 30_000 })
  } else if (enabled)
    throw new Error('Database login startup supports macOS, Windows and Linux only.')
}

/** 比较磁盘上的自启配置与当前服务参数是否一致；文件缺失视为未注册。 */
export async function isDatabaseAutostartRegistered(service: DatabaseService): Promise<boolean> {
  if (process.platform === 'linux') {
    try {
      if ((await readFile(linuxUnitPath(service), 'utf8')) !== databaseSystemdUnit(service))
        return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    try {
      const { stdout } = await execFileAsync(
        'systemctl',
        ['--user', 'is-enabled', `${databaseStartupId(service)}.service`],
        { timeout: 10_000 },
      )
      return stdout.trim() === 'enabled'
    } catch (error) {
      if ((error as { code?: number }).code === 1) return false
      throw error
    }
  }
  if (process.platform === 'darwin') {
    try {
      return (
        (await readFile(
          join(homedir(), 'Library', 'LaunchAgents', `${databaseStartupId(service)}.plist`),
          'utf8',
        )) === databaseLaunchAgent(service)
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference='Stop'; [bool](Get-ScheduledTask -TaskName ${ps(databaseStartupId(service))} -ErrorAction SilentlyContinue)`,
      ],
      { timeout: 10_000 },
    )
    return stdout.trim().toLowerCase() === 'true'
  }
  return false
}
