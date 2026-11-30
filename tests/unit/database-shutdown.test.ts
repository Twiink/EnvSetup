import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stopDatabaseService, type DatabaseService } from '../../src/main/core/databaseService'
import { execFileAsync } from '../../src/main/core/exec'

vi.mock('../../src/main/core/exec', () => ({ execFileAsync: vi.fn() }))
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => undefined) }))

const originalPlatform = process.platform
const nativePid = 31001
const compatibilityPid = 12001
let dataDir: string
let service: DatabaseService

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'envsetup-shutdown-'))
  await mkdir(join(dataDir, 'data'))
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
  service = {
    tool: 'redis',
    dataDir,
    serverPath: join(dataDir, 'redis-server.exe'),
    clientPath: join(dataDir, 'redis-cli.exe'),
    configPath: join(dataDir, 'redis.conf'),
    port,
    pid: nativePid,
    running: true,
  }
  await writeFile(join(dataDir, '.envsetup-service.json'), JSON.stringify(service))
  await writeFile(join(dataDir, 'redis.pid'), String(compatibilityPid))
  vi.mocked(execFileAsync).mockImplementation(async (_file, args) => {
    if (args.includes('PING')) return { stdout: 'PONG\n', stderr: '' }
    if (args.includes('CONFIG')) return { stdout: `dir\n${join(dataDir, 'data')}\n`, stderr: '' }
    if (args.includes('SHUTDOWN')) return { stdout: '', stderr: '' }
    throw new Error('Unexpected database command')
  })
})

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform })
  vi.restoreAllMocks()
  vi.mocked(execFileAsync).mockReset()
  await rm(dataDir, { recursive: true, force: true })
})

describe('database shutdown process identity', () => {
  it.each([
    { platform: 'win32', stoppedPid: nativePid, unrelatedPid: compatibilityPid },
    { platform: 'darwin', stoppedPid: compatibilityPid, unrelatedPid: nativePid },
  ])(
    'waits for the correct PID namespace on $platform',
    async ({ platform, stoppedPid, unrelatedPid }) => {
      Object.defineProperty(process, 'platform', { value: platform })
      const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
        if (pid === unrelatedPid) return true
        throw Object.assign(new Error('process exited'), { code: 'ESRCH' })
      })

      await expect(stopDatabaseService(service)).resolves.toBe(true)
      expect(kill).toHaveBeenCalledWith(stoppedPid, 0)
      expect(kill).not.toHaveBeenCalledWith(unrelatedPid, 0)
      expect(
        JSON.parse(await readFile(join(dataDir, '.envsetup-service.json'), 'utf8')).running,
      ).toBe(false)
      expect(
        vi.mocked(execFileAsync).mock.calls.some(([, args]) => args.includes('SHUTDOWN')),
      ).toBe(true)
    },
  )

  it('preserves files when the native Windows process is still running after releasing its port', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    vi.spyOn(process, 'kill').mockImplementation(() => true)
    await expect(stopDatabaseService(service)).rejects.toThrow('Database shutdown timed out')
    expect(
      JSON.parse(await readFile(join(dataDir, '.envsetup-service.json'), 'utf8')).running,
    ).toBe(true)
  })
})
