/**
 * 验证 Homebrew/Scoop 安装的包所有权基线。
 *
 * 已有包不能被任务回滚卸载；重试期间基线保持不变；任务外删除基线包要明确
 * 失败，避免生成指向错误版本的卸载命令。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { executePlatformCommand } from '../../src/main/core/elevation'
import { downloadArtifacts } from '../../src/main/core/download'
import { inspectInstalledPackage, preparePackageInstall } from '../../src/main/core/packageInstall'
import type { PluginExecutionInput, PluginInstallResult } from '../../src/main/core/contracts'
import git from '../../src/main/plugins/gitEnvPlugin'
import mysql from '../../src/main/plugins/mysqlEnvPlugin'
import redis from '../../src/main/plugins/redisEnvPlugin'
import maven from '../../src/main/plugins/mavenEnvPlugin'

vi.mock('../../src/main/core/elevation', () => ({ executePlatformCommand: vi.fn() }))
vi.mock('../../src/main/core/download', async (original) => ({
  ...(await original<typeof import('../../src/main/core/download')>()),
  downloadArtifacts: vi.fn(),
}))

const input: PluginExecutionInput = {
  platform: 'darwin',
  gitManager: 'homebrew',
  installRootDir: '/opt/homebrew',
  dryRun: false,
}
beforeEach(() => vi.clearAllMocks())

describe('package installation ownership', () => {
  it('reuses an existing formula without assigning an uninstall command', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({
      stdout: 'ENVSETUP_PACKAGE\tgit 2.50.1\t/opt/homebrew/opt/git\n',
      stderr: '',
    })
    const plan = await preparePackageInstall('git', input, ['brew uninstall git'])
    expect(plan).toMatchObject({
      reuseExisting: true,
      rollbackCommands: [],
      context: { packageExistedBefore: true, packageVersionBefore: '2.50.1' },
    })
  })
  it('retains original ownership after partial installation and retry', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({
      stdout: 'ENVSETUP_PACKAGE\tgit 2.50.1\t/opt/homebrew/opt/git',
      stderr: '',
    })
    const previousInstallResult = {
      context: {
        packageBaselineRecorded: true,
        packageExistedBefore: false,
        packageVersionBefore: '',
      },
    } as PluginInstallResult
    const plan = await preparePackageInstall('git', { ...input, previousInstallResult }, [
      'brew uninstall git',
    ])
    expect(plan.rollbackCommands).toEqual(['brew uninstall git'])
    expect(plan.context.packageExistedBefore).toBe(false)
    expect(plan.context.packageVersionBefore).toBe('')
  })
  it('does not interpret failed or ambiguous probes as absence', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({ stdout: 'brew error', stderr: '' })
    await expect(inspectInstalledPackage('git', input)).rejects.toThrow('Cannot determine')
    vi.mocked(executePlatformCommand).mockRejectedValue(new Error('Permission denied'))
    await expect(inspectInstalledPackage('git', input)).rejects.toThrow('Permission denied')
  })
  it('preserves a different pre-existing Windows database version', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({
      stdout: 'ENVSETUP_PACKAGE\t8.0.42\tC:\\scoop\\apps\\mysql\\current',
      stderr: '',
    })
    await expect(
      preparePackageInstall(
        'mysql',
        { platform: 'win32', mysqlManager: 'package', mysqlVersion: '8.4.8' },
        ['uninstall mysql'],
      ),
    ).rejects.toThrow('preserved')
    expect(vi.mocked(executePlatformCommand).mock.calls[0]?.[0]).toContain(
      "@('scoop-manifest.json', 'manifest.json')",
    )
  })
  it.each([
    ['git', git, { gitManager: 'homebrew', gitVersion: '2.50.1' }],
    ['mysql', mysql, { mysqlManager: 'package', mysqlVersion: '8.4.8' }],
    ['redis', redis, { redisManager: 'package', redisVersion: '7.4.7' }],
    ['maven', maven, { mavenManager: 'package', mavenVersion: '3.9.11' }],
  ] as const)(
    'does not install, download, or uninstall an existing %s package',
    async (tool, plugin, params) => {
      vi.mocked(executePlatformCommand).mockResolvedValue({
        stdout: `ENVSETUP_PACKAGE\t${tool} 9.1.0\t/opt/homebrew/opt/${tool}`,
        stderr: '',
      })
      const checkpoint = vi.fn()
      const result = await plugin.install({ ...input, ...params, onInstallCheckpoint: checkpoint })
      expect(downloadArtifacts).not.toHaveBeenCalled()
      expect(executePlatformCommand).toHaveBeenCalledTimes(1)
      expect(result.commands).toEqual([])
      expect(result.rollbackCommands).toEqual([])
      expect(checkpoint).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({ packageExistedBefore: true }),
          rollbackCommands: [],
        }),
      )
    },
  )
})
