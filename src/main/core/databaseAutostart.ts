import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseService } from './databaseService'
import { execFileAsync } from './exec'

const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const ps = (value: string) => `'${value.replace(/'/g, "''")}'`

export function databaseStartupId(service: DatabaseService): string {
  return `com.envsetup.${service.tool}.${createHash('sha256')
    .update(process.platform === 'win32' ? service.dataDir.toLowerCase() : service.dataDir)
    .digest('hex')
    .slice(0, 16)}`
}

export function databaseStartupArguments(service: DatabaseService): string[] {
  return [service.tool === 'mysql' ? `--defaults-file=${service.configPath}` : service.configPath]
}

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

export async function configureDatabaseAutostart(
  service: DatabaseService,
  enabled: boolean,
): Promise<void> {
  if (process.platform === 'darwin') {
    const directory = join(homedir(), 'Library', 'LaunchAgents')
    const file = join(directory, `${databaseStartupId(service)}.plist`)
    if (enabled) {
      await mkdir(directory, { recursive: true })
      await writeFile(file, databaseLaunchAgent(service), { mode: 0o600 })
    } else await rm(file, { force: true })
  } else if (process.platform === 'win32') {
    await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', windowsDatabaseStartupCommand(service, enabled)],
      { timeout: 30_000 },
    )
  } else if (enabled) throw new Error('Database login startup supports macOS and Windows only.')
}

export async function isDatabaseAutostartRegistered(service: DatabaseService): Promise<boolean> {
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
