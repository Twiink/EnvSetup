/**
 * Real rollback coverage for Node / Java / Python / Git / MySQL / Redis / Maven.
 *
 * These cases complement action-real-cycle-matrix by proving that the
 * post-cleanup snapshot can be restored after a real install mutates the
 * machine state.
 */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type {
  AppPlatform,
  DetectedEnvironment,
  PluginLifecycle,
} from '../../src/main/core/contracts'
import { cleanupDetectedEnvironment } from '../../src/main/core/environment'
import { collectPluginInstallPaths } from '../../src/main/core/installTracking'
import { resolvePythonInstallPaths } from '../../src/main/core/platform'
import { inspectInstalledPackage } from '../../src/main/core/packageInstall'
import { executeRollback } from '../../src/main/core/rollback'
import { createSnapshot, updateSnapshotMeta } from '../../src/main/core/snapshot'
import { createTask, executeTask, loadTask } from '../../src/main/core/task'
import gitEnvPlugin from '../../src/main/plugins/gitEnvPlugin'
import javaEnvPlugin from '../../src/main/plugins/javaEnvPlugin'
import mavenEnvPlugin from '../../src/main/plugins/mavenEnvPlugin'
import mysqlEnvPlugin from '../../src/main/plugins/mysqlEnvPlugin'
import nodeEnvPlugin from '../../src/main/plugins/nodeEnvPlugin'
import pythonEnvPlugin from '../../src/main/plugins/pythonEnvPlugin'
import redisEnvPlugin from '../../src/main/plugins/redisEnvPlugin'
import { sanitizeLog } from '../../src/main/core/logger'
import { preserveRealInstallLogs } from './realInstallDiagnostics'

const execFileAsync = promisify(execFile)
const isRealRun = process.env.ENVSETUP_REAL_RUN === '1'
const isCi = process.env.CI === 'true'
const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'
const isLinux = process.platform === 'linux'
const platform = process.platform as AppPlatform

type RealRollbackTool = 'node' | 'java' | 'python' | 'git' | 'mysql' | 'redis' | 'maven'

function selectCiVersion(tool: RealRollbackTool, fallback: string): string {
  return process.env.ENVSETUP_CI_TOOL === tool && process.env.ENVSETUP_CI_VERSION
    ? process.env.ENVSETUP_CI_VERSION
    : fallback
}

function resolveVersionSeries(version: string, segments = 2): string {
  return version.split('.').slice(0, segments).join('.')
}

function resolveMysqlHomebrewFormula(version?: string): string {
  return version ? `mysql@${resolveVersionSeries(version)}` : 'mysql'
}

function resolveRedisHomebrewFormula(): string {
  return 'redis'
}

function resolveMavenHomebrewFormula(): string {
  return 'maven'
}

const nodeTestVersion = selectCiVersion('node', '20.20.1')
const javaTestVersion = selectCiVersion('java', '21.0.6+7')
const pythonTestVersion = selectCiVersion('python', '3.12.10')
const gitTestVersion = selectCiVersion('git', isMac ? '2.33.0' : isLinux ? '2.51.1' : '2.49.1')
const mysqlTestVersion = selectCiVersion('mysql', '8.4.8')
const redisTestVersion = selectCiVersion('redis', '7.4.7')
const mavenTestVersion = selectCiVersion('maven', '3.9.11')
// Package-manager flows below do not expose every patch version distinctly in CI, so we run them
// on one representative matrix version and keep the other jobs focused on versioned direct installs.
const representativeCiGitScoopVersion = '2.50.1'
const representativeCiMysqlPackageVersion = '8.4.8'
const representativeCiRedisPackageVersion = '7.4.7'
const representativeCiMavenPackageVersion = '3.9.11'

