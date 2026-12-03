/**
 * 覆盖打包应用中的真实安装端到端场景。
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import { stopDatabasesInPaths } from '../../src/main/core/databaseService'
import { isLinuxMysqlClientInstalled } from '../../src/main/core/linuxPackages'
import { inspectInstalledPackage } from '../../src/main/core/packageInstall'
import { launchChineseApp } from '../helpers/electron'

const isRealRun = process.env.ENVSETUP_REAL_RUN === '1'
const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'
const isLinux = process.platform === 'linux'
const execFileAsync = promisify(execFile)
const gitPackageVersion = isMac ? '2.33.0' : isLinux ? '2.51.1' : '2.49.1'
const mysqlPackageVersion = '8.4.8'
const redisPackageVersion = '7.4.7'
const mavenPackageVersion = '3.9.11'
const condaPythonVersion = '3.12.10'
const pageInstallRoots = new WeakMap<Page, string>()
const appInstallRoots = new WeakMap<ElectronApplication, string>()

async function freeDatabasePort(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Cannot allocate a database test port'))
        return
      }
      server.close((error) => (error ? reject(error) : resolve(String(address.port))))
    })
  })
}

async function testPathOverrides(page: Page, tool: string): Promise<Record<string, string>> {
  const root = pageInstallRoots.get(page)
  if (!root) throw new Error('Missing isolated install root')
  const overrides = { [`${tool}.installRootDir`]: root }
  if (tool === 'node') {
    overrides['node.npmCacheDir'] = `${root}-cache`
    overrides['node.npmGlobalPrefix'] = `${root}-global`
  }
  if (tool === 'mysql' || tool === 'redis') {
    overrides[`${tool}.dataDir`] = `${root}-${tool}-data`
    overrides[`${tool}.port`] = await freeDatabasePort()
  }
  return overrides
}

async function configureTestPaths(page: Page, tool: string): Promise<void> {
  for (const [key, value] of Object.entries(await testPathOverrides(page, tool))) {
    const input = page.locator(`input[id="${key}"]`)
    if (await input.isVisible()) await input.fill(value)
  }
}

/**
 * 打开组合安装视图并展开折叠的工具列表。
 *
 * 重设计后的首页只展示开发套装，单工具模板按钮位于 `details.more-tools` 内；
 * 未选中任何工具时该区域默认折叠，需要先展开才能点击到目标模板。
 */
async function openBundleSetup(page: Page): Promise<void> {
  await page.getByRole('button', { name: '组合安装', exact: true }).click()
  await page.locator('.bundle-presets').waitFor({ timeout: 60_000 })
  await page.locator('details.more-tools').evaluateAll((details) =>
    details.forEach((element) => {
      ;(element as HTMLDetailsElement).open = true
    }),
  )
}

/** 选中单个工具模板并确保其安装设置区域展开，便于填写隔离路径。 */
async function selectToolTemplate(page: Page, templateName: string): Promise<void> {
  await openBundleSetup(page)
  await expect(page.getByRole('button', { name: templateName })).toBeVisible({ timeout: 15_000 })
  await page.getByRole('button', { name: templateName }).click()
  await page.locator('details.tool-settings').evaluateAll((details) =>
    details.forEach((element) => {
      ;(element as HTMLDetailsElement).open = true
    }),
  )
}

/** 展开“高级操作”区域，露出运行预检、创建任务与开始执行按钮。 */
async function openAdvancedControls(page: Page): Promise<void> {
  await page.locator('details.technical-details').evaluateAll((details) =>
    details.forEach((element) => {
      ;(element as HTMLDetailsElement).open = true
    }),
  )
}

/**
 * 通过高级操作区执行“预检 -> 创建任务 -> 开始执行”并等待终态。
 *
 * 这是分步执行的旧路径，与首页“检查并开始安装”一键流程并存；
 * 它不自动跳转视图，因此可以在同一页面继续断言任务状态。
 */
async function runPrecheckCreateAndStart(page: Page, timeout: number): Promise<void> {
  if (isLinux) timeout = Math.max(timeout, 900_000)
  await openAdvancedControls(page)
  await page.getByRole('button', { name: '运行预检' }).click()
  await expect(page.getByTestId('precheck-level-badge')).toHaveText(/^(通过|警告)$/, {
    timeout: 30_000,
  })
  await page.getByRole('button', { name: '创建任务' }).click()
  await expect(page.getByTestId('task-status-badge')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('task-status-badge')).toContainText(/草稿|就绪|执行中/, {
    timeout: 10_000,
  })
  await page.getByRole('button', { name: '开始执行' }).click()
  await expect(page.getByTestId('task-status-badge')).toContainText(/成功|失败|部分成功|已取消/, {
    timeout,
  })
  await expect(page.getByTestId('task-status-badge')).toHaveText('成功')
}

