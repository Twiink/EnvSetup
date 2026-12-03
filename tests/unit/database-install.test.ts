/**
 * 数据库插件与数据库服务层之间适配器的单元测试。
 *
 * 文件系统通过 `access` mock 模拟，这样 Windows/macOS 两种路径布局都能在任意
 * 宿主上验证；服务层与命令执行全部 mock，只关注包管理器/直装的二进制定位、
 * dry-run 短路以及自启开关的传递。
 */
import { win32 } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installDatabaseService } from '../../src/main/core/databaseInstall'
import { execFileAsync } from '../../src/main/core/exec'
import {
  provisionDatabaseService,
  setDatabaseAutostart,
  type DatabaseService,
} from '../../src/main/core/databaseService'

const accessMock = vi.hoisted(() => vi.fn<(path: string) => Promise<void>>())
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, access: accessMock }
})
vi.mock('../../src/main/core/exec', () => ({ execFileAsync: vi.fn() }))
vi.mock('../../src/main/core/databaseService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/core/databaseService')>()),
  provisionDatabaseService: vi.fn(),
  setDatabaseAutostart: vi.fn(),
}))

const service: DatabaseService = {
  tool: 'redis',
  dataDir: '/Users/demo/Redis',
  port: 6379,
  serverPath: '/opt/redis/src/redis-server',
  clientPath: '/opt/redis/src/redis-cli',
  configPath: '/Users/demo/Redis/redis.conf',
}
const originalPlatform = process.platform
const macStandalone = '/Users/demo/tools'
const macBinDir = '/Users/demo/tools/redis/src'
// 统一按 `/` 比较路径，让两种目标平台的模拟文件系统不依赖测试宿主。
const normalize = (path: string): string => path.replace(/\\+/g, '/')
let existingFiles = new Set<string>()

/** 让指定二进制“存在”，其余路径按 ENOENT 拒绝。 */
function existingBinaries(root: string, names: string[]): void {
  existingFiles = new Set(names.map((name) => normalize(`${root}/${name}`)))
}

beforeEach(() => {
  vi.resetAllMocks()
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  existingFiles = new Set()
  accessMock.mockImplementation(async (path) => {
    if (existingFiles.has(normalize(path))) return
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
  })
  vi.mocked(provisionDatabaseService).mockResolvedValue(service)
  vi.mocked(setDatabaseAutostart).mockResolvedValue(undefined)
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform })
})

