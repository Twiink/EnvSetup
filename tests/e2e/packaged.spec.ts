import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { launchChineseApp } from '../helpers/electron'

test('packaged app loads templates, persists bundles and switches language', async () => {
  test.skip(process.env.ENVSETUP_PACKAGED_RUN !== '1', 'Requires a packaged application')
  test.setTimeout(120_000)
  const dataDir = await mkdtemp(join(tmpdir(), 'envsetup-packaged-'))
  const { app, page } = await launchChineseApp(dataDir, {
    ENVSETUP_REAL_RUN: '0',
    ENVSETUP_SKIP_NETWORK_CHECKS: '1',
  })
  try {
    await expect(page.getByRole('heading', { name: '一套选好，一起开工。' })).toBeVisible({
      timeout: 60_000,
    })
    const bootstrap = await page.evaluate(() => window.envSetup.loadBootstrap())
    expect(bootstrap.templates).toHaveLength(7)
    expect(
      bootstrap.templates.every((template) =>
        template.platforms.includes(process.platform as 'darwin' | 'win32' | 'linux'),
      ),
    ).toBe(true)
    await page.getByRole('textbox', { name: '套装名称' }).fill('打包应用测试套装')
    await page.getByRole('button', { name: '保存当前配置' }).click()
    await expect(page.locator('.saved-bundles li')).toHaveCount(1)
    await page.reload()
    await expect(page.locator('.saved-bundles li')).toHaveCount(1)
    await page.getByRole('button', { name: 'English' }).click()
    await expect(page.getByRole('heading', { name: 'Your tools. Ready together.' })).toBeVisible()
  } finally {
    await app.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
