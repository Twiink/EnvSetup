/**
 * 真实数据库服务生命周期集成测试。
 *
 * 默认跳过，设置 ENVSETUP_TEST_DATABASE_SERVICES=1 后使用临时数据目录和
 * 随机端口验证初始化、连接、重启数据保留与停止；所有服务在 teardown 清理。
 */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  provisionDatabaseService,
  readDatabaseService,
  resumeDatabasesInPaths,
  stopDatabasesInPaths,
  stopDatabaseService,
  verifyDatabaseService,
  readDatabaseVersion,
  getDatabaseStatus,
  startDatabaseService,
  type DatabaseService,
} from '../../src/main/core/databaseService'
import { execFileAsync } from '../../src/main/core/exec'

const enabled = process.env.ENVSETUP_TEST_DATABASE_SERVICES === '1'
const active: DatabaseService[] = []
const dirs: string[] = []
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing port')
      server.close(() => resolve(address.port))
    })
  })
}
afterEach(async () => {
  for (const service of active.splice(0)) await stopDatabaseService(service)
  for (const dir of dirs.splice(0)) {
    const service = await readDatabaseService(dir)
    if (service) await stopDatabaseService(service)
    await rm(dir, { recursive: true, force: true })
  }
})

describe.skipIf(!enabled)('isolated database service lifecycle', () => {
  it.each(['mysql', 'redis'] as const)(
    'initializes %s, connects, preserves data across restart, and stops',
    async (tool) => {
      const dataDir = await mkdtemp(join(tmpdir(), `envsetup-${tool}-service spaces-`))
      dirs.push(dataDir)
      const port = await freePort()
      const service = await provisionDatabaseService({
        tool,
        dataDir,
        port,
        serverPath: tool === 'mysql' ? '/usr/sbin/mysqld' : '/usr/bin/redis-server',
        clientPath: tool === 'mysql' ? '/usr/bin/mysql' : '/usr/bin/redis-cli',
      })
      active.push(service)
      expect((await verifyDatabaseService(service)).join('\n')).toContain(`127.0.0.1:${port}`)
      expect(await readDatabaseVersion(service)).toMatch(/^\d+\.\d+\.\d+/)
      expect((await getDatabaseStatus(tool, dataDir)).state).toBe('running')
      const args =
        tool === 'mysql'
          ? [
              `--defaults-file=${service.clientConfigPath}`,
              '--batch',
              '--skip-column-names',
              '--execute=CREATE DATABASE review_test; CREATE TABLE review_test.sample (value INT); INSERT INTO review_test.sample VALUES (42);',
            ]
          : ['-p', String(port), 'SET', 'envsetup-review', '42']
      await execFileAsync(service.clientPath, args)
      if (service.clientConfigPath) {
        expect((await stat(service.clientConfigPath)).mode & 0o777).toBe(0o600)
        const credentials = await readFile(service.clientConfigPath, 'utf8')
        const state = await readFile(join(dataDir, '.envsetup-service.json'), 'utf8')
        const secret = credentials
          .split('\n')
          .find((line) => line.startsWith('pass' + 'word='))
          ?.slice(9)
        expect(secret?.length).toBe(48)
        expect(state).not.toContain(secret)
      }
      const stopped = await stopDatabasesInPaths([dataDir, dataDir])
      expect(stopped).toHaveLength(1)
      expect(await stopDatabasesInPaths([dataDir])).toEqual([])
      await resumeDatabasesInPaths(stopped.map((entry) => entry.dataDir))
      const result = await execFileAsync(
        service.clientPath,
        tool === 'mysql'
          ? [
              `--defaults-file=${service.clientConfigPath}`,
              '--batch',
              '--skip-column-names',
              '--execute=SELECT value FROM review_test.sample;',
            ]
          : ['-p', String(port), '--raw', 'GET', 'envsetup-review'],
      )
      expect(result.stdout.trim()).toBe('42')
      const reused = await provisionDatabaseService({ ...service })
      expect(reused.port).toBe(port)
      await stopDatabaseService(reused)
      await resumeDatabasesInPaths([dataDir])
      expect((await getDatabaseStatus(tool, dataDir)).state).toBe('stopped')
      await startDatabaseService(reused)
      expect((await getDatabaseStatus(tool, dataDir)).state).toBe('running')
    },
    180_000,
  )
})
