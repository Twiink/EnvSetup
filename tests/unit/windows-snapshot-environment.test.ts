/**
 * 验证 Windows 用户环境变量快照的类型保真和错误传播。
 *
 * 必须保留 ExpandString 类型与未展开的 %VAR%，并在注册表读取失败时抛错，
 * 不能把失败静默当成空环境。
 */
import { execFile } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreEnvironment } from '../../src/main/core/snapshot'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('process', { ...process, platform: 'win32' })
})
afterEach(() => vi.unstubAllGlobals())
describe('Windows environment snapshot fidelity', () => {
  it('restores raw expandable values and broadcasts the restored environment', async () => {
    vi.mocked(execFile).mockImplementation((_file, args, callback) => {
      const command = (args as string[]).at(-1) ?? ''
      const stdout = command.includes('OpenSubKey')
        ? JSON.stringify({ variables: { Path: '%USERPROFILE%\\bin' }, kinds: { Path: 'String' } })
        : ''
      callback(null, { stdout, stderr: '' })
    })
    await restoreEnvironment(
      {
        variables: { ...process.env } as Record<string, string>,
        path: [process.env.PATH ?? ''],
        userVariables: { Path: '%USERPROFILE%\\bin' },
        userVariableKinds: { Path: 'ExpandString' },
      },
      'win32',
    )
    const commands = vi
      .mocked(execFile)
      .mock.calls.map((call) => (call[1] as string[]).at(-1) ?? '')
    expect(
      commands.some(
        (command) =>
          command.includes("CreateSubKey('Environment')") &&
          command.includes('[Microsoft.Win32.RegistryValueKind]::ExpandString') &&
          command.includes('%USERPROFILE%\\bin'),
      ),
    ).toBe(true)
    expect(commands.at(-1)).toContain('SendMessageTimeout')
  })
  it('propagates registry capture errors instead of assuming an empty environment', async () => {
    vi.mocked(execFile).mockImplementation((_file, _args, callback) =>
      callback(new Error('registry read failed'), { stdout: '', stderr: '' }),
    )
    await expect(
      restoreEnvironment(
        {
          variables: { ...process.env } as Record<string, string>,
          path: [process.env.PATH ?? ''],
          userVariables: {},
        },
        'win32',
      ),
    ).rejects.toThrow('registry read failed')
  })
})
