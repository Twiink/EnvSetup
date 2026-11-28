/**
 * 验证 MySQL/Redis 登录自启文件的生成、路径转义和注册状态判断。
 *
 * home 目录被指向临时沙箱，系统命令通过 mock 记录，不触碰真实 LaunchAgent
 * 或启动目录。
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  databaseLaunchAgent,
  databaseStartupId,
  databaseStartupArguments,
  configureDatabaseAutostart,
  isDatabaseAutostartRegistered,
  windowsDatabaseStartupCommand,
} from '../../src/main/core/databaseAutostart'
import type { DatabaseService } from '../../src/main/core/databaseService'
import { execFileAsync } from '../../src/main/core/exec'

const sandbox = vi.hoisted(() => ({ home: '' }))
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  existsSync: vi.fn(() => false),
}))
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => sandbox.home,
}))
vi.mock('../../src/main/core/exec', () => ({ execFileAsync: vi.fn() }))
let root: string
let service: DatabaseService
beforeEach(async () => {
  vi.mocked(existsSync).mockReturnValue(false)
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
  it.each([
    ['cygwin1.dll', '/cygdrive/d/Redis data/redis.conf'],
    ['msys-2.0.dll', '/d/Redis data/redis.conf'],
  ])('converts Windows Redis config paths for %s', (dll, expected) => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    vi.mocked(existsSync).mockImplementation((path) => String(path).endsWith(dll))
    const windowsService = {
      ...service,
      configPath: 'D:/Redis data/redis.conf',
      serverPath: 'C:/scoop/apps/redis/current/redis-server.exe',
    }
    expect(databaseStartupArguments(windowsService)).toEqual([expected])
    expect(windowsDatabaseStartupCommand(windowsService, true)).toContain(expected)
  })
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