async function closeRealRunApp(app: ElectronApplication): Promise<void> {
  const root = appInstallRoots.get(app)
  try {
    if (root) await stopDatabasesInPaths([`${root}-mysql-data`, `${root}-redis-data`])
  } finally {
    await app.close()
  }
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

async function dumpTaskLogs(dataDir: string): Promise<void> {
  const tasksDir = path.join(dataDir, 'tasks')
  try {
    const files = await fs.readdir(tasksDir)
    const logFiles = files.filter((f) => f.endsWith('.log'))
    for (const f of logFiles) {
      const content = await fs.readFile(path.join(tasksDir, f), 'utf8')
      console.log(`\n=== Task log: ${f} ===\n${content}\n=== end ${f} ===`)
    }
  } catch {
    console.log(`(no task logs found in ${tasksDir})`)
  }
}

type StoredTaskRecord = {
  snapshotId?: string
  params?: Record<string, unknown>
  plugins?: Array<{
    params?: { installRootDir?: unknown }
    lastResult?: { paths?: Record<string, unknown>; context?: Record<string, unknown> }
  }>
}

async function resolveLatestTaskRecord(dataDir: string): Promise<StoredTaskRecord | undefined> {
  const tasksDir = path.join(dataDir, 'tasks')

  try {
    const taskFiles = (await fs.readdir(tasksDir))
      .filter((file) => file.endsWith('.json'))
      .sort()
      .reverse()

    for (const taskFile of taskFiles) {
      return JSON.parse(
        await fs.readFile(path.join(tasksDir, taskFile), 'utf8'),
      ) as StoredTaskRecord
    }
  } catch {
    return undefined
  }

  return undefined
}

async function resolveTaskInstallRoot(dataDir: string): Promise<string | undefined> {
  const raw = await resolveLatestTaskRecord(dataDir)
  if (!raw) {
    return undefined
  }

  const resultInstallRoot = raw.plugins?.find(
    (plugin) => typeof plugin.lastResult?.paths?.installRootDir === 'string',
  )?.lastResult?.paths?.installRootDir
  if (typeof resultInstallRoot === 'string' && resultInstallRoot.length > 0) {
    return path.resolve(process.cwd(), resultInstallRoot)
  }

  const pluginInstallRoot = raw.plugins?.find(
    (plugin) => typeof plugin.params?.installRootDir === 'string',
  )?.params?.installRootDir
  if (typeof pluginInstallRoot === 'string' && pluginInstallRoot.length > 0) {
    return path.resolve(process.cwd(), pluginInstallRoot)
  }

  const taskInstallRoot = Object.entries(raw.params ?? {}).find(
    ([key, value]) => key.endsWith('.installRootDir') && typeof value === 'string',
  )?.[1]
  if (typeof taskInstallRoot === 'string' && taskInstallRoot.length > 0) {
    return path.resolve(process.cwd(), taskInstallRoot)
  }

  return undefined
}

async function resolveTaskResultPath(
  dataDir: string,
  pathKey: string,
): Promise<string | undefined> {
  const raw = await resolveLatestTaskRecord(dataDir)
  if (!raw) {
    return undefined
  }

  const resultPath = raw.plugins?.find(
    (plugin) => typeof plugin.lastResult?.paths?.[pathKey] === 'string',
  )?.lastResult?.paths?.[pathKey]

  if (typeof resultPath === 'string' && resultPath.length > 0) {
    return path.resolve(process.cwd(), resultPath)
  }

  return undefined
}

async function resolveTaskParamValue(
  dataDir: string,
  paramKey: string,
): Promise<string | undefined> {
  const raw = await resolveLatestTaskRecord(dataDir)
  const value = raw?.params?.[paramKey]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

async function resolveTaskSnapshotId(dataDir: string): Promise<string | undefined> {
  const raw = await resolveLatestTaskRecord(dataDir)
  if (typeof raw?.snapshotId === 'string' && raw.snapshotId.length > 0) {
    return raw.snapshotId
  }

  return undefined
}

function makeInstallRoot(name: string): string {
  return process.env.RUNNER_TEMP
    ? path.join(process.env.RUNNER_TEMP, `envsetup-e2e-${name}`)
    : path.join(os.tmpdir(), `envsetup-e2e-${name}`)
}

function makeDataDir(name: string): string {
  return path.join(process.cwd(), 'test-results', `envsetup-real-${name}-data`)
}

function toCaseSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

async function cleanupInstallRoot(installRoot: string): Promise<void> {
  try {
    await fs.rm(installRoot, { recursive: true, force: true })
  } catch {
    // Real-install E2E should not fail on best-effort local cleanup.
  }
}

async function launchRealRunApp(
  installRoot: string,
): Promise<{ app: ElectronApplication; page: Page; dataDir: string }> {
  const dataDir = makeDataDir(path.basename(installRoot))
  await fs.rm(dataDir, { recursive: true, force: true })
  if (isLinux) await fs.mkdir(path.join(dataDir, 'home'), { recursive: true })
  const { app, page } = await launchChineseApp(dataDir, {
    ENVSETUP_REAL_RUN: '1',
    ...(isLinux ? { HOME: path.join(dataDir, 'home') } : {}),
    ENVSETUP_INSTALL_ROOT: installRoot,
  })
  pageInstallRoots.set(page, installRoot)
  appInstallRoots.set(app, installRoot)
  return { app, page, dataDir }
}

async function createAndStartTask(
  page: Page,
  templateId: string,
  overrides: Record<string, string>,
): Promise<{
  id: string
  status: string
  snapshotId?: string
  pluginStatuses: string[]
  pluginExecutionModes: Array<string | null>
}> {
  overrides = {
    ...overrides,
    ...(await testPathOverrides(page, templateId.replace(/-template$/, ''))),
  }
  return page.evaluate(
    async ({ templateId, overrides }) => {
      const bootstrap = await window.envSetup.loadBootstrap()
      const template = bootstrap.templates.find((entry) => entry.id === templateId)
      if (!template) {
        throw new Error(`Template not found: ${templateId}`)
      }

      const values = Object.fromEntries(
        Object.values(template.fields).map((field) => [field.key, field.value]),
      ) as Record<string, string>

      if ('node.nodeVersion' in values && bootstrap.nodeLtsVersions[0]) {
        values['node.nodeVersion'] = bootstrap.nodeLtsVersions[0]
      }

      if ('java.javaVersion' in values && bootstrap.javaLtsVersions[0]) {
        values['java.javaVersion'] = bootstrap.javaLtsVersions[0]
      }

      if ('python.pythonVersion' in values && bootstrap.pythonVersions[0]) {
        values['python.pythonVersion'] = bootstrap.pythonVersions[0]
      }

      if ('git.gitVersion' in values && bootstrap.gitVersions[0]) {
        values['git.gitVersion'] = bootstrap.gitVersions[0]
      }

      if ('mysql.mysqlVersion' in values && bootstrap.mysqlVersions[0]) {
        values['mysql.mysqlVersion'] = bootstrap.mysqlVersions[0]
      }

      if ('redis.redisVersion' in values && bootstrap.redisVersions[0]) {
        values['redis.redisVersion'] = bootstrap.redisVersions[0]
      }

      if ('maven.mavenVersion' in values && bootstrap.mavenVersions[0]) {
        values['maven.mavenVersion'] = bootstrap.mavenVersions[0]
      }

      Object.assign(values, overrides)

      const task = await window.envSetup.createTask({
        templateId,
        values,
        locale: 'zh-CN',
      })
      const completed = await new Promise<Awaited<ReturnType<typeof window.envSetup.startTask>>>(
        (resolve, reject) => {
          let settled = false
          const timeoutId = window.setTimeout(() => {
            if (settled) {
              return
            }
            settled = true
            window.envSetup.removeTaskProgressListener()
            reject(new Error(`Timed out waiting for task_done: ${task.id}`))
          }, 1_200_000)

          const settle = (nextTask: Awaited<ReturnType<typeof window.envSetup.startTask>>) => {
            if (settled) {
              return
            }
            settled = true
            window.clearTimeout(timeoutId)
            window.envSetup.removeTaskProgressListener()
            resolve(nextTask)
          }

          window.envSetup.onTaskProgress((event) => {
            if (event.taskId === task.id && event.type === 'task_done' && event.taskSnapshot) {
              settle(event.taskSnapshot)
            }
          })

          void (async () => {
            try {
              const started = await window.envSetup.startTask(task.id)
              if (started.status !== 'running') {
                settle(started)
              }
            } catch (error) {
              if (settled) {
                return
              }
              settled = true
              window.clearTimeout(timeoutId)
              window.envSetup.removeTaskProgressListener()
              reject(error)
            }
          })()
        },
      )

      return {
        id: completed.id,
        status: completed.status,
        snapshotId: (completed as typeof completed & { snapshotId?: string }).snapshotId,
        pluginStatuses: completed.plugins.map((plugin) => plugin.status),
        pluginExecutionModes: completed.plugins.map(
          (plugin) => plugin.lastResult?.executionMode ?? null,
        ),
      }
    },
    { templateId, overrides },
  )
}

async function executeRollbackViaApp(page: Page, snapshotId: string, installRoot: string) {
  return page.evaluate(
    async ({ snapshotId, installRoot }) =>
      window.envSetup.executeRollback({
        snapshotId,
        installPaths: [installRoot],
      }),
    { snapshotId, installRoot },
  )
}

async function isHomebrewGitInstalled(): Promise<boolean> {
  return isHomebrewFormulaInstalled('git')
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

async function isScoopGitInstalled(): Promise<boolean> {
  return isScoopPackageInstalled('git')
}

async function isScoopPackageInstalled(packageName: string): Promise<boolean> {
  try {
    await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `$pkg = '${packageName}'; $scoop = $null; $candidate = Join-Path $env:USERPROFILE 'scoop\\shims\\scoop.cmd'; if (Test-Path $candidate) { $scoop = $candidate }; if (-not $scoop) { $scoop = (Get-Command 'scoop.cmd' -ErrorAction SilentlyContinue).Source }; if (-not $scoop) { $scoop = (Get-Command 'scoop' -ErrorAction SilentlyContinue).Source }; if (-not $scoop) { exit 1 }; if (-not $env:SCOOP) { $env:SCOOP = Split-Path (Split-Path $scoop -Parent) -Parent }; $rawPrefix = & $scoop prefix $pkg 2>$null | Select-Object -First 1; if ($rawPrefix) { $prefix = $rawPrefix.ToString().Trim(); if ($prefix -and [System.IO.Path]::IsPathRooted($prefix) -and (Test-Path $prefix)) { exit 0 } }; $roots = @($env:SCOOP); $roots += Join-Path $env:USERPROFILE 'scoop'; $roots = $roots | Select-Object -Unique; foreach ($r in $roots) { $current = Join-Path $r ('apps\\' + $pkg + '\\current'); if (Test-Path $current) { exit 0 }; $dir = Join-Path $r ('apps\\' + $pkg); if (Test-Path $dir) { $vd = Get-ChildItem -Path $dir -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'current' } | Select-Object -First 1; if ($vd) { exit 0 } } }; exit 1`,
    ])
    return true
  } catch {
    return false
  }
}

async function runNodeInstallFlow(page: Page, managerLabel: string) {
  await selectToolTemplate(page, 'Node.js 开发环境')
  await page.locator('select[id="node.nodeManager"]').selectOption({ label: managerLabel })
  await page.locator('select[id="node.nodeVersion"]').selectOption({ index: 0 })
  await configureTestPaths(page, 'node')
  await runPrecheckCreateAndStart(page, 150_000)
}

async function runJavaInstallFlow(page: Page, managerLabel: string) {
  await selectToolTemplate(page, 'Java 开发环境')
  await page.locator('select[id="java.javaManager"]').selectOption({ label: managerLabel })
  await page.locator('select[id="java.javaVersion"]').selectOption({ index: 0 })
  await configureTestPaths(page, 'java')
  await runPrecheckCreateAndStart(page, 300_000)
}

async function runPythonInstallFlow(
  page: Page,
  managerLabel: string,
  timeout = 300_000,
  version?: string,
) {
  await selectToolTemplate(page, 'Python 开发环境')
  await page.locator('select[id="python.pythonManager"]').selectOption({ label: managerLabel })
  await page
    .locator('select[id="python.pythonVersion"]')
    .selectOption(version ? { value: version } : { index: 0 })
  await configureTestPaths(page, 'python')
  await runPrecheckCreateAndStart(page, timeout)
}

async function runGitInstallFlow(page: Page, managerLabel: string) {
  await selectToolTemplate(page, 'Git 版本控制')
  await page.locator('select[id="git.gitManager"]').selectOption({ label: managerLabel })
  const gitVersionSelect = page.locator('select[id="git.gitVersion"]')
  if (await gitVersionSelect.isVisible().catch(() => false)) {
    await gitVersionSelect.selectOption({ index: 0 })
  }
  await configureTestPaths(page, 'git')
  await runPrecheckCreateAndStart(page, 300_000)
}

async function runMysqlInstallFlow(page: Page, managerLabel?: string) {
  await selectToolTemplate(page, 'MySQL 数据库环境')
  if (managerLabel) {
    await page.locator('select[id="mysql.mysqlManager"]').selectOption({ label: managerLabel })
  }
  const mysqlVersionSelect = page.locator('select[id="mysql.mysqlVersion"]')
  if (await mysqlVersionSelect.isVisible().catch(() => false)) {
    await mysqlVersionSelect.selectOption({ index: 0 })
  }
  await configureTestPaths(page, 'mysql')
  await runPrecheckCreateAndStart(page, 300_000)
}

async function runRedisInstallFlow(page: Page, managerLabel?: string) {
  await selectToolTemplate(page, 'Redis 缓存环境')
  if (managerLabel) {
    await page.locator('select[id="redis.redisManager"]').selectOption({ label: managerLabel })
  }
  const redisVersionSelect = page.locator('select[id="redis.redisVersion"]')
  if (await redisVersionSelect.isVisible().catch(() => false)) {
    await redisVersionSelect.selectOption({ index: 0 })
  }
  await configureTestPaths(page, 'redis')
  await runPrecheckCreateAndStart(page, 300_000)
}

async function runMavenInstallFlow(page: Page, managerLabel?: string, selectVersion = true) {
  await selectToolTemplate(page, 'Maven 构建环境')
  if (managerLabel) {
    await page.locator('select[id="maven.mavenManager"]').selectOption({ label: managerLabel })
  }
  const versionSelect = page.locator('select[id="maven.mavenVersion"]')
  if (selectVersion && (await versionSelect.isVisible())) {
    await versionSelect.selectOption({ index: 0 })
  }
  await configureTestPaths(page, 'maven')
  await runPrecheckCreateAndStart(page, 300_000)
}

type RealRollbackCase = {
  name: string
  templateId: string
  buildOverrides: (installRoot: string) => Record<string, string>
  expectInstallRootAfterInstall?: boolean
  verifyInstalledState?: (installRoot: string) => Promise<void>
  verifyRolledBackState?: (installRoot: string) => Promise<void>
}

const realRollbackCases: RealRollbackCase[] = [
  ...(isLinux
    ? [
        {
          name: 'git apt',
          templateId: 'git-template',
          buildOverrides: (installRoot: string) => ({
            'git.gitManager': 'package',
            'git.installRootDir': installRoot,
          }),
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            expect(await inspectInstalledPackage('git', { platform: 'linux' })).toBeDefined()
          },
          verifyRolledBackState: async () => {
            expect(await inspectInstalledPackage('git', { platform: 'linux' })).toBeUndefined()
          },
        },
      ]
    : []),
  {
    name: 'node direct',
    templateId: 'node-template',
    buildOverrides: (installRoot: string) => ({
      'node.nodeManager': 'node',
      'node.installRootDir': installRoot,
      'node.npmCacheDir': `${installRoot}-cache`,
      'node.npmGlobalPrefix': `${installRoot}-global`,
    }),
  },
  {
    name: 'node nvm',
    templateId: 'node-template',
    buildOverrides: (installRoot: string) => ({
      'node.nodeManager': 'nvm',
      'node.installRootDir': installRoot,
      'node.npmCacheDir': `${installRoot}-cache`,
      'node.npmGlobalPrefix': `${installRoot}-global`,
    }),
  },
  {
    name: 'java jdk',
    templateId: 'java-template',
    buildOverrides: (installRoot: string) => ({
      'java.javaManager': 'jdk',
      'java.installRootDir': installRoot,
    }),
  },
  {
    name: 'java sdkman',
    templateId: 'java-template',
    buildOverrides: (installRoot: string) => ({
      'java.javaManager': 'sdkman',
      'java.installRootDir': installRoot,
    }),
  },
  {
    name: 'python direct',
    templateId: 'python-template',
    buildOverrides: (installRoot: string) => ({
      'python.pythonManager': 'python',
      'python.pythonVersion': '3.12.10',
      'python.installRootDir': installRoot,
    }),
  },
  {
    name: 'python conda',
    templateId: 'python-template',
    buildOverrides: (installRoot: string) => ({
      'python.pythonManager': 'conda',
      'python.pythonVersion': condaPythonVersion,
      'python.installRootDir': installRoot,
      'python.condaEnvName': 'base',
    }),
    verifyInstalledState: async (installRoot: string) => {
      await expect(
        fs.access(path.join(installRoot, 'envs', 'envsetup', 'bin', 'python3')),
      ).resolves.toBeUndefined()
    },
  },
  {
    name: 'git direct',
    templateId: 'git-template',
    buildOverrides: (installRoot: string) => ({
      'git.gitManager': 'git',
      'git.installRootDir': installRoot,
    }),
  },
  {
    name: 'mysql direct',
    templateId: 'mysql-template',
    buildOverrides: (installRoot: string) => ({
      'mysql.mysqlManager': 'mysql',
      'mysql.installRootDir': installRoot,
    }),
    verifyInstalledState: async (installRoot: string) => {
      await expect(fs.access(path.join(installRoot, 'mysql'))).resolves.toBeUndefined()
    },
  },
  {
    name: 'maven direct',
    templateId: 'maven-template',
    buildOverrides: (installRoot: string) => ({
      'maven.mavenManager': 'maven',
      'maven.mavenVersion': '3.9.11',
      'maven.installRootDir': installRoot,
    }),
    verifyInstalledState: async (installRoot: string) => {
      await expect(fs.access(path.join(installRoot, 'maven-3.9.11'))).resolves.toBeUndefined()
    },
  },
  {
    name: 'maven package',
    templateId: 'maven-template',
    buildOverrides: (installRoot: string) => ({
      'maven.mavenManager': 'package',
      'maven.mavenVersion': mavenPackageVersion,
      'maven.installRootDir': installRoot,
    }),
    expectInstallRootAfterInstall: false,
    verifyInstalledState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveMavenHomebrewFormula())).toBe(true)
      }
      if (isLinux)
        expect(await inspectInstalledPackage('maven', { platform: 'linux' })).toBeDefined()
      if (isWindows) {
        expect(await isScoopPackageInstalled('maven')).toBe(true)
      }
    },
    verifyRolledBackState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveMavenHomebrewFormula())).toBe(false)
      }
      if (isLinux)
        expect(await inspectInstalledPackage('maven', { platform: 'linux' })).toBeUndefined()
      if (isWindows) {
        expect(await isScoopPackageInstalled('maven')).toBe(false)
      }
    },
  },
  ...(isMac || isLinux
    ? [
        {
          name: 'redis direct',
          templateId: 'redis-template',
          buildOverrides: (installRoot: string) => ({
            'redis.redisManager': 'redis',
            'redis.installRootDir': installRoot,
          }),
          verifyInstalledState: async (installRoot: string) => {
            await expect(
              fs.access(path.join(installRoot, 'redis', 'src', 'redis-server')),
            ).resolves.toBeUndefined()
          },
        },
        {
          name: 'mysql package',
          templateId: 'mysql-template',
          buildOverrides: (installRoot: string) => ({
            'mysql.mysqlManager': 'package',
            'mysql.mysqlVersion': mysqlPackageVersion,
            'mysql.installRootDir': installRoot,
          }),
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            if (isLinux) {
              expect(await inspectInstalledPackage('mysql', { platform: 'linux' })).toBeDefined()
              expect(await isLinuxMysqlClientInstalled({ platform: 'linux' })).toBe(true)
            } else
              expect(
                await isHomebrewFormulaInstalled(resolveMysqlHomebrewFormula(mysqlPackageVersion)),
              ).toBe(true)
          },
          verifyRolledBackState: async () => {
            if (isLinux)
              expect(await inspectInstalledPackage('mysql', { platform: 'linux' })).toBeUndefined()
            else
              expect(
                await isHomebrewFormulaInstalled(resolveMysqlHomebrewFormula(mysqlPackageVersion)),
              ).toBe(false)
          },
        },
        {
          name: 'redis package',
          templateId: 'redis-template',
          buildOverrides: (installRoot: string) => ({
            'redis.redisManager': 'package',
            'redis.redisVersion': redisPackageVersion,
            'redis.installRootDir': installRoot,
          }),
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            if (isLinux)
              expect(await inspectInstalledPackage('redis', { platform: 'linux' })).toBeDefined()
            else expect(await isHomebrewFormulaInstalled(resolveRedisHomebrewFormula())).toBe(true)
          },
          verifyRolledBackState: async () => {
            if (isLinux)
              expect(await inspectInstalledPackage('redis', { platform: 'linux' })).toBeUndefined()
            else expect(await isHomebrewFormulaInstalled(resolveRedisHomebrewFormula())).toBe(false)
          },
        },
      ]
    : []),
  ...(isMac
    ? [
        {
          name: 'git homebrew',
          templateId: 'git-template',
          buildOverrides: (installRoot: string) => ({
            'git.gitManager': 'homebrew',
            'git.gitVersion': gitPackageVersion,
            'git.installRootDir': installRoot,
          }),
          verifyInstalledState: async () => {
            expect(await isHomebrewGitInstalled()).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isHomebrewGitInstalled()).toBe(false)
          },
        },
      ]
    : []),
  ...(isWindows
    ? [
        {
          name: 'redis direct',
          templateId: 'redis-template',
          buildOverrides: (installRoot: string) => ({
            'redis.redisManager': 'redis',
            'redis.installRootDir': installRoot,
          }),
          verifyInstalledState: async (installRoot: string) => {
            await expect(fs.access(path.join(installRoot, 'redis'))).resolves.toBeUndefined()
          },
        },
        {
          name: 'git scoop',
          templateId: 'git-template',
          buildOverrides: (installRoot: string) => ({
            'git.gitManager': 'scoop',
            'git.gitVersion': gitPackageVersion,
            'git.installRootDir': installRoot,
          }),
          verifyInstalledState: async () => {
            expect(await isScoopGitInstalled()).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isScoopGitInstalled()).toBe(false)
          },
        },
        {
          name: 'mysql package',
          templateId: 'mysql-template',
          buildOverrides: (installRoot: string) => ({
            'mysql.mysqlManager': 'package',
            'mysql.mysqlVersion': mysqlPackageVersion,
            'mysql.installRootDir': installRoot,
          }),
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            expect(await isScoopPackageInstalled('mysql')).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isScoopPackageInstalled('mysql')).toBe(false)
          },
        },
        {
          name: 'redis package',
          templateId: 'redis-template',
          buildOverrides: (installRoot: string) => ({
            'redis.redisManager': 'package',
            'redis.redisVersion': redisPackageVersion,
            'redis.installRootDir': installRoot,
          }),
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            expect(await isScoopPackageInstalled('redis')).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isScoopPackageInstalled('redis')).toBe(false)
          },
        },
      ]
    : []),
]

