/**
 * 验证数据库控制入口的输入校验、目录归属检查和同目录并发互斥。
 *
 * 服务层全部 mock，测试只关注“什么请求可以进入控制层”及 start/stop/restart
 * 的调用顺序。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { controlManagedDatabase, validateDatabaseTarget } from '../../src/main/core/databaseControl'
import {
  getDatabaseStatus,
  readDatabaseService,
  setDatabaseAutostart,
  startDatabaseService,
  stopDatabaseService,
  verifyDatabaseService,
} from '../../src/main/core/databaseService'

vi.mock('../../src/main/core/databaseService', () => ({
  getDatabaseStatus: vi.fn(),
  readDatabaseService: vi.fn(),
  setDatabaseAutostart: vi.fn(),
  startDatabaseService: vi.fn(),
  stopDatabaseService: vi.fn(),
  verifyDatabaseService: vi.fn(),
}))
const target = { tool: 'redis' as const, dataDir: '/Users/demo/Redis' }
const service = {
  ...target,
  port: 6379,
  serverPath: '/opt/redis/bin/redis-server',
  clientPath: '/opt/redis/bin/redis-cli',
  configPath: `${target.dataDir}/redis.conf`,
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('process', { ...process, platform: 'darwin' })
  vi.mocked(readDatabaseService).mockResolvedValue(service)
  vi.mocked(getDatabaseStatus).mockResolvedValue({ ...target, state: 'running', autoStart: false })
})
afterEach(() => vi.unstubAllGlobals())
describe('managed database controls', () => {
  it('rejects unknown tools and relative or invalid paths', () => {
    expect(() => validateDatabaseTarget({ tool: 'unknown', dataDir: '/data' })).toThrow('Invalid')
    expect(() => validateDatabaseTarget({ ...target, dataDir: 'relative' })).toThrow('Invalid')
    expect(() => validateDatabaseTarget({ ...target, dataDir: '/data\nother' })).toThrow('Invalid')
  })
  it('starts a stopped database and skips spawning an already running instance', async () => {
    vi.mocked(verifyDatabaseService)
      .mockRejectedValueOnce(new Error('stopped'))
      .mockResolvedValue([])
    await controlManagedDatabase({ ...target, action: 'start' })
    await controlManagedDatabase({ ...target, action: 'start' })
    expect(startDatabaseService).toHaveBeenCalledTimes(1)
  })
  it('waits for shutdown before restarting and can stop independently', async () => {
    vi.mocked(verifyDatabaseService).mockRejectedValue(new Error('stopped'))
    await controlManagedDatabase({ ...target, action: 'restart' })
    expect(stopDatabaseService).toHaveBeenCalledWith(service)
    expect(stopDatabaseService.mock.invocationCallOrder[0]).toBeLessThan(
      startDatabaseService.mock.invocationCallOrder[0],
    )
    await controlManagedDatabase({ ...target, action: 'stop' })
    expect(stopDatabaseService).toHaveBeenCalledTimes(2)
  })
  it('changes login startup without stopping the running database', async () => {
    await controlManagedDatabase({ ...target, action: 'enable_autostart' })
    await controlManagedDatabase({ ...target, action: 'disable_autostart' })
    expect(setDatabaseAutostart).toHaveBeenNthCalledWith(1, service, true)
    expect(setDatabaseAutostart).toHaveBeenNthCalledWith(2, service, false)
    expect(stopDatabaseService).not.toHaveBeenCalled()
  })
  it('preserves another database owner and serializes concurrent operations', async () => {
    vi.mocked(readDatabaseService).mockResolvedValueOnce({ ...service, tool: 'mysql' })
    await expect(controlManagedDatabase({ ...target, action: 'stop' })).rejects.toThrow(
      'No matching',
    )
    let release!: () => void
    vi.mocked(verifyDatabaseService).mockRejectedValue(new Error('stopped'))
    vi.mocked(startDatabaseService).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const operation = controlManagedDatabase({ ...target, action: 'start' })
    await vi.waitFor(() => expect(startDatabaseService).toHaveBeenCalled())
    await expect(controlManagedDatabase({ ...target, action: 'stop' })).rejects.toThrow(
      'already running',
    )
    release()
    await operation
  })
})
