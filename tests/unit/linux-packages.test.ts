import { beforeEach, describe, expect, it, vi } from 'vitest'
import { executePlatformCommand } from '../../src/main/core/elevation'
import { preparePackageInstall, inspectInstalledPackage } from '../../src/main/core/packageInstall'
import { linuxPackageCommand } from '../../src/main/core/linuxPackages'
import type { PluginInstallResult } from '../../src/main/core/contracts'

vi.mock('../../src/main/core/elevation', () => ({ executePlatformCommand: vi.fn() }))

beforeEach(() => vi.resetAllMocks())

describe('Linux package ownership', () => {
  it('reads dpkg versions without confusing an epoch or distro revision with the upstream version', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({
      stdout: 'ENVSETUP_PACKAGE\t5:8.0.43-0ubuntu0.22.04.1\t/usr\n',
      stderr: '',
    })
    expect(await inspectInstalledPackage('mysql', { platform: 'linux' })).toEqual({
      version: '8.0.43',
      prefix: '/usr',
    })
    expect(executePlatformCommand).toHaveBeenCalledWith(
      expect.stringContaining('mysql-server-core-8.0'),
      'linux',
      expect.any(Object),
    )
  })

  it('preserves pre-existing packages during installation and rollback', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({
      stdout: 'ENVSETUP_PACKAGE\t1:2.34.1-1ubuntu1.15\t/usr\n',
      stderr: '',
    })
    expect(
      await preparePackageInstall('git', { platform: 'linux', gitManager: 'package' }, [
        'remove git',
      ]),
    ).toMatchObject({
      reuseExisting: true,
      rollbackCommands: [],
      context: { packageExistedBefore: true, packageVersionBefore: '2.34.1' },
    })
  })

  it('keeps the original ownership baseline when retrying a newly installed package', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({
      stdout: 'ENVSETUP_PACKAGE\t2.34.1-1ubuntu1.15\t/usr\n',
      stderr: '',
    })
    const previousInstallResult = {
      context: { packageBaselineRecorded: true, packageExistedBefore: false },
    } as unknown as PluginInstallResult
    expect(
      await preparePackageInstall(
        'git',
        { platform: 'linux', gitManager: 'package', previousInstallResult },
        ['remove git'],
      ),
    ).toMatchObject({
      reuseExisting: true,
      rollbackCommands: ['remove git'],
      context: { packageExistedBefore: false },
    })
  })

  it.each([
    { server: false, client: false },
    { server: true, client: false },
    { server: false, client: true },
    { server: true, client: true },
  ])('tracks MySQL server/client ownership separately: %o', async ({ server, client }) => {
    vi.mocked(executePlatformCommand)
      .mockResolvedValueOnce({
        stdout: server ? 'ENVSETUP_PACKAGE\t8.0.43-0ubuntu1\t/usr\n' : 'ENVSETUP_PACKAGE_ABSENT\n',
        stderr: '',
      })
      .mockResolvedValueOnce({ stdout: client ? 'installed' : '', stderr: '' })
    const plan = await preparePackageInstall(
      'mysql',
      { platform: 'linux', mysqlManager: 'package' },
      ['fallback uninstall'],
    )
    expect(plan.reuseExisting).toBe(server && client)
    expect(plan.context).toMatchObject({
      packageExistedBefore: server,
      packageClientExistedBefore: client,
    })
    const commands = plan.rollbackCommands.join('\n')
    expect(commands.includes("'mysql-server-core-8.0'")).toBe(!server)
    expect(commands.includes("'mysql-client-core-8.0'")).toBe(!client)
    expect(commands).not.toContain('fallback uninstall')
  })

  it('retains the MySQL client baseline when a partially completed install is retried', async () => {
    vi.mocked(executePlatformCommand)
      .mockResolvedValueOnce({ stdout: 'ENVSETUP_PACKAGE\t8.0.43\t/usr\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'installed', stderr: '' })
    const plan = await preparePackageInstall(
      'mysql',
      {
        platform: 'linux',
        mysqlManager: 'package',
        previousInstallResult: {
          context: {
            packageBaselineRecorded: true,
            packageExistedBefore: true,
            packageClientExistedBefore: false,
          },
        } as unknown as PluginInstallResult,
      },
      [],
    )
    expect(plan.reuseExisting).toBe(true)
    expect(plan.rollbackCommands.join('\n')).toContain("remove 'mysql-client-core-8.0'")
    expect(plan.rollbackCommands.join('\n')).not.toContain("'mysql-server-core-8.0'")
    expect(plan.context.packageClientExistedBefore).toBe(false)
  })

  it('blocks retries when a pre-existing MySQL client was removed outside the task', async () => {
    vi.mocked(executePlatformCommand)
      .mockResolvedValueOnce({ stdout: 'ENVSETUP_PACKAGE\t8.0.43\t/usr\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
    await expect(
      preparePackageInstall(
        'mysql',
        {
          platform: 'linux',
          mysqlManager: 'package',
          previousInstallResult: {
            context: {
              packageBaselineRecorded: true,
              packageExistedBefore: true,
              packageClientExistedBefore: true,
            },
          } as unknown as PluginInstallResult,
        },
        [],
      ),
    ).rejects.toThrow('pre-existing MySQL client')
  })

  it('fails closed when package status cannot be parsed', async () => {
    vi.mocked(executePlatformCommand).mockResolvedValue({ stdout: 'unexpected output', stderr: '' })
    await expect(inspectInstalledPackage('git', { platform: 'linux' })).rejects.toThrow(
      'Cannot determine',
    )
  })

  it('requests elevation only for the selected apt action', () => {
    const command = linuxPackageCommand('redis', 'uninstall')
    expect(command).toContain("remove 'redis-server'")
    expect(command).toContain('pkexec')
    expect(command).toContain('sudo -n')
    expect(command).not.toMatch(/autoremove|purge/)
    expect(linuxPackageCommand('maven', 'upgrade')).toContain('--only-upgrade')
  })
})