describe('installDatabaseService', () => {
  it('locates the Linux apt MySQL server in sbin and its client in bin', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    vi.mocked(execFileAsync).mockResolvedValue({
      stdout: 'ENVSETUP_PACKAGE\t8.0.43-0ubuntu0.22.04.1\t/usr\n',
      stderr: '',
    })
    existingFiles = new Set(['/usr/sbin/mysqld', '/usr/bin/mysql'])
    await installDatabaseService(
      {
        platform: 'linux',
        mysqlManager: 'package',
        installRootDir: '/usr',
        dataDir: '/home/demo/mysql',
        port: 13306,
        autoStart: false,
      },
      'mysql',
    )
    expect(provisionDatabaseService).toHaveBeenCalledWith(
      expect.objectContaining({
        serverPath: '/usr/sbin/mysqld',
        clientPath: '/usr/bin/mysql',
        mysqlFilesDir: '/home/demo/mysql/files',
      }),
    )
  })
  it('skips provisioning during dry-run or without a data directory', async () => {
    await expect(
      installDatabaseService(
        {
          platform: 'darwin',
          dryRun: true,
          redisManager: 'redis',
          installRootDir: macStandalone,
          dataDir: '/Users/demo/Redis',
          port: 6379,
        },
        'redis',
      ),
    ).resolves.toBeUndefined()
    await expect(
      installDatabaseService({ platform: 'darwin', redisManager: 'redis' }, 'redis'),
    ).resolves.toBeUndefined()
    expect(provisionDatabaseService).not.toHaveBeenCalled()
    expect(execFileAsync).not.toHaveBeenCalled()
  })

  it('uses the standalone redis src directory on macOS', async () => {
    existingBinaries(macBinDir, ['redis-server', 'redis-cli'])
    await installDatabaseService(
      {
        platform: 'darwin',
        redisManager: 'redis',
        installRootDir: macStandalone,
        dataDir: '/Users/demo/Redis',
        port: 6379,
        autoStart: true,
      },
      'redis',
    )
    expect(provisionDatabaseService).toHaveBeenCalledWith({
      tool: 'redis',
      dataDir: '/Users/demo/Redis',
      port: 6379,
      serverPath: `${macBinDir}/redis-server`,
      clientPath: `${macBinDir}/redis-cli`,
      signal: undefined,
    })
    expect(setDatabaseAutostart).toHaveBeenCalledWith(service, true)
  })

  it('resolves the Homebrew prefix instead of trusting installRootDir for packages', async () => {
    const prefix = '/opt/homebrew/opt/redis'
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: `${prefix}\n`, stderr: '' })
    existingBinaries(`${prefix}/bin`, ['redis-server', 'redis-cli'])

    await installDatabaseService(
      {
        platform: 'darwin',
        redisManager: 'package',
        installRootDir: '/opt/ignored',
        dataDir: '/Users/demo/Redis',
        port: 6379,
      },
      'redis',
    )

    const [command, args] = vi.mocked(execFileAsync).mock.calls[0]!
    expect(command).toBe('/bin/sh')
    expect(args[0]).toBe('-c')
    expect(args[1]).toContain(`--prefix 'redis'`)
    expect(provisionDatabaseService).toHaveBeenCalledWith(
      expect.objectContaining({
        serverPath: `${prefix}/bin/redis-server`,
        clientPath: `${prefix}/bin/redis-cli`,
      }),
    )
    expect(setDatabaseAutostart).toHaveBeenCalledWith(service, false)
  })

  it('derives the versioned mysql formula from the selected version', async () => {
    vi.mocked(execFileAsync).mockResolvedValue({
      stdout: '/opt/homebrew/opt/mysql@8.4\n',
      stderr: '',
    })
    existingBinaries('/opt/homebrew/opt/mysql@8.4/bin', ['mysqld', 'mysql'])
    await installDatabaseService(
      {
        platform: 'darwin',
        mysqlManager: 'package',
        mysqlVersion: '8.4.8',
        installRootDir: '/opt/ignored',
        dataDir: '/Users/demo/MySQL',
        port: 3306,
      },
      'mysql',
    )
    expect(vi.mocked(execFileAsync).mock.calls[0]?.[1][1]).toContain(`--prefix 'mysql@8.4'`)
  })

  it('queries scoop prefix through powershell and keeps the package directory itself on Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    const prefix = 'C:/scoop/apps/redis/current'
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: `${prefix}\r\n`, stderr: '' })
    existingBinaries(prefix, ['redis-server.exe', 'redis-cli.exe'])
    await installDatabaseService(
      {
        platform: 'win32',
        redisManager: 'package',
        installRootDir: 'C:/ignored',
        dataDir: 'C:/Users/demo/Redis',
        port: 6379,
      },
      'redis',
    )
    const [command, args] = vi.mocked(execFileAsync).mock.calls[0]!
    expect(command).toBe('powershell')
    expect(args.join(' ')).toContain('& $scoop prefix redis')
    expect(provisionDatabaseService).toHaveBeenCalledWith(
      expect.objectContaining({
        serverPath: win32.join(prefix, 'redis-server.exe'),
        clientPath: win32.join(prefix, 'redis-cli.exe'),
      }),
    )
  })

  it('prefers memurai binaries and falls back to redis on Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    const binDir = win32.join('C:/dev', 'redis')
    existingBinaries(binDir, ['redis-server.exe', 'redis-cli.exe'])

    const input = {
      platform: 'win32',
      redisManager: 'redis',
      installRootDir: 'C:/dev',
      dataDir: 'C:/Users/demo/Redis',
      port: 6379,
    } as const
    await installDatabaseService(input, 'redis')
    expect(provisionDatabaseService).toHaveBeenCalledWith(
      expect.objectContaining({
        serverPath: win32.join(binDir, 'redis-server.exe'),
        clientPath: win32.join(binDir, 'redis-cli.exe'),
      }),
    )

    vi.mocked(provisionDatabaseService).mockClear()
    existingBinaries(binDir, ['memurai.exe', 'memurai-cli.exe'])
    await installDatabaseService(input, 'redis')
    expect(provisionDatabaseService).toHaveBeenCalledWith(
      expect.objectContaining({
        serverPath: win32.join(binDir, 'memurai.exe'),
        clientPath: win32.join(binDir, 'memurai-cli.exe'),
      }),
    )
  })

  it('rejects multi-line or relative output from package managers instead of executing it', async () => {
    vi.mocked(execFileAsync).mockResolvedValue({
      stdout: 'warning: brew is outdated\n/opt/homebrew\n',
      stderr: '',
    })
    await expect(
      installDatabaseService(
        {
          platform: 'darwin',
          redisManager: 'package',
          installRootDir: '/opt',
          dataDir: '/Users/demo/Redis',
          port: 6379,
        },
        'redis',
      ),
    ).rejects.toThrow('invalid database path')
    expect(provisionDatabaseService).not.toHaveBeenCalled()
  })

  it('fails clearly when the server binary is missing', async () => {
    await expect(
      installDatabaseService(
        {
          platform: 'darwin',
          redisManager: 'redis',
          installRootDir: macStandalone,
          dataDir: '/Users/demo/Redis',
          port: 6379,
        },
        'redis',
      ),
    ).rejects.toThrow(`Database binary not found in ${macBinDir}`)
    expect(provisionDatabaseService).not.toHaveBeenCalled()
  })
})
