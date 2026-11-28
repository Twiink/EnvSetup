/**
 * 验证快照回滚时 Python 原生安装登记的恢复边界。
 *
 * 只接受位于回滚根内、平台/版本合法且带官方安装器的所有权文件；不匹配时
 * 必须拒绝，而不是执行快照中任意路径的安装程序。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreNativePythonRegistrations } from '../../src/main/core/nativePythonRecovery'
import { executePlatformCommand } from '../../src/main/core/elevation'
import { withMacPythonChoices } from '../../src/main/core/nativePython'
import type { Snapshot } from '../../src/main/core/contracts'

vi.mock('../../src/main/core/elevation', () => ({ executePlatformCommand: vi.fn() }))
vi.mock('../../src/main/core/nativePython', async (original) => ({
  ...(await original<typeof import('../../src/main/core/nativePython')>()),
  withMacPythonChoices: vi.fn(async (_path, action) => action('/temporary/choices.plist', [])),
}))
let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'envsetup-native-recovery-'))
  vi.clearAllMocks()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

function snapshotFor(directory: string, platform: 'win32' | 'darwin') {
  const pathApi = platform === 'win32' ? win32 : posix
  const marker = pathApi.join(directory, '.envsetup-native-python.json')
  const installer = pathApi.join(
    directory,
    platform === 'win32' ? '.envsetup-uninstall.exe' : '.envsetup-installer.pkg',
  )
  const content = new Map([
    [marker, Buffer.from(JSON.stringify({ platform, version: '3.13.4' }))],
    [installer, Buffer.from('original-installer-bytes')],
  ])
  const snapshot = {
    files: Object.fromEntries([...content.keys()].map((path) => [path, { hash: 'test' }])),
  } as Snapshot
  return { snapshot, marker, installer, read: async (path: string) => content.get(path)! }
}
describe('native Python registration recovery', () => {
  it('runs the preserved full installer before restored files are applied on Windows', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const data = snapshotFor(join(root, 'Python313'), 'win32')
    vi.mocked(executePlatformCommand).mockResolvedValue({ stdout: '', stderr: '' })
    await restoreNativePythonRegistrations(data.snapshot, [root], data.read)
    expect(executePlatformCommand).toHaveBeenCalledWith(
      expect.stringContaining('Include_dev=1 Include_pip=1 Include_lib=1'),
      'win32',
    )
    expect(executePlatformCommand).toHaveBeenCalledWith(
      expect.stringContaining('TargetDir='),
      'win32',
    )
  })
  it('reinstalls only selected native macOS components to recover receipts', async () => {
    vi.stubGlobal('process', { ...process, platform: 'darwin' })
    const directory = '/Library/Frameworks/Python.framework/Versions/3.13'
    const data = snapshotFor(directory, 'darwin')
    vi.mocked(executePlatformCommand).mockResolvedValue({ stdout: '', stderr: '' })
    vi.mocked(withMacPythonChoices).mockImplementationOnce(async (installer, action) => {
      expect(await readFile(installer, 'utf8')).toBe('original-installer-bytes')
      return action('/temporary/choices.plist', [])
    })
    await restoreNativePythonRegistrations(data.snapshot, [directory], data.read)
    expect(executePlatformCommand).toHaveBeenCalledWith(
      expect.stringContaining('-applyChoiceChangesXML'),
      'darwin',
      { elevated: true },
    )
  })
  it('fails explicitly when a baseline installer is unavailable and ignores unrelated partial restores', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    const data = snapshotFor(join(root, 'Python313'), 'win32')
    delete data.snapshot.files[data.installer]
    await restoreNativePythonRegistrations(data.snapshot, [join(root, 'other')], data.read)
    expect(executePlatformCommand).not.toHaveBeenCalled()
    await expect(
      restoreNativePythonRegistrations(data.snapshot, [root], data.read),
    ).rejects.toThrow('snapshot lacks')
  })
})
