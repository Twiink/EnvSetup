import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadTemplatesFromDirectory } from '../../src/main/core/template'
import { applyInstallDefaults } from '../../src/main/core/installDefaults'
import { collectPluginInstallPaths } from '../../src/main/core/installTracking'
import {
  activationCommands,
  activationEnvironment,
  installationPaths,
  uninstallPlan,
} from '../../src/main/core/managedInstallations'
import { createTask } from '../../src/main/core/task'
import {
  buildPlatformStrategy,
  buildNodeEnvChanges,
  buildJavaEnvChanges,
  buildPythonEnvChanges,
  resolvePythonInstallPaths,
  resolveJavaInstallPaths,
} from '../../src/main/core/platform'
import node from '../../src/main/plugins/nodeEnvPlugin'
import java from '../../src/main/plugins/javaEnvPlugin'
import python from '../../src/main/plugins/pythonEnvPlugin'
import git from '../../src/main/plugins/gitEnvPlugin'
import mysql from '../../src/main/plugins/mysqlEnvPlugin'
import redis from '../../src/main/plugins/redisEnvPlugin'
import maven from '../../src/main/plugins/mavenEnvPlugin'
import type { PluginExecutionInput, PluginLifecycle } from '../../src/main/core/contracts'

const base = {
  platform: 'linux' as const,
  dryRun: true,
  installRootDir: '/home/demo/tools',
  npmCacheDir: '/home/demo/.cache/npm',
  npmGlobalPrefix: '/home/demo/.local',
}
const cases: Array<[string, PluginLifecycle, PluginExecutionInput, string]> = [
  ['node', node, { ...base, nodeManager: 'node', nodeVersion: '22.22.1' }, 'node-v22.22.1-linux-'],
  ['nvm', node, { ...base, nodeManager: 'nvm', nodeVersion: '22.22.1' }, 'nvm-sh/nvm/'],
  ['jdk', java, { ...base, javaManager: 'jdk', javaVersion: '21.0.6+7' }, '/linux/'],
  [
    'sdkman',
    java,
    { ...base, javaManager: 'sdkman', javaVersion: '21.0.6+7' },
    process.arch === 'arm64' ? '/linuxarm64' : '/linuxx64',
  ],
  [
    'python',
    python,
    { ...base, pythonManager: 'python', pythonVersion: '3.12.10' },
    'Python-3.12.10.tgz',
  ],
  [
    'conda',
    python,
    { ...base, pythonManager: 'conda', pythonVersion: '3.12.10' },
    'Linux-x86_64.sh',
  ],
  [
    'git',
    git,
    { ...base, gitManager: 'git', gitVersion: '2.51.1' },
    'kernel.org/pub/software/scm/git/',
  ],
  [
    'mysql',
    mysql,
    { ...base, mysqlManager: 'mysql', mysqlVersion: '8.4.8' },
    'linux-glibc2.28-x86_64.tar.xz',
  ],
  [
    'redis',
    redis,
    { ...base, redisManager: 'redis', redisVersion: '7.4.7' },
    'download.redis.io/releases/',
  ],
  [
    'maven',
    maven,
    { ...base, mavenManager: 'maven', mavenVersion: '3.9.11' },
    'apache-maven-3.9.11-bin.tar.gz',
  ],
]

