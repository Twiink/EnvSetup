/**
 * 验证原生 Python 安装不会覆盖或接管已有版本。
 *
 * 覆盖精确命中、仅有版本前缀相似、以及用户已安装不同补丁版本时的复用和
 * 回滚命令归属。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { access, readdir, realpath } from 'node:fs/promises'
import { execFileAsync } from '../../src/main/core/exec'
import { downloadArtifacts } from '../../src/main/core/download'
import { inspectNativePython } from '../../src/main/core/nativePython'
import python from '../../src/main/plugins/pythonEnvPlugin'

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  access: vi.fn(),
  readdir: vi.fn(),
  realpath: vi.fn(),
}))
vi.mock('../../src/main/core/exec', () => ({ execFileAsync: vi.fn() }))
vi.mock('../../src/main/core/download', async (original) => ({
  ...(await original<typeof import('../../src/main/core/download')>()),
  downloadArtifacts: vi.fn(),
}))
const input = {
  platform: 'darwin' as const,
  pythonManager: 'python' as const,
  pythonVersion: '3.13.4',
  installRootDir: '/Library/Frameworks/Python.framework/Versions',
  dryRun: false,
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(access).mockResolvedValue(undefined)
  vi.mocked(readdir).mockResolvedValue(['bin'] as never)
  vi.mocked(realpath).mockImplementation(async (path) => path.toString())
  vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'Python 3.13.4\n', stderr: '' })
})
describe('native Python installation preservation', () => {
  it('reuses an exact existing version without downloads, changes, or uninstall ownership', async () => {
    const result = await python.install(input)
    expect(downloadArtifacts).not.toHaveBeenCalled()
    expect(result.commands).toEqual([])
    expect(result.rollbackCommands).toEqual([])
    expect(result.context?.nativePythonExistedBefore).toBe(true)
  })
  it('preserves a different patch version, including a misleading version prefix', async () => {
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'Python 3.13.40\n', stderr: '' })
    await expect(python.install(input)).rejects.toThrow('different version')
    expect(downloadArtifacts).not.toHaveBeenCalled()
  })
  it('preserves Windows Python registered at another path', async () => {
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'C:\\Existing\\Python313\n', stderr: '' })
    await expect(
      inspectNativePython({
        ...input,
        platform: 'win32',
        installRootDir: 'C:\\Users\\demo\\Programs\\Python',
      }),
    ).rejects.toThrow('already registered at another directory')
  })
  it('ignores registration left behind by a removed installation before installing elsewhere', async () => {
    const missing = Object.assign(new Error('removed directory'), { code: 'ENOENT' })
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'C:\\OldTask\\python\n', stderr: '' })
    vi.mocked(realpath).mockRejectedValue(missing)
    vi.mocked(access).mockRejectedValue(missing)
    await expect(
      inspectNativePython({ ...input, platform: 'win32', installRootDir: 'C:\\NewTask' }),
    ).resolves.toBe(false)
    expect(downloadArtifacts).not.toHaveBeenCalled()
  })
  it('recognizes an existing installation through its long path and 8.3 alias', async () => {
    vi.mocked(execFileAsync)
      .mockResolvedValueOnce({ stdout: 'C:\\Users\\DEMOUS~1\\tools\\Python313\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'Python 3.13.4\n', stderr: '' })
    vi.mocked(realpath).mockResolvedValue('C:\\Users\\Demo User\\tools\\Python313')
    await expect(
      inspectNativePython({
        ...input,
        platform: 'win32',
        installRootDir: 'C:\\Users\\Demo User\\tools',
      }),
    ).resolves.toBe(true)
  })
  it('does not treat an inaccessible registration as a removed installation', async () => {
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'C:\\Existing\\Python313\n', stderr: '' })
    vi.mocked(realpath).mockImplementation(async (path) => {
      if (path.toString() === 'C:\\Existing\\Python313')
        throw Object.assign(new Error('access denied'), { code: 'EACCES' })
      return path.toString()
    })
    await expect(
      inspectNativePython({ ...input, platform: 'win32', installRootDir: 'C:\\NewTask' }),
    ).rejects.toMatchObject({ code: 'EACCES' })
  })
  it('allows only a task-owned incomplete installation to be repaired', async () => {
    vi.mocked(execFileAsync).mockRejectedValue(
      Object.assign(new Error('missing executable'), { code: 'ENOENT' }),
    )
    await expect(inspectNativePython(input)).rejects.toThrow('missing executable')
    await expect(inspectNativePython(input, true)).resolves.toBe(false)
  })
})
