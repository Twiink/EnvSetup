import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('combined task runs through real IPC and restores the workbench after reload', async () => {
  const testInfo = test.info()
  test.setTimeout(120_000)
  const dataDir = await mkdtemp(join(tmpdir(), 'envsetup-bundle-e2e-'))
  const app = await electron.launch({
    args: ['.', '--no-sandbox'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '',
      ENVSETUP_REAL_RUN: '0',
      ENVSETUP_SKIP_NETWORK_CHECKS: '1',
      ENVSETUP_DATA_DIR: dataDir,
    },
  })
  try {
    const page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '一套选好，一起开工。' })).toBeVisible({
      timeout: 60_000,
    })
    await page.screenshot({ path: testInfo.outputPath('combination.png'), fullPage: true })
    await page.getByRole('textbox', { name: '套装名称' }).fill('共享 Java 套装')
    await page.getByRole('button', { name: '保存当前配置' }).click()
    await expect(page.locator('.saved-bundles li')).toHaveCount(1)
    const saved = await page.evaluate(() => window.envSetup.listBundles())
    expect(saved[0].templateIds).toEqual([
      'java-template',
      'maven-template',
      'git-template',
      'mysql-template',
    ])
    const exportedPath = join(dataDir, 'shared.envsetup.json')
    await app.evaluate(({ dialog }, exportedPath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportedPath })
    }, exportedPath)
    await page.getByRole('button', { name: '导出', exact: true }).click()
    await expect(page.getByText('套装已导出', { exact: true })).toBeVisible()
    const exported = JSON.parse(await readFile(exportedPath, 'utf8'))
    expect(exported.values['java.installRootDir']).toBeUndefined()
    expect(exported.schemaVersion).toBe(1)
    await app.evaluate(({ dialog }, exportedPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [exportedPath] })
    }, exportedPath)
    await page.getByRole('button', { name: '导入套装' }).click()
    await expect(page.locator('.saved-bundles li')).toHaveCount(2)
    await page.locator('.saved-bundles li').first().getByRole('button', { name: '删除' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.getByRole('button', { name: '删除套装', exact: true }).click()
    await expect(page.locator('.saved-bundles li')).toHaveCount(1)
    await page.reload()
    await expect(page.locator('.saved-bundles li')).toHaveCount(1)
    await page.screenshot({ path: testInfo.outputPath('saved-bundles.png'), fullPage: true })

    const created = await page.evaluate(
      async ({ dataDir }) => {
        const boot = await window.envSetup.loadBootstrap()
        const templateIds = ['java-template', 'maven-template', 'git-template', 'mysql-template']
        const templates = boot.templates.filter((t) => templateIds.includes(t.id))
        const values = Object.fromEntries(
          templates.flatMap((t) =>
            Object.values(t.fields).map((field) => [
              field.key,
              field.type === 'path'
                ? `${dataDir}/targets/${field.key.replaceAll('.', '-')}`
                : field.value,
            ]),
          ),
        )
        Object.assign(values, {
          'java.javaManager': 'jdk',
          'maven.mavenManager': 'maven',
          'git.gitManager': 'git',
          'mysql.mysqlManager': 'mysql',
          'java.javaVersion': boot.javaLtsVersions[0],
          'maven.mavenVersion': boot.mavenVersions[0],
          'git.gitVersion': boot.gitVersions[0],
          'mysql.mysqlVersion': boot.mysqlVersions[0],
          'redis.redisManager': 'package',
        })
        return window.envSetup.createTask({
          templateId: 'bundle',
          templateIds,
          values,
          locale: 'zh-CN',
          name: 'Java 开发套装',
        })
      },
      { dataDir },
    )
    expect(created.plugins.map((p) => p.pluginId)).toEqual([
      'java-env',
      'maven-env',
      'git-env',
      'mysql-env',
    ])
    expect(created.params['redis.redisManager']).toBeUndefined()
    await page.reload()
    await page.getByRole('button', { name: '安装过程', exact: true }).click()
    await expect(page.getByRole('button', { name: '继续执行未完成的工具' })).toBeVisible({
      timeout: 60_000,
    })
    await page.getByRole('button', { name: '继续执行未完成的工具' }).click()
    await expect(page.getByRole('heading', { name: '安装计划已生成' })).toBeVisible({
      timeout: 60_000,
    })
    await page.screenshot({ path: testInfo.outputPath('installation.png'), fullPage: true })
    await page.getByRole('button', { name: '进入完成工作台' }).click()
    await expect(page.getByRole('heading', { name: '安装计划已准备好。' })).toBeVisible()
    await expect(page.locator('.environment-row')).toHaveCount(4)
    await expect(page.getByRole('button', { name: '打开终端，开始使用' })).toBeDisabled()
    await page.getByRole('button', { name: '复制命令' }).click()
    await expect(page.getByRole('status')).toHaveText('命令已复制')
    await page.screenshot({ path: testInfo.outputPath('workbench.png'), fullPage: true })
    const history = await page.evaluate(() => window.envSetup.listTasks())
    expect(history[0].id).toBe(created.id)
    expect(
      history[0].plugins.every(
        (p) => p.status === 'verified_success' && p.lastResult?.executionMode === 'dry_run',
      ),
    ).toBe(true)
    await expect(
      page.evaluate(
        (taskId) => window.envSetup.verifyInstalledTool({ taskId, pluginId: 'java-env' }),
        created.id,
      ),
    ).rejects.toThrow(/真实安装|real installation/)
    await page.reload()
    await page.getByRole('button', { name: '完成工作台', exact: true }).click()
    await expect(page.getByRole('heading', { name: '安装计划已准备好。' })).toBeVisible({
      timeout: 60_000,
    })
    await page.getByRole('button', { name: '环境管理', exact: true }).click()
    await expect(page.getByRole('heading', { name: '还没有真实安装记录' })).toBeVisible()
    expect(await page.evaluate(() => window.envSetup.listInstallations())).toEqual([])
    const bounds = await app.browserWindow(page)
    await bounds.evaluate((window) => window.setBounds({ width: 400, height: 900 }))
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  } finally {
    await app.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