describe('Linux installation plans', () => {
  it('uses the exact Temurin release tag when the version list supplies an LTS semver suffix', async () => {
    const plan = await java.install({ ...base, javaManager: 'jdk', javaVersion: '21.0.6+7.0.LTS' })
    expect(plan.downloads[0].url).toContain('/binary/version/jdk-21.0.6%2B7/linux/')
    const featurePlan = await java.install({ ...base, javaManager: 'jdk', javaVersion: '21' })
    expect(featurePlan.downloads[0].url).toContain('/binary/latest/21/ga/linux/')
  })

  it.each(['jdk', 'sdkman'])(
    'downloads the complete release tag for Linux %s',
    async (javaManager) => {
      const plan = await java.install({ ...base, javaManager, javaVersion: '25.0.5.1+2' })
      expect(plan.downloads[0].url).toContain('/binary/version/jdk-25.0.5.1%2B2/linux/')
    },
  )

  it('installs the requested Python in its own Linux environment for a saved base selection', async () => {
    const plan = await python.install({
      ...base,
      pythonManager: 'conda',
      pythonVersion: '3.12.10',
      condaEnvName: 'base',
    })
    expect(plan.commands.join('\n')).toContain("-n 'envsetup' python=3.12.10 pip")
    expect(plan.commands.join('\n')).toContain("conda run -n 'envsetup' python --version")
    expect(plan.paths.condaEnvDir).toBe('/home/demo/tools/envs/envsetup')
    expect(plan.context?.condaEnvName).toBe('envsetup')
    expect(plan.envChanges[0].value).toContain('conda activate "envsetup"')
  })

  it('activates the Linux SDKMAN installation using the same version directory as the installer', () => {
    const plugin = createTask({
      templateId: 'java-template',
      templateVersion: '0.1.0',
      params: {},
      plugins: [
        {
          pluginId: 'java-env',
          version: '0.1.0',
          params: {
            installRootDir: '/home/demo/.sdkman',
            javaManager: 'sdkman',
            javaVersion: '21.0.6+7',
          },
        },
      ],
    }).plugins[0]
    const target = '/home/demo/.sdkman/local/java-21.0.6-7'
    expect(installationPaths(plugin, 'linux')).toEqual([target])
    expect(activationCommands(plugin, 'linux').join('\n')).toContain(`ln -sfn '${target}'`)
    expect(activationEnvironment(plugin, 'linux')).toContainEqual(
      expect.objectContaining({ key: 'JAVA_HOME', value: target }),
    )
  })

  it('uninstalls Linux apt packages without snapshotting or deleting shared system directories', async () => {
    const plugin = createTask({
      templateId: 'mysql-template',
      templateVersion: '0.1.0',
      params: {},
      plugins: [
        {
          pluginId: 'mysql-env',
          version: '0.1.0',
          params: {
            installRootDir: '/usr',
            mysqlManager: 'package',
            dataDir: '/home/demo/mysql-data',
          },
        },
      ],
    }).plugins[0]
    const preserved = await uninstallPlan(plugin, 'linux', false)
    expect(preserved.removePaths).toEqual([])
    expect(preserved.trackedPaths).not.toContain('/usr')
    expect(preserved.commands.join('\n')).toContain(
      "remove 'mysql-server-core-8.0' 'mysql-client-core-8.0'",
    )
    expect((await uninstallPlan(plugin, 'linux', true)).removePaths).toEqual([
      '/home/demo/mysql-data',
    ])
  })

  it.each(cases)(
    'uses Linux sources and POSIX commands for %s',
    async (_name, plugin, params, source) => {
      const result = await plugin.install!(params)
      expect(result.executionMode).toBe('dry_run')
      expect(result.downloads.map((download) => download.url).join('\n')).toContain(source)
      expect(result.commands.length).toBeGreaterThan(0)
      expect(result.commands.join('\n')).not.toMatch(
        /powershell|hdiutil|pkgutil|\.exe|macos15|scoop/i,
      )
      const verified = await plugin.verify!({ ...params, installResult: result })
      expect(verified.status).toBe('verified_success')
    },
  )

  it.each([
    ['git', git],
    ['mysql', mysql],
    ['redis', redis],
    ['maven', maven],
  ] as const)('plans apt and rollback without bootstrap downloads for %s', async (tool, plugin) => {
    const result = await plugin.install({
      ...base,
      [`${tool}Manager`]: 'package',
      [`${tool}Version`]: tool === 'git' ? '2.51.1' : '8.4.8',
    })
    expect(result.downloads).toEqual([])
    expect(result.commands.join('\n')).toContain('apt-get')
    expect(result.rollbackCommands?.join('\n')).toContain('remove')
    expect(
      collectPluginInstallPaths(
        `${tool}-env`,
        { [`${tool}Manager`]: 'package', installRootDir: '/usr' },
        'linux',
      ),
    ).toEqual([])
  })

  it('uses Linux shell profiles, user paths and standalone layouts', () => {
    expect(buildPlatformStrategy('linux')).toMatchObject({
      pathSeparator: ':',
      profileTargets: ['~/.bashrc', '~/.profile', '~/.zshrc'],
    })
    expect(
      resolveJavaInstallPaths({ ...base, javaManager: 'jdk', javaVersion: '21.0.6+7' })
        .standaloneJdkHomeDir,
    ).toBe('/home/demo/tools/java-21.0.6+7')
    expect(
      resolvePythonInstallPaths({ ...base, pythonManager: 'python', pythonVersion: '3.12.10' })
        .standalonePythonDir,
    ).toBe('/home/demo/tools/python-3.12.10')
    for (const changes of [
      buildNodeEnvChanges({ ...base, nodeManager: 'nvm', nodeVersion: '22.22.1' }),
      buildJavaEnvChanges({ ...base, javaManager: 'sdkman', javaVersion: '21.0.6+7' }),
      buildPythonEnvChanges({ ...base, pythonManager: 'conda', pythonVersion: '3.12.10' }),
    ]) {
      expect(
        changes.filter((change) => change.kind === 'profile').map((change) => change.target),
      ).toEqual(['~/.bashrc', '~/.profile', '~/.zshrc'])
      expect(changes.map((change) => change.value).join('\n')).not.toContain(
        'Library/Application Support',
      )
    }
    expect(
      collectPluginInstallPaths(
        'python-env',
        { installRootDir: base.installRootDir, pythonManager: 'python', pythonVersion: '3.12.10' },
        'linux',
      ),
    ).toEqual(['/home/demo/tools/python-3.12.10'])
  })

  it('exposes Linux in every built-in template with Linux-specific defaults', async () => {
    const templates = await loadTemplatesFromDirectory(join(process.cwd(), 'fixtures/templates'))
    expect(templates).toHaveLength(7)
    for (const template of templates) {
      expect(template.platforms).toContain('linux')
      const resolved = applyInstallDefaults(template, {
        platform: 'linux',
        homeDir: '/home/demo',
        env: {},
      })
      expect(Object.values(resolved.defaults).join('\n')).not.toMatch(
        /Library\/|AppData|Python\.framework/,
      )
      if (template.id === 'git-template')
        expect(resolved.fields['git.gitManager'].enum).toEqual(['git', 'package'])
      if (template.id === 'python-template')
        expect(resolved.fields['python.condaEnvName'].value).toBe('envsetup')
    }
  })
})