type RealRollbackCase = {
  name: string
  tool: RealRollbackTool
  pluginId: string
  plugin: PluginLifecycle
  templateId: string
  timeout: number
  buildParams: (installRootDir: string, downloadCacheDir: string) => Record<string, string>
  ciVersionGate?: string
  verifyInstalledState?: (installRootDir: string) => Promise<void>
  verifyRolledBackState?: (installRootDir: string) => Promise<void>
}

let tmpDir: string
let tasksDir: string
let snapshotsDir: string
let downloadCacheDir: string
let homeDir: string
let previousHome: string | undefined
let previousScoop: string | undefined

beforeEach(async () => {
  tmpDir = await rmAndMakeTemp('envsetup-real-rb-matrix-')
  tasksDir = join(tmpDir, 'tasks')
  snapshotsDir = join(tmpDir, 'snapshots')
  // 与前置安装矩阵复用已验证的工件，避免回滚场景重新访问 SourceForge 等下载站。
  downloadCacheDir = process.env.ENVSETUP_DOWNLOAD_CACHE_DIR || join(tmpDir, 'download-cache')
  homeDir = join(tmpDir, 'home')
  await mkdir(downloadCacheDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  previousHome = process.env.HOME
  previousScoop = process.env.SCOOP
  process.env.HOME = homeDir
  if (isWindows) process.env.SCOOP = join(homeDir, 'scoop')
})

afterEach(
  async (context) => {
    try {
      if (context.task.result?.state === 'fail') await preserveRealInstallLogs(tasksDir, 'rollback')
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME
      } else {
        process.env.HOME = previousHome
      }

      if (previousScoop === undefined) {
        delete process.env.SCOOP
      } else {
        process.env.SCOOP = previousScoop
      }

      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    }
  },
  isWindows ? 300_000 : 30_000,
)