test.describe('real install', () => {
  test.skip(!isRealRun, 'Only runs when ENVSETUP_REAL_RUN=1')
  // Linux covers every supported manager against the packaged binary; macOS/Windows
  // keep their representative smoke cases. Integration tests also cover the complete
  // version matrix, cleanup and reinstallation.

  // ============================================================
  // Node.js
  // ============================================================

  test('node direct install reaches terminal success path', async () => {
    test.skip(!isLinux, 'Full Linux packaged installation coverage')
    test.setTimeout(180_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('node-direct'))
    try {
      await runNodeInstallFlow(page, '直接安装 Node.js')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('node nvm install reaches terminal success path', async () => {
    test.setTimeout(180_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('node-nvm'))
    try {
      await runNodeInstallFlow(page, '使用 nvm 管理 Node.js')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  // ============================================================
  // Java
  // ============================================================

  test('java jdk install reaches terminal success path', async () => {
    test.skip(!isLinux, 'Full Linux packaged installation coverage')
    test.setTimeout(300_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('java-jdk'))
    try {
      await runJavaInstallFlow(page, '直接安装 JDK (Temurin)')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('java sdkman install reaches terminal success path', async () => {
    test.skip(!isLinux, 'Full Linux packaged installation coverage')
    test.setTimeout(isLinux ? 1_200_000 : 600_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('java-sdkman'))
    try {
      await runJavaInstallFlow(page, '使用 SDKMAN 管理 Java')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  // ============================================================
  // Python
  // ============================================================

  test('python conda install reaches terminal success path', async () => {
    test.skip(!isLinux, 'Full Linux packaged installation coverage')
    test.setTimeout(isLinux ? 1_200_000 : 600_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('python-conda'))
    try {
      await runPythonInstallFlow(page, '使用 Miniconda 管理 Python', 600_000, condaPythonVersion)
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('python direct install reaches terminal success path', async () => {
    test.skip(!isLinux, 'Full Linux packaged installation coverage')
    test.setTimeout(isLinux ? 1_200_000 : 600_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('python-direct'))
    try {
      await runPythonInstallFlow(page, '直接安装 Python', isLinux ? 900_000 : 600_000)
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  // ============================================================
  // Git
  // ============================================================

  test('git direct install reaches terminal success path', async () => {
    test.skip(!isLinux, 'Full Linux packaged installation coverage')
    test.setTimeout(isLinux ? 900_000 : 300_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('git-direct'))
    try {
      await runGitInstallFlow(page, '直接安装 Git')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test.skip('git homebrew install reaches terminal success path', async () => {
    test.skip(!isMac, 'Homebrew macOS only')
    test.setTimeout(isLinux ? 1_200_000 : 600_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('git-homebrew'))
    try {
      await runGitInstallFlow(page, '使用 Homebrew 安装 Git')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test.skip('git scoop install reaches terminal success path', async () => {
    test.skip(!isWindows, 'Scoop Windows only')
    test.setTimeout(300_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('git-scoop'))
    try {
      await runGitInstallFlow(page, '使用 Scoop 安装 Git')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  // ============================================================
  // MySQL / Redis / Maven
  // ============================================================

  test('mysql direct install reaches terminal success path', async () => {
    test.setTimeout(isLinux ? 1_200_000 : 600_000)
    const installRoot = makeInstallRoot('mysql-direct')
    const { app, page, dataDir } = await launchRealRunApp(installRoot)
    try {
      await runMysqlInstallFlow(page, '直接安装 MySQL 官方归档')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
      const actualInstallRoot = (await resolveTaskInstallRoot(dataDir)) ?? installRoot
      await expect(fs.access(path.join(actualInstallRoot, 'mysql'))).resolves.toBeUndefined()
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('mysql package install reaches terminal success path', async () => {
    test.setTimeout(300_000)
    const installRoot = makeInstallRoot('mysql-package')
    const linuxPackageInput = { platform: 'linux' } as const
    const linuxBaseline = isLinux
      ? await Promise.all([
          inspectInstalledPackage('mysql', linuxPackageInput),
          isLinuxMysqlClientInstalled(linuxPackageInput),
        ])
      : undefined
    const { app, page, dataDir } = await launchRealRunApp(installRoot)
    try {
      await runMysqlInstallFlow(page, '使用平台包管理器安装')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
      if (linuxBaseline) {
        expect(await inspectInstalledPackage('mysql', linuxPackageInput)).toBeDefined()
        expect(await isLinuxMysqlClientInstalled(linuxPackageInput)).toBe(true)

        // Restore the baseline so the dedicated rollback case can install its own packages.
        const snapshotId = await resolveTaskSnapshotId(dataDir)
        if (!snapshotId) throw new Error(`MySQL package snapshot not found in ${dataDir}`)
        const rollbackResult = await executeRollbackViaApp(page, snapshotId, installRoot)
        expect(rollbackResult).toMatchObject({ success: true, executionMode: 'real_run' })
        await expect(
          Promise.all([
            inspectInstalledPackage('mysql', linuxPackageInput),
            isLinuxMysqlClientInstalled(linuxPackageInput),
          ]),
        ).resolves.toEqual(linuxBaseline)
      } else {
        const selectedVersion =
          (await resolveTaskParamValue(dataDir, 'mysql.mysqlVersion')) ?? mysqlPackageVersion
        expect(
          await (isMac
            ? isHomebrewFormulaInstalled(resolveMysqlHomebrewFormula(selectedVersion))
            : isScoopPackageInstalled('mysql')),
        ).toBe(true)
      }
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('redis direct install reaches terminal success path', async () => {
    test.setTimeout(isLinux ? 1_200_000 : 600_000)
    const installRoot = makeInstallRoot('redis-direct')
    const { app, page, dataDir } = await launchRealRunApp(installRoot)
    try {
      await runRedisInstallFlow(page, '直接安装 Redis 官方发行版')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
      const actualInstallRoot = (await resolveTaskInstallRoot(dataDir)) ?? installRoot
      await expect(fs.access(path.join(actualInstallRoot, 'redis'))).resolves.toBeUndefined()
      if (isWindows) {
        const snapshotId = await resolveTaskSnapshotId(dataDir)
        if (!snapshotId) {
          throw new Error(`Redis direct packaged task snapshot not found in ${dataDir}`)
        }
        const rollbackResult = await executeRollbackViaApp(page, snapshotId, actualInstallRoot)
        expect(rollbackResult.success).toBe(true)
        expect(rollbackResult.executionMode).toBe('real_run')
      }
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('redis package install reaches terminal success path', async () => {
    test.setTimeout(300_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('redis-package'))
    try {
      await runRedisInstallFlow(page, '使用平台包管理器安装')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
      expect(
        await (isLinux
          ? inspectInstalledPackage('redis', { platform: 'linux' }).then(Boolean)
          : isMac
            ? isHomebrewFormulaInstalled(resolveRedisHomebrewFormula())
            : isScoopPackageInstalled('redis')),
      ).toBe(true)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('maven package install reaches terminal success path', async () => {
    test.setTimeout(300_000)
    const { app, page, dataDir } = await launchRealRunApp(makeInstallRoot('maven-package'))
    try {
      await runMavenInstallFlow(page, '使用平台包管理器安装')
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
      expect(
        await (isLinux
          ? inspectInstalledPackage('maven', { platform: 'linux' }).then(Boolean)
          : isMac
            ? isHomebrewFormulaInstalled(resolveMavenHomebrewFormula())
            : isScoopPackageInstalled('maven')),
      ).toBe(true)
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })

  test('maven direct install reaches terminal success path', async () => {
    test.setTimeout(300_000)
    const installRoot = makeInstallRoot('maven-direct')
    const { app, page, dataDir } = await launchRealRunApp(installRoot)
    try {
      await runMavenInstallFlow(page)
      await dumpTaskLogs(dataDir)
      await expect(page.getByText(/^失败$|^Failed$/)).toHaveCount(0)
      const actualMavenDir =
        (await resolveTaskResultPath(dataDir, 'mavenDir')) ??
        path.join((await resolveTaskInstallRoot(dataDir)) ?? installRoot, 'maven-3.9.11')
      await expect(fs.access(actualMavenDir)).resolves.toBeUndefined()
    } finally {
      await dumpTaskLogs(dataDir)
      await closeRealRunApp(app)
    }
  })
})

test.describe('real rollback via built Electron app IPC', () => {
  test.skip(!isRealRun, 'Only runs when ENVSETUP_REAL_RUN=1')

  for (const testCase of realRollbackCases) {
    test(`${testCase.name} restores the installation baseline`, async () => {
      const packagedRollbackCases = new Set([
        'node nvm',
        'mysql direct',
        'mysql package',
        'redis direct',
        'redis package',
        'maven package',
        'maven direct',
      ])
      test.skip(
        !isLinux && !packagedRollbackCases.has(testCase.name),
        'Packaged E2E keeps a small real rollback smoke set; the full manager matrix lives in integration tests.',
      )
      test.setTimeout(isLinux ? 1_200_000 : 600_000)
      const installRoot = makeInstallRoot(`rollback-${toCaseSlug(testCase.name)}`)
      await cleanupInstallRoot(installRoot)

      const { app, page, dataDir } = await launchRealRunApp(installRoot)

      try {
        const started = await createAndStartTask(
          page,
          testCase.templateId,
          testCase.buildOverrides(installRoot),
        )

        expect(started.status).toBe('succeeded')
        expect(started.snapshotId).toBeTruthy()
        expect(started.pluginStatuses).toContain('verified_success')
        expect(started.pluginExecutionModes).toContain('real_run')
        await testCase.verifyInstalledState?.(installRoot)
        const task = await resolveLatestTaskRecord(dataDir)
        const baseline = task?.plugins?.[0]?.lastResult?.context

        const rollbackResult = await executeRollbackViaApp(page, started.snapshotId!, installRoot)

        expect(rollbackResult.success).toBe(true)
        expect(rollbackResult.executionMode).toBe('real_run')
        if (testCase.expectInstallRootAfterInstall !== false) {
          expect(rollbackResult.directoriesRemoved).toBeGreaterThanOrEqual(1)
        }
        await expect(fs.access(installRoot)).rejects.toThrow()
        if (isLinux && testCase.name === 'mysql package') {
          await expect(isLinuxMysqlClientInstalled({ platform: 'linux' })).resolves.toBe(
            baseline?.packageClientExistedBefore === true,
          )
          await expect(fs.access(`${installRoot}-mysql-data`)).rejects.toThrow()
        }
        if (baseline?.packageExistedBefore === true) {
          const tool = testCase.templateId.replace(/-template$/, '') as
            | 'git'
            | 'mysql'
            | 'redis'
            | 'maven'
          const current = await inspectInstalledPackage(tool, {
            platform: isLinux ? 'linux' : isWindows ? 'win32' : 'darwin',
            mysqlVersion: mysqlPackageVersion,
          })
          expect(current?.version).toBe(baseline.packageVersionBefore)
          expect(current?.prefix).toBe(baseline.packagePrefixBefore)
        } else {
          await testCase.verifyRolledBackState?.(installRoot)
        }
      } finally {
        await dumpTaskLogs(dataDir)
        await closeRealRunApp(app)
        await cleanupInstallRoot(installRoot)
      }
    })
  }
})
