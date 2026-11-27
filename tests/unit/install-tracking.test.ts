/**
 * 安装归属路径计算的单元测试。
 *
 * 该函数决定快照/回滚可以删除哪些目录，因此重点验证“共享根目录绝不整体
 * 追踪”，以及 macOS Python 直装同时纳入系统框架登记目录。
 */
import { describe, expect, it } from 'vitest'
import { collectPluginInstallPaths } from '../../src/main/core/installTracking'

describe('collectPluginInstallPaths', () => {
  it('returns no paths when installRootDir is missing or empty', () => {
    expect(collectPluginInstallPaths('node-env', {}, 'darwin')).toEqual([])
    expect(collectPluginInstallPaths('node-env', { installRootDir: '' }, 'win32')).toEqual([])
    expect(collectPluginInstallPaths('node-env', { installRootDir: 42 }, 'win32')).toEqual([])
  })

  it('tracks only the nvm root for nvm and the versioned directory for standalone Node', () => {
    const base = {
      installRootDir: '/Users/demo/.nvm',
      nodeVersion: '22.1.0',
      npmCacheDir: '/Users/demo/.npm',
      npmGlobalPrefix: '/Users/demo/.local',
    }
    expect(
      collectPluginInstallPaths('node-env', { ...base, nodeManager: 'nvm' }, 'darwin'),
    ).toEqual(['/Users/demo/.nvm'])
    expect(
      collectPluginInstallPaths('node-env', { ...base, nodeManager: 'node' }, 'darwin'),
    ).toEqual(['/Users/demo/.nvm/node-v22.1.0'])
  })

  it('tracks sdkman root or versioned JDK directory by java manager', () => {
    const base = { installRootDir: '/Users/demo/.sdkman', javaVersion: '21.0.6' }
    expect(
      collectPluginInstallPaths('java-env', { ...base, javaManager: 'sdkman' }, 'darwin'),
    ).toEqual(['/Users/demo/.sdkman'])
    expect(
      collectPluginInstallPaths('java-env', { ...base, javaManager: 'jdk' }, 'darwin'),
    ).toEqual(['/Users/demo/.sdkman/java-21.0.6.jdk'])
    expect(
      collectPluginInstallPaths(
        'java-env',
        { ...base, installRootDir: 'C:\\dev', javaManager: 'jdk' },
        'win32',
      ),
    ).toEqual(['C:\\dev\\java-21.0.6'])
  })

  it('tracks conda root or standalone python plus macOS framework registrations', () => {
    const base = { installRootDir: '/Users/demo/miniconda3', pythonVersion: '3.12.10' }
    expect(
      collectPluginInstallPaths('python-env', { ...base, pythonManager: 'conda' }, 'darwin'),
    ).toEqual(['/Users/demo/miniconda3'])
    expect(
      collectPluginInstallPaths('python-env', { ...base, pythonManager: 'python' }, 'darwin'),
    ).toEqual([
      '/Library/Frameworks/Python.framework/Versions/3.12',
      '/Library/Frameworks/Python.framework/Versions/Current',
      '/Library/Frameworks/Python.framework/Headers',
      '/Library/Frameworks/Python.framework/Resources',
      '/Library/Frameworks/Python.framework/Python',
    ])
    expect(
      collectPluginInstallPaths(
        'python-env',
        { ...base, installRootDir: 'C:\\dev', pythonManager: 'python' },
        'win32',
      ),
    ).toEqual(['C:\\dev\\Python312'])
  })

  it.each([
    [
      'git-env',
      { gitManager: 'git', installRootDir: '/Users/demo/tools' },
      '/Users/demo/tools/git',
    ],
    [
      'mysql-env',
      { mysqlManager: 'mysql', installRootDir: '/Users/demo/tools' },
      '/Users/demo/tools/mysql',
    ],
    [
      'redis-env',
      { redisManager: 'redis', installRootDir: '/Users/demo/tools' },
      '/Users/demo/tools/redis',
    ],
    [
      'maven-env',
      { mavenManager: 'maven', mavenVersion: '3.9.11', installRootDir: '/Users/demo/tools' },
      '/Users/demo/tools/maven-3.9.11',
    ],
  ] as const)('tracks only the standalone %s directory', (pluginId, params, expected) => {
    expect(collectPluginInstallPaths(pluginId, params, 'darwin')).toEqual([expected])
  })

  it.each([
    ['git-env', { gitManager: 'homebrew', installRootDir: '/opt/homebrew' }],
    ['git-env', { gitManager: 'scoop', installRootDir: 'C:\\Users\\demo\\scoop' }],
    ['mysql-env', { mysqlManager: 'package', installRootDir: '/opt/homebrew' }],
    ['redis-env', { redisManager: 'package', installRootDir: '/opt/homebrew' }],
    ['maven-env', { mavenManager: 'package', installRootDir: '/opt/homebrew' }],
  ] as const)('never tracks shared package manager roots for %s', (pluginId, params) => {
    expect(collectPluginInstallPaths(pluginId, params, 'darwin')).toEqual([])
  })

  it('falls back to the manifest-provided root for unknown plugins', () => {
    expect(
      collectPluginInstallPaths(
        'acme-env',
        { installRootDir: '/Users/demo/acme', anything: 'else' },
        'darwin',
      ),
    ).toEqual(['/Users/demo/acme'])
  })
})
