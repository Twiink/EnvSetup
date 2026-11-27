/**
 * 验证模板安装默认值、管理方式切换和路径推导的一致性。
 *
 * 使用 fixtures 中的真实模板，确认 Node/Java/Python 等管理器目录不会多拼
 * 一层工具名，且切换安装方式时保留用户自定义路径。
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyInstallDefaults } from '../../src/main/core/installDefaults'
import { collectPluginInstallPaths } from '../../src/main/core/installTracking'
import { loadTemplate } from '../../src/main/core/template'
import { changeTemplateValue } from '../../src/shared/templateFields'
import {
  buildNodeEnvChanges,
  resolveJavaInstallPaths,
  resolveNodeInstallPaths,
  resolvePythonInstallPaths,
} from '../../src/main/core/platform'

async function template(tool: string, platform: 'darwin' | 'win32' = 'darwin') {
  return applyInstallDefaults(
    await loadTemplate(join(process.cwd(), 'fixtures', 'templates', `${tool}-template.json`)),
    {
      platform,
      homeDir: platform === 'darwin' ? '/Users/demo' : 'C:\\Users\\demo',
      env: {},
      arch: 'arm64',
    },
  )
}
describe('conventional installation directories', () => {
  it('uses the actual nvm, SDKMAN and Conda directories without a duplicate child', async () => {
    const node = await template('node')
    const java = await template('java')
    const python = await template('python')
    expect(node.defaults['node.installRootDir']).toBe('/Users/demo/.nvm')
    expect(java.defaults['java.installRootDir']).toBe('/Users/demo/.sdkman')
    expect(python.defaults['python.installRootDir']).toBe('/Users/demo/miniconda3')
    expect(
      resolveNodeInstallPaths({
        platform: 'darwin',
        nodeManager: 'nvm',
        nodeVersion: '22.0.0',
        installRootDir: '/Users/demo/.nvm',
        npmCacheDir: '/Users/demo/.npm',
        npmGlobalPrefix: '/Users/demo/.local',
      }).nvmDir,
    ).toBe('/Users/demo/.nvm')
    expect(
      resolveJavaInstallPaths({
        platform: 'darwin',
        javaManager: 'sdkman',
        javaVersion: '21',
        installRootDir: '/Users/demo/.sdkman',
      }).sdkmanDir,
    ).toBe('/Users/demo/.sdkman')
    expect(
      resolvePythonInstallPaths({
        platform: 'darwin',
        pythonManager: 'conda',
        pythonVersion: '3.12',
        installRootDir: '/Users/demo/miniconda3',
      }).condaDir,
    ).toBe('/Users/demo/miniconda3')
  })
  it('uses Windows user programs and npm locations', async () => {
    const node = await template('node', 'win32')
    expect(node.defaults['node.installRootDir']).toBe('C:\\Users\\demo\\AppData\\Roaming\\nvm')
    expect(node.defaults['node.npmCacheDir']).toBe('C:\\Users\\demo\\AppData\\Local\\npm-cache')
    expect(node.defaults['node.npmGlobalPrefix']).toBe('C:\\Users\\demo\\AppData\\Roaming\\npm')
    expect((await template('git', 'win32')).fields['git.gitManager'].enum).toEqual(['git', 'scoop'])
  })
  it('switches the suggested path with the manager and retains a custom directory', async () => {
    const node = await template('node')
    const direct = changeTemplateValue(node, node.defaults, 'node.nodeManager', 'node')
    expect(direct['node.installRootDir']).toBe('/Users/demo/.local/share')
    const custom = { ...node.defaults, 'node.installRootDir': '/Volumes/Dev/node' }
    expect(
      changeTemplateValue(node, custom, 'node.nodeManager', 'node')['node.installRootDir'],
    ).toBe('/Volumes/Dev/node')
  })
  it('never snapshots a shared Programs or Homebrew root', () => {
    expect(
      collectPluginInstallPaths(
        'node-env',
        {
          nodeManager: 'node',
          nodeVersion: '22.0.0',
          installRootDir: 'C:\\Users\\demo\\AppData\\Local\\Programs',
        },
        'win32',
      ),
    ).toEqual(['C:\\Users\\demo\\AppData\\Local\\Programs\\node-v22.0.0'])
    expect(
      collectPluginInstallPaths(
        'mysql-env',
        { mysqlManager: 'package', installRootDir: '/opt/homebrew' },
        'darwin',
      ),
    ).toEqual([])
  })
  it('does not set a global npm prefix for macOS nvm', () => {
    const changes = buildNodeEnvChanges({
      platform: 'darwin',
      nodeManager: 'nvm',
      nodeVersion: '22.0.0',
      installRootDir: '/Users/demo/.nvm',
      npmCacheDir: '/Users/demo/.npm',
      npmGlobalPrefix: '/Users/demo/.local',
    })
    expect(changes.some((change) => change.key === 'npm_config_prefix')).toBe(false)
  })
  it.each(['darwin', 'win32'] as const)(
    'hides the Maven package version on %s because the manager selects it',
    async (platform) => {
      const maven = await template('maven', platform)
      expect(maven.fields['maven.mavenVersion'].dependsOn).toEqual({
        field: 'maven.mavenManager',
        equals: 'maven',
      })
    },
  )
})
