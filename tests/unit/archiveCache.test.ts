/**
 * 归档解压缓存的单元测试。
 *
 * 解包命令全部 mock，用临时目录验证缓存键、manifest 失效、并发去重和
 * “临时目录 -> 正式目录”的原子替换；不依赖本机的 tar/ditto。
 */

import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ArchiveFormat = 'tar.gz' | 'zip'

type ExecFileMock = (
  file: string,
  args: readonly string[],
  callback: (error: Error | null, stdout?: string, stderr?: string) => void,
) => void
const execFileMock = vi.hoisted(() => vi.fn<ExecFileMock>())
vi.mock('node:child_process', () => ({ execFile: execFileMock }))

import { prepareExtractedArchive } from '../../src/main/core/archiveCache'

const originalPlatform = process.platform
let cacheDir: string
let archivePath: string
let extractionCounter = 0

it('extracts Linux zip archives with unzip instead of macOS ditto', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' })
  await prepareExtractedArchive({ ...options(), format: 'zip' })
  expect(execFileMock).toHaveBeenCalledWith(
    'unzip',
    ['-q', archivePath, '-d', expect.any(String)],
    expect.any(Function),
  )
})

/** 模拟系统解包工具：根据调用参数在目标目录写入文件。 */
function mockExtraction(writeFileFn: (destinationDir: string) => Promise<void>): void {
  execFileMock.mockImplementation((_file, args, callback) => {
    // tar/ditto 都把目标目录放在最后；promisify 通过回调完成，不能只返回 Promise。
    const destinationDir = String(args.at(-1))
    void writeFileFn(destinationDir).then(
      () => callback(null, '', ''),
      (error: Error) => callback(error),
    )
  })
}

const options = (): { archivePath: string; cacheDir: string; format: ArchiveFormat } => ({
  archivePath,
  cacheDir: join(cacheDir, 'cache'),
  format: 'tar.gz',
})

beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'envsetup-archive-cache-'))
  archivePath = join(cacheDir, 'node.tar.gz')
  await writeFile(archivePath, 'archive-content')
  extractionCounter += 1
  execFileMock.mockReset()
  mockExtraction(async (destinationDir) => {
    const root = join(destinationDir, `node-v20.${extractionCounter}`)
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(join(root, 'bin', 'node'), 'binary')
  })
})

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform })
  await rm(cacheDir, { recursive: true, force: true })
})

describe('prepareExtractedArchive', () => {
  it('extracts on cache miss and records a manifest with the single root directory', async () => {
    const result = await prepareExtractedArchive(options())

    expect(result.cacheHit).toBe(false)
    expect(result.extractedRootDir).toBe(
      join(result.extractionDir, `node-v20.${extractionCounter}`),
    )
    expect(execFileMock).toHaveBeenCalledOnce()
    expect(execFileMock.mock.calls[0]?.[0]).toBe('tar')
    expect(execFileMock.mock.calls[0]?.[1]).toEqual([
      '-xzf',
      archivePath,
      '-C',
      expect.stringContaining('.tmp-'),
    ])
    const manifest = JSON.parse(
      await readFile(join(result.extractionDir, '.extract-meta.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(manifest).toMatchObject({
      archivePath,
      format: 'tar.gz',
      singleRootName: `node-v20.${extractionCounter}`,
    })
    // 临时目录已被整体重命名为正式目录，缓存目录中不应残留 .tmp- 前缀目录。
    const entries = await readdir(join(cacheDir, 'cache'))
    expect(entries.filter((entry) => entry.startsWith('.tmp-'))).toEqual([])
  })

  it('reuses the cached tree when the archive is unchanged', async () => {
    await prepareExtractedArchive(options())
    const result = await prepareExtractedArchive(options())
    expect(result.cacheHit).toBe(true)
    expect(result.extractedRootDir).toBeTruthy()
    expect(execFileMock).toHaveBeenCalledTimes(1)
  })

  it('invalidates the cache when the archive mtime changes', async () => {
    await prepareExtractedArchive(options())
    const before = await stat(archivePath)
    await utimes(archivePath, before.atime, new Date(before.mtimeMs + 5000))
    const result = await prepareExtractedArchive(options())
    expect(result.cacheHit).toBe(false)
    expect(execFileMock).toHaveBeenCalledTimes(2)
  })

  it('invalidates the cache when the recorded root directory is deleted', async () => {
    const first = await prepareExtractedArchive(options())
    await rm(first.extractedRootDir!, { recursive: true, force: true })
    const second = await prepareExtractedArchive(options())
    expect(second.cacheHit).toBe(false)
    expect(execFileMock).toHaveBeenCalledTimes(2)
  })

  it('uses a different cache key per archive format', async () => {
    await prepareExtractedArchive(options())
    const zipResult = await prepareExtractedArchive({ ...options(), format: 'zip' })
    expect(zipResult.cacheHit).toBe(false)
    expect(execFileMock).toHaveBeenCalledTimes(2)
  })

  it('shares one extraction between concurrent requests for the same archive', async () => {
    const [first, second] = await Promise.all([
      prepareExtractedArchive(options()),
      prepareExtractedArchive(options()),
    ])
    expect(first.cacheHit).toBe(false)
    expect(second.cacheHit).toBe(false)
    expect(first.extractionDir).toBe(second.extractionDir)
    expect(execFileMock).toHaveBeenCalledOnce()
  })

  it('cleans the temporary directory when extraction fails and allows a retry', async () => {
    execFileMock.mockImplementationOnce((_file, _args, callback) => {
      callback(new Error('tar exploded'))
    })
    await expect(prepareExtractedArchive(options())).rejects.toThrow('tar exploded')
    const entries = await readdir(join(cacheDir, 'cache'))
    expect(entries.filter((entry) => entry.startsWith('.tmp-'))).toEqual([])

    const retried = await prepareExtractedArchive(options())
    expect(retried.cacheHit).toBe(false)
  })

  it('dispatches zip archives to ditto on macOS and tar on Windows', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    mockExtraction(async (destinationDir) => {
      await writeFile(join(destinationDir, 'readme.txt'), 'zip')
    })
    const macResult = await prepareExtractedArchive({
      archivePath,
      cacheDir: join(cacheDir, 'mac'),
      format: 'zip',
    })
    expect(macResult.extractedRootDir).toBeUndefined()
    expect(execFileMock).toHaveBeenLastCalledWith(
      'ditto',
      ['-x', '-k', archivePath, expect.stringContaining('.tmp-')],
      expect.any(Function),
    )

    Object.defineProperty(process, 'platform', { value: 'win32' })
    await prepareExtractedArchive({
      archivePath,
      cacheDir: join(cacheDir, 'win'),
      format: 'zip',
    })
    expect(execFileMock.mock.calls.at(-1)?.[0]).toBe('tar')
    expect(execFileMock.mock.calls.at(-1)?.[1]).toEqual([
      '-xf',
      archivePath,
      '-C',
      expect.stringContaining('.tmp-'),
    ])
  })
})
