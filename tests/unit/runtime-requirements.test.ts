/**
 * 验证模板运行时的 Java、Redis 构建依赖和版本兼容性预检。
 *
 * 通过环境探测和命令输出 mock 覆盖缺失依赖、Java 版本过低/过新等分支。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findExecutable } from '../../src/main/core/environment'
import { execFileAsync } from '../../src/main/core/exec'
import { inspectRuntimeRequirements } from '../../src/main/core/runtimeRequirements'
import type { ResolvedTemplate } from '../../src/main/core/contracts'

vi.mock('../../src/main/core/environment', () => ({ findExecutable: vi.fn() }))
vi.mock('../../src/main/core/exec', () => ({ execFileAsync: vi.fn() }))
const template = (tool: string) => ({ plugins: [{ pluginId: `${tool}-env` }] }) as ResolvedTemplate
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('JAVA_HOME', '')
  vi.mocked(findExecutable).mockResolvedValue(undefined)
})
afterEach(() => vi.unstubAllEnvs())

describe('runtime dependency precheck', () => {
  it('requires Linux build tools without probing PowerShell or Xcode', async () => {
    const result = await inspectRuntimeRequirements(
      template('python'),
      { 'python.pythonManager': 'python' },
      'linux',
    )
    expect(result.dependencyErrors.join('\n')).toContain('make')
    expect(result.dependencyErrors.join('\n')).toContain('cc')
    expect(findExecutable).not.toHaveBeenCalledWith(['powershell'])
    expect(execFileAsync).not.toHaveBeenCalled()
  })
  it('blocks apt installation when the distribution has no apt tools', async () => {
    const result = await inspectRuntimeRequirements(
      template('redis'),
      { 'redis.redisManager': 'package' },
      'linux',
    )
    expect(result.dependencyErrors.join('\n')).toContain('apt-get')
    expect(result.elevationRequired).toBe(true)
  })
  it('blocks Maven when no Java can be found', async () => {
    const result = await inspectRuntimeRequirements(
      template('maven'),
      { 'maven.mavenVersion': '3.9.11' },
      'darwin',
    )
    expect(result.dependencyErrors.join('\n')).toContain('JDK')
  })
  it.each([
    ['1.7.0_80', '3.9.11', true],
    ['1.8.0_462', '3.9.11', false],
    ['11.0.2', '4.0.0', true],
    ['17.0.15', '4.0.0', false],
  ])('checks Java %s against Maven %s', async (javaVersion, mavenVersion, blocked) => {
    vi.mocked(findExecutable).mockResolvedValue('/jdk/bin/java')
    vi.mocked(execFileAsync).mockResolvedValue({
      stdout: '',
      stderr: `openjdk version "${javaVersion}"`,
    })
    const result = await inspectRuntimeRequirements(
      template('maven'),
      { 'maven.mavenVersion': mavenVersion },
      'darwin',
    )
    expect(result.versionErrors.length > 0).toBe(blocked)
  })
  it('reports missing Redis build dependencies', async () => {
    vi.mocked(execFileAsync).mockRejectedValue(new Error('xcrun not available'))
    const result = await inspectRuntimeRequirements(
      template('redis'),
      { 'redis.redisManager': 'redis' },
      'darwin',
    )
    expect(result.dependencyErrors.join('\n')).toContain('make')
    expect(result.dependencyErrors.join('\n')).toContain('xcode-select --install')
  })
  it('signals native macOS Python elevation', async () =>
    expect(
      (
        await inspectRuntimeRequirements(
          template('python'),
          { 'python.pythonManager': 'python' },
          'darwin',
        )
      ).elevationRequired,
    ).toBe(true))
  it('checks Windows administrator status for Memurai', async () => {
    vi.mocked(findExecutable).mockResolvedValue('powershell.exe')
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'False\r\n', stderr: '' })
    const result = await inspectRuntimeRequirements(
      template('redis'),
      { 'redis.redisManager': 'redis' },
      'win32',
    )
    expect(result.elevationRequired).toBe(true)
    expect(result.dependencyErrors).toEqual([])
  })
})
