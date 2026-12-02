/**
 * 验证 MySQL/Redis 登录自启文件的生成、路径转义和注册状态判断。
 *
 * home 目录被指向临时沙箱，系统命令通过 mock 记录，不触碰真实 LaunchAgent
 * 或启动目录。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  databaseLaunchAgent,
  databaseSystemdUnit,
  databaseStartupId,
  databaseStartupArguments,
  configureDatabaseAutostart,
  isDatabaseAutostartRegistered,
  windowsDatabaseStartupCommand,
} from '../../src/main/core/databaseAutostart'
import type { DatabaseService } from '../../src/main/core/databaseService'
import { execFileAsync } from '../../src/main/core/exec'

const sandbox = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => sandbox.home,
}))
vi.mock('../../src/main/core/exec', () => ({ execFileAsync: vi.fn() }))
let root: string
let service: DatabaseService
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'envsetup-startup-'))
  sandbox.home = root
  service = {
    tool: 'redis',
    dataDir: join(root, 'Redis data & cache'),
    configPath: join(root, 'Redis data & cache', 'redis.conf'),
    serverPath: '/Users/demo/redis/bin/redis-server',
    clientPath: '/Users/demo/redis/bin/redis-cli',
    port: 16379,
  }
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  await rm(root, { recursive: true, force: true })
})

describe('database login startup adapters', () => {
  it('escapes literal systemd specifiers, variables, quotes and spaces in Linux paths', () => {
    const unit = databaseSystemdUnit({
      ...service,
      tool: 'mysql',
      dataDir: '/home/demo/MySQL $data %name',
      serverPath: '/home/demo/bin/$mysqld%"',
      configPath: '/home/demo/MySQL $data %name/my.cnf',
    })
    expect(unit).toContain('WorkingDirectory="/home/demo/MySQL $data %%name"')
    expect(unit).toContain('ExecStart="/home/demo/bin/$$mysqld%%\\""')
    expect(unit).toContain('"--defaults-file=/home/demo/MySQL $$data %%name/my.cnf"')
  })
  it('registers and removes a user systemd unit on Linux', async () => {
    vi.stubGlobal('process', {
      ...process,
      platform: 'linux',
      env: { ...process.env, XDG_CONFIG_HOME: join(root, '.config') },
    })
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'enabled\n', stderr: '' })
    await configureDatabaseAutostart(service, true)
    const file = join(root, '.config', 'systemd', 'user', `${databaseStartupId(service)}.service`)
    const content = await readFile(file, 'utf8')
    expect(content).toContain('WorkingDirectory=')
    expect(content).toContain('ExecStart=')
    expect(content).toContain('Restart=no')
    expect(execFileAsync).toHaveBeenCalledWith(
      'systemctl',
      ['--user', 'enable', file],
      expect.any(Object),
    )
    expect(await isDatabaseAutostartRegistered(service)).toBe(true)
    await configureDatabaseAutostart(service, false)
    expect(await isDatabaseAutostartRegistered(service)).toBe(false)
    expect(execFileAsync).toHaveBeenCalledWith(
      'systemctl',
      ['--user', 'disable', `${databaseStartupId(service)}.service`],
      expect.any(Object),
    )
  })
  it.each(['D:/Redis data/redis.conf', 'D:\\Redis data\\redis.conf'])(
    'starts Redis with a relative config from its data directory: %s',
    (configPath) => {
      vi.stubGlobal('process', { ...process, platform: 'win32' })
      const windowsService = {
        ...service,
        dataDir: 'D:/Redis data',
        configPath,
        serverPath: 'C:/scoop/apps/redis/current/redis-server.exe',
      }
      expect(databaseStartupArguments(windowsService)).toEqual(['redis.conf'])
      const command = windowsDatabaseStartupCommand(windowsService, true)
      expect(command).toContain("-WorkingDirectory 'D:/Redis data'")
      expect(command).toContain('redis.conf')
    },
  )
  it('registers and removes only its own LaunchAgent with correctly escaped paths', async () => {
    vi.stubGlobal('process', { ...process, platform: 'darwin' })
    await configureDatabaseAutostart(service, true)
    const path = join(root, 'Library', 'LaunchAgents', `${databaseStartupId(service)}.plist`)
    const plist = await readFile(path, 'utf8')
    expect(plist).toContain('Redis data &amp; cache')
    expect(plist).toContain('<key>RunAtLoad</key><true/>')
    expect(plist).toContain('<key>KeepAlive</key><false/>')
    expect(plist).toContain(service.serverPath)
    expect(await isDatabaseAutostartRegistered(service)).toBe(true)
    await configureDatabaseAutostart(service, false)
    expect(await isDatabaseAutostartRegistered(service)).toBe(false)
    expect(execFileAsync).not.toHaveBeenCalled()
  })
  it('keeps identifiers stable and separates custom data directories', () => {
    expect(databaseStartupId(service)).toBe(databaseStartupId({ ...service }))
    expect(databaseStartupId(service)).not.toBe(
      databaseStartupId({ ...service, dataDir: join(root, 'other') }),
    )
  })
  it('uses a current-user Windows logon task without a stored credential or runtime limit', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: '', stderr: '' })
    const command = windowsDatabaseStartupCommand(service, true)
    expect(command).toContain('-AtLogOn -User $user')
    expect(command).toContain('-LogonType Interactive -RunLevel Limited')
    expect(command).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)')
    expect(command).toContain('-MultipleInstances IgnoreNew')
    await configureDatabaseAutostart(service, true)
    expect(execFileAsync).toHaveBeenCalledWith(
      'powershell',
      ['-NoProfile', '-Command', command],
      expect.any(Object),
    )
    await configureDatabaseAutostart(service, false)
    expect(execFileAsync).toHaveBeenLastCalledWith(
      'powershell',
      ['-NoProfile', '-Command', expect.stringContaining('Unregister-ScheduledTask')],
      expect.any(Object),
    )
  })
  it('passes MySQL config as the first argument without exposing client credentials', () => {
    const agent = databaseLaunchAgent({
      ...service,
      tool: 'mysql',
      serverPath: '/usr/local/mysql/bin/mysqld',
      configPath: '/Users/demo/MySQL/my.cnf',
      clientConfigPath: '/private/credentials/client.cnf',
    })
    expect(agent).toContain('<string>--defaults-file=/Users/demo/MySQL/my.cnf</string>')
    expect(agent).not.toContain('/private/credentials')
  })
})