async function rmAndMakeTemp(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}${Date.now()}-${Math.random().toString(16).slice(2)}`)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  return dir
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

function makeDetection(tool: RealRollbackTool, installRootDir: string): DetectedEnvironment {
  return {
    id: `${tool}:managed_root:test:${installRootDir}`,
    tool,
    kind: 'managed_root',
    path: installRootDir,
    source: 'test',
    cleanupSupported: true,
    cleanupPath: installRootDir,
  }
}

async function executePersistedTaskRollback(
  taskId: string,
  snapshotId: string,
  trackedPaths: string[],
  installPaths?: string[],
) {
  const task = await loadTask(taskId, tasksDir)
  const rollbackCommands = [
    ...new Set(task.plugins.flatMap((plugin) => plugin.lastResult?.rollbackCommands ?? [])),
  ]

  return executeRollback(snapshotsDir, snapshotId, trackedPaths, installPaths, {
    rollbackCommands,
  })
}

async function isHomebrewFormulaInstalled(formula: string): Promise<boolean> {
  try {
    await execFileAsync('sh', [
      '-c',
      `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi; [ -n "$BREW_BIN" ] && "$BREW_BIN" list --versions ${formula} >/dev/null 2>&1`,
    ])
    return true
  } catch {
    return false
  }
}

async function isHomebrewGitInstalled(): Promise<boolean> {
  return isHomebrewFormulaInstalled('git')
}

async function isScoopPackageInstalled(packageName: string): Promise<boolean> {
  try {
    await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `$pkg = '${packageName}'; $scoop = $null; $scoopRoot = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $candidate = Join-Path $scoopRoot 'shims\\scoop.cmd'; if (Test-Path $candidate) { $scoop = $candidate }; if (-not $scoop) { $scoop = (Get-Command 'scoop.cmd' -ErrorAction SilentlyContinue).Source }; if (-not $scoop) { $scoop = (Get-Command 'scoop' -ErrorAction SilentlyContinue).Source }; if (-not $scoop) { exit 1 }; if (-not $env:SCOOP) { $env:SCOOP = Split-Path (Split-Path $scoop -Parent) -Parent }; $rawPrefix = & $scoop prefix $pkg 2>$null | Select-Object -First 1; if ($rawPrefix) { $prefix = $rawPrefix.ToString().Trim(); if ($prefix -and [System.IO.Path]::IsPathRooted($prefix) -and (Test-Path $prefix)) { exit 0 } }; $roots = @($env:SCOOP); $roots += Join-Path $env:USERPROFILE 'scoop'; $roots = $roots | Select-Object -Unique; foreach ($r in $roots) { $current = Join-Path $r ('apps\\' + $pkg + '\\current'); if (Test-Path $current) { exit 0 }; $dir = Join-Path $r ('apps\\' + $pkg); if (Test-Path $dir) { $vd = Get-ChildItem -Path $dir -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'current' } | Select-Object -First 1; if ($vd) { exit 0 } } }; exit 1`,
    ])
    return true
  } catch {
    return false
  }
}

function shouldRunCaseInCi(testCase: RealRollbackCase): boolean {
  if (!isCi) return true
  const ciTool = process.env.ENVSETUP_CI_TOOL
  if (!ciTool) return true
  if (testCase.tool !== ciTool) return false
  const ciVersion = process.env.ENVSETUP_CI_VERSION
  if (testCase.ciVersionGate && ciVersion) {
    return ciVersion === testCase.ciVersionGate
  }
  return true
}

const allRealRollbackCases: RealRollbackCase[] = [
  {
    name: 'Node.js direct',
    tool: 'node',
    pluginId: 'node-env',
    plugin: nodeEnvPlugin,
    templateId: 'node-template',
    timeout: 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      nodeManager: 'node',
      nodeVersion: nodeTestVersion,
      npmCacheDir: join(installRootDir, 'npm-cache'),
      npmGlobalPrefix: join(installRootDir, 'npm-global'),
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(await pathExists(join(installRootDir, `node-v${nodeTestVersion}`))).toBe(true)
    },
  },
  {
    name: 'Node.js nvm',
    tool: 'node',
    pluginId: 'node-env',
    plugin: nodeEnvPlugin,
    templateId: 'node-template',
    timeout: 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      nodeManager: 'nvm',
      nodeVersion: nodeTestVersion,
      npmCacheDir: join(installRootDir, 'npm-cache'),
      npmGlobalPrefix: join(installRootDir, 'npm-global'),
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(await pathExists(join(installRootDir, isWindows ? 'nvm.exe' : 'nvm.sh'))).toBe(true)
    },
  },
  {
    name: 'Java JDK',
    tool: 'java',
    pluginId: 'java-env',
    plugin: javaEnvPlugin,
    templateId: 'java-template',
    timeout: 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      javaManager: 'jdk',
      javaVersion: javaTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(
        await pathExists(join(installRootDir, `java-${javaTestVersion}${isMac ? '.jdk' : ''}`)),
      ).toBe(true)
    },
  },
  {
    name: 'Java SDKMAN',
    tool: 'java',
    pluginId: 'java-env',
    plugin: javaEnvPlugin,
    templateId: 'java-template',
    timeout: 600_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      javaManager: 'sdkman',
      javaVersion: javaTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(await pathExists(join(installRootDir, 'bin', 'sdkman-init.sh'))).toBe(true)
    },
  },
  {
    name: 'Python direct',
    tool: 'python',
    pluginId: 'python-env',
    plugin: pythonEnvPlugin,
    templateId: 'python-template',
    timeout: isLinux ? 900_000 : 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      pythonManager: 'python',
      pythonVersion: pythonTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(
        await pathExists(
          resolvePythonInstallPaths({
            platform,
            installRootDir,
            pythonManager: 'python',
            pythonVersion: pythonTestVersion,
          }).standalonePythonDir,
        ),
      ).toBe(true)
    },
  },
  {
    name: 'Python conda',
    tool: 'python',
    pluginId: 'python-env',
    plugin: pythonEnvPlugin,
    templateId: 'python-template',
    timeout: 600_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      pythonManager: 'conda',
      pythonVersion: pythonTestVersion,
      condaEnvName: 'envsetup-ci',
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(
        await pathExists(join(installRootDir, isWindows ? 'Scripts/conda.exe' : 'bin/conda')),
      ).toBe(true)
    },
  },
  {
    name: 'Git direct',
    tool: 'git',
    pluginId: 'git-env',
    plugin: gitEnvPlugin,
    templateId: 'git-template',
    // macOS 需要挂载 DMG 并展开 pkg，与完整安装矩阵采用相同的时间预算。
    timeout: !isWindows ? 900_000 : 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      gitManager: 'git',
      gitVersion: gitTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(await pathExists(join(installRootDir, 'git'))).toBe(true)
    },
  },
  {
    name: 'Maven direct',
    tool: 'maven',
    pluginId: 'maven-env',
    plugin: mavenEnvPlugin,
    templateId: 'maven-template',
    timeout: 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      mavenManager: 'maven',
      mavenVersion: mavenTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(await pathExists(join(installRootDir, `maven-${mavenTestVersion}`))).toBe(true)
    },
  },
  {
    name: 'Maven package',
    tool: 'maven',
    pluginId: 'maven-env',
    plugin: mavenEnvPlugin,
    templateId: 'maven-template',
    timeout: 300_000,
    ciVersionGate: representativeCiMavenPackageVersion,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      mavenManager: 'package',
      mavenVersion: mavenTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveMavenHomebrewFormula())).toBe(true)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('maven')).toBe(true)
      }
      if (isLinux) expect(await inspectInstalledPackage('maven', { platform })).toBeDefined()
    },
    verifyRolledBackState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveMavenHomebrewFormula())).toBe(false)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('maven')).toBe(false)
      }
      if (isLinux) expect(await inspectInstalledPackage('maven', { platform })).toBeUndefined()
    },
  },
  {
    name: 'MySQL direct',
    tool: 'mysql',
    pluginId: 'mysql-env',
    plugin: mysqlEnvPlugin,
    templateId: 'mysql-template',
    timeout: 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      mysqlManager: 'mysql',
      mysqlVersion: mysqlTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      expect(await pathExists(join(installRootDir, 'mysql'))).toBe(true)
    },
  },
  {
    name: 'Redis direct',
    tool: 'redis',
    pluginId: 'redis-env',
    plugin: redisEnvPlugin,
    templateId: 'redis-template',
    timeout: isWindows ? 600_000 : 300_000,
    buildParams: (installRootDir, cacheDir) => ({
      installRootDir,
      redisManager: 'redis',
      redisVersion: redisTestVersion,
      downloadCacheDir: cacheDir,
    }),
    verifyInstalledState: async (installRootDir) => {
      if (!isWindows) {
        expect(await pathExists(join(installRootDir, 'redis', 'src', 'redis-server'))).toBe(true)
      }
      if (isWindows) {
        expect(await pathExists(join(installRootDir, 'redis'))).toBe(true)
      }
    },
  },
  ...(isMac
    ? [
        {
          name: 'Git Homebrew',
          tool: 'git',
          pluginId: 'git-env',
          plugin: gitEnvPlugin,
          templateId: 'git-template',
          timeout: 600_000,
          buildParams: (installRootDir: string, cacheDir: string) => ({
            installRootDir,
            gitManager: 'homebrew',
            gitVersion: gitTestVersion,
            downloadCacheDir: cacheDir,
          }),
          verifyInstalledState: async () => {
            expect(await isHomebrewGitInstalled()).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isHomebrewGitInstalled()).toBe(false)
          },
        } satisfies RealRollbackCase,
        {
          name: 'MySQL package',
          tool: 'mysql',
          pluginId: 'mysql-env',
          plugin: mysqlEnvPlugin,
          templateId: 'mysql-template',
          timeout: 300_000,
          ciVersionGate: representativeCiMysqlPackageVersion,
          buildParams: (installRootDir: string, cacheDir: string) => ({
            installRootDir,
            mysqlManager: 'package',
            mysqlVersion: mysqlTestVersion,
            downloadCacheDir: cacheDir,
          }),
          verifyInstalledState: async () => {
            expect(
              await isHomebrewFormulaInstalled(resolveMysqlHomebrewFormula(mysqlTestVersion)),
            ).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(
              await isHomebrewFormulaInstalled(resolveMysqlHomebrewFormula(mysqlTestVersion)),
            ).toBe(false)
          },
        } satisfies RealRollbackCase,
        {
          name: 'Redis package',
          tool: 'redis',
          pluginId: 'redis-env',
          plugin: redisEnvPlugin,
          templateId: 'redis-template',
          timeout: 300_000,
          ciVersionGate: representativeCiRedisPackageVersion,
          buildParams: (installRootDir: string, cacheDir: string) => ({
            installRootDir,
            redisManager: 'package',
            redisVersion: redisTestVersion,
            downloadCacheDir: cacheDir,
          }),
          verifyInstalledState: async () => {
            expect(await isHomebrewFormulaInstalled(resolveRedisHomebrewFormula())).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isHomebrewFormulaInstalled(resolveRedisHomebrewFormula())).toBe(false)
          },
        } satisfies RealRollbackCase,
      ]
    : []),
  ...(isWindows
    ? [
        {
          name: 'Git Scoop',
          tool: 'git',
          pluginId: 'git-env',
          plugin: gitEnvPlugin,
          templateId: 'git-template',
          timeout: 300_000,
          ciVersionGate: representativeCiGitScoopVersion,
          buildParams: (installRootDir: string, cacheDir: string) => ({
            installRootDir,
            gitManager: 'scoop',
            gitVersion: gitTestVersion,
            downloadCacheDir: cacheDir,
          }),
          verifyInstalledState: async () => {
            expect(await isScoopPackageInstalled('git')).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isScoopPackageInstalled('git')).toBe(false)
          },
        } satisfies RealRollbackCase,
        {
          name: 'MySQL package',
          tool: 'mysql',
          pluginId: 'mysql-env',
          plugin: mysqlEnvPlugin,
          templateId: 'mysql-template',
          timeout: 300_000,
          buildParams: (installRootDir: string, cacheDir: string) => ({
            installRootDir,
            mysqlManager: 'package',
            mysqlVersion: mysqlTestVersion,
            downloadCacheDir: cacheDir,
          }),
          verifyInstalledState: async () => {
            expect(await isScoopPackageInstalled('mysql')).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isScoopPackageInstalled('mysql')).toBe(false)
          },
        } satisfies RealRollbackCase,
        {
          name: 'Redis package',
          tool: 'redis',
          pluginId: 'redis-env',
          plugin: redisEnvPlugin,
          templateId: 'redis-template',
          timeout: 300_000,
          buildParams: (installRootDir: string, cacheDir: string) => ({
            installRootDir,
            redisManager: 'package',
            redisVersion: redisTestVersion,
            downloadCacheDir: cacheDir,
          }),
          verifyInstalledState: async () => {
            expect(await isScoopPackageInstalled('redis')).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isScoopPackageInstalled('redis')).toBe(false)
          },
        } satisfies RealRollbackCase,
      ]
    : []),
]

if (isLinux) {
  for (const tool of ['git', 'mysql', 'redis'] as const) {
    const plugin = { git: gitEnvPlugin, mysql: mysqlEnvPlugin, redis: redisEnvPlugin }[tool]
    allRealRollbackCases.push({
      name: `${tool} apt`,
      tool,
      pluginId: `${tool}-env`,
      plugin,
      templateId: `${tool}-template`,
      timeout: 600_000,
      buildParams: (installRootDir, cacheDir) => ({
        installRootDir,
        [`${tool}Manager`]: 'package',
        [`${tool}Version`]: {
          git: gitTestVersion,
          mysql: mysqlTestVersion,
          redis: redisTestVersion,
        }[tool],
        downloadCacheDir: cacheDir,
      }),
      verifyInstalledState: async () => {
        expect(await inspectInstalledPackage(tool, { platform })).toBeDefined()
      },
      verifyRolledBackState: async () => {
        expect(await inspectInstalledPackage(tool, { platform })).toBeUndefined()
      },
    })
  }
}

const realRollbackCases = allRealRollbackCases.filter(shouldRunCaseInCi)

describe.skipIf(!isRealRun || realRollbackCases.length === 0)('action real rollback matrix', () => {
  describe.each(realRollbackCases)('$name', (testCase) => {
    it(
      'cleanup existing -> install -> rollback restores post-cleanup state',
      async () => {
        const installRootDir = join(
          tmpDir,
          `${testCase.tool}-${testCase.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-full-cycle`,
        )

        await mkdir(installRootDir, { recursive: true })
        await writeFile(join(installRootDir, 'old.txt'), 'stale')

        await cleanupDetectedEnvironment(makeDetection(testCase.tool, installRootDir))
        expect(await pathExists(installRootDir)).toBe(false)

        const trackedFile = join(tmpDir, 'post-cleanup-state.txt')
        await writeFile(trackedFile, `after-${testCase.tool}-cleanup`)

        const params = testCase.buildParams(installRootDir, downloadCacheDir)
        const toolPaths = collectPluginInstallPaths(testCase.pluginId, params, platform)
        const snapshot = await createSnapshot({
          baseDir: snapshotsDir,
          taskId: `post-${testCase.tool}-cleanup`,
          type: 'auto',
          trackedPaths: [trackedFile, ...toolPaths],
        })
        await updateSnapshotMeta(snapshotsDir, snapshot)

        const task = createTask({
          templateId: testCase.templateId,
          templateVersion: '1.0.0',
          params,
          plugins: [{ pluginId: testCase.pluginId, version: '1.0.0', params }],
        })

        const result = await executeTask({
          task,
          registry: { [testCase.pluginId]: testCase.plugin },
          platform,
          tasksDir,
          dryRun: false,
        })
        const failureDetail = result.plugins
          .map((plugin) =>
            [plugin.pluginId, plugin.errorCode, plugin.error, ...plugin.logs.slice(-20)]
              .filter(Boolean)
              .join('\n'),
          )
          .join('\n')
        expect(result.status, sanitizeLog(failureDetail)).toBe('succeeded')
        expect(result.plugins[0].status).toBe('verified_success')
        await testCase.verifyInstalledState?.(installRootDir)

        await writeFile(trackedFile, 'corrupted-after-install')

        const rollbackResult = await executePersistedTaskRollback(
          task.id,
          snapshot.id,
          [trackedFile, ...toolPaths],
          [installRootDir, ...toolPaths],
        )
        expect(rollbackResult.success).toBe(true)
        expect(rollbackResult.executionMode).toBe('real_run')
        expect(rollbackResult.envVariablesRestored).toBeGreaterThanOrEqual(0)
        expect(await readFile(trackedFile, 'utf8')).toBe(`after-${testCase.tool}-cleanup`)
        expect(await pathExists(installRootDir)).toBe(false)
        for (const toolPath of toolPaths.filter((path) => path !== installRootDir)) {
          const existedBefore =
            toolPath in snapshot.files ||
            toolPath in (snapshot.directories ?? {}) ||
            toolPath in (snapshot.symlinks ?? {})
          expect(await pathExists(toolPath)).toBe(existedBefore)
        }
        const original = result.plugins[0].lastResult
        if (original?.context?.packageExistedBefore) {
          const current = await inspectInstalledPackage(
            testCase.tool as 'git' | 'mysql' | 'redis' | 'maven',
            { ...params, platform },
          )
          expect(current?.version).toBe(original.context.packageVersionBefore)
        } else await testCase.verifyRolledBackState?.(installRootDir)
      },
      testCase.timeout,
    )
  })
})
