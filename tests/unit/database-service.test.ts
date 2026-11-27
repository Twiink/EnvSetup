/**
 * 验证数据库初始化边界：端口范围、端口占用检测和非空目录保护。
 *
 * 不启动真实数据库，重点确认错误路径不会结束外部进程或覆盖用户文件。
 */
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertDatabasePortAvailable,
  databaseServicePaths,
  provisionDatabaseService,
} from '../../src/main/core/databaseService'

describe('database setup boundaries', () => {
  it('rejects fractional or privileged ports before spawning', () => {
    for (const port of [0, 3306.5, 65536])
      expect(() =>
        databaseServicePaths({ platform: 'darwin', dataDir: '/tmp/data', port }, 'mysql'),
      ).toThrow('integer')
  })
  it('detects an occupied localhost port without stopping its owner', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address() as { port: number }
    try {
      await expect(assertDatabasePortAvailable(address.port)).rejects.toThrow('already in use')
      expect(server.listening).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
  it('preserves an existing unrecognized data directory', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'envsetup-database-preserve-'))
    await writeFile(join(dataDir, 'valuable.sql'), 'keep me')
    try {
      await expect(
        provisionDatabaseService({
          tool: 'mysql',
          dataDir,
          port: 3306,
          serverPath: '/missing/mysqld',
          clientPath: '/missing/mysql',
        }),
      ).rejects.toThrow('not empty')
      expect(await readFile(join(dataDir, 'valuable.sql'), 'utf8')).toBe('keep me')
    } finally {
      await rm(dataDir, { recursive: true })
    }
  })
})
