/**
 * 验证 macOS Python pkg 的组件选择、Windows 安装命令与开发依赖检查。
 *
 * 系统调用被 mock，测试只检查生成的参数和选择清单，不执行真实安装器。
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { execFileAsync } from '../../src/main/core/exec'
import {
  pythonDevelopmentCheck,
  withMacPythonChoices,
  windowsPythonInstallCommand,
} from '../../src/main/core/nativePython'

vi.mock('../../src/main/core/exec', () => ({ execFileAsync: vi.fn() }))

describe('complete native Python install', () => {
  it('selects only framework and pip from the official package component list', async () => {
    const ids = [
      'PythonFramework',
      'PythonInstallPip',
      'PythonProfileChanges',
      'PythonApplications',
      'PythonUnixTools',
    ]
    vi.mocked(execFileAsync)
      .mockResolvedValueOnce({ stdout: '<plist/>', stderr: '' })
      .mockResolvedValueOnce({
        stdout: JSON.stringify(
          ids.map((name) => ({
            choiceIdentifier: `org.python.Python.${name}-3.13`,
            choiceAttribute: 'selected',
          })),
        ),
        stderr: '',
      })
    await withMacPythonChoices('/cache/python.pkg', async (path, receipts) => {
      expect(receipts).toEqual([
        'org.python.Python.PythonFramework-3.13',
        'org.python.Python.PythonInstallPip-3.13',
      ])
      const choices = await readFile(path, 'utf8')
      for (const name of ids)
        expect(choices).toContain(
          `<string>org.python.Python.${name}-3.13</string><key>choiceAttribute</key><string>selected</string><key>attributeSetting</key><integer>${['PythonFramework', 'PythonInstallPip'].includes(name) ? 1 : 0}</integer>`,
        )
    })
  })
  it('stops before installing an unsupported package layout', async () => {
    vi.mocked(execFileAsync)
      .mockResolvedValueOnce({ stdout: '<plist/>', stderr: '' })
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' })
    const install = vi.fn()
    await expect(withMacPythonChoices('/cache/changed.pkg', install)).rejects.toThrow(
      'unsupported component layout',
    )
    expect(install).not.toHaveBeenCalled()
  })
  it('requests a per-user full Windows install with development headers and pip', () => {
    const command = windowsPythonInstallCommand(
      'C:\\cache\\python.exe',
      'C:\\Users\\Demo User\\Programs\\Python313',
    )
    expect(command).toContain('InstallAllUsers=0')
    expect(command).toContain('Include_dev=1 Include_pip=1 Include_lib=1')
    expect(command).toContain('TargetDir="C:\\Users\\Demo User\\Programs\\Python313"')
    expect(command).toContain('/log "C:\\Users\\Demo User\\Programs\\Python313-install.log"')
    expect(command).toContain("Select-String -Pattern 'Error 0x|Failed to|error [0-9]+'")
    expect(command).toContain('PrependPath=0')
    expect(command).toContain('-notin @(0,3010)')
  })
  it.skipIf(process.env.ENVSETUP_TEST_PYTHON_VENV !== '1')(
    'creates a venv and installs/imports a wheel using a real interpreter',
    async () => {
      const result = await promisify(execFile)(
        process.env.ENVSETUP_TEST_PYTHON || 'python3',
        ['-c', pythonDevelopmentCheck()],
        { timeout: 60_000 },
      )
      expect(result.stdout).toContain('Python development environment verified')
    },
    65_000,
  )
})
