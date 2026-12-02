import { access, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { _electron as electron, expect } from '@playwright/test'

const require = createRequire(import.meta.url)

/** 显式指定打包模式时必须找到产物，禁止静默回退到开发 Electron。 */
async function resolvePackagedExecutable(): Promise<string | undefined> {
  if (process.env.ENVSETUP_ELECTRON_EXECUTABLE) return process.env.ENVSETUP_ELECTRON_EXECUTABLE
  if (process.env.ENVSETUP_PACKAGED_RUN !== '1') return undefined
  const dist = join(process.cwd(), 'dist')
  if (process.platform === 'linux') {
    const executable = join(dist, 'linux-unpacked', 'envsetup')
    await access(executable)
    return executable
  }
  const entries = await readdir(dist, { withFileTypes: true })
  if (process.platform === 'win32') {
    const unpacked = entries.find(
      (entry) =>
        entry.isDirectory() && entry.name.startsWith('win') && entry.name.endsWith('unpacked'),
    )
    if (unpacked) {
      const binaries = await readdir(join(dist, unpacked.name))
      const executable = binaries.find(
        (name) => name.endsWith('.exe') && !name.toLowerCase().includes('crashpad'),
      )
      if (executable) return join(dist, unpacked.name, executable)
    }
  }
  if (process.platform === 'darwin') {
    for (const entry of entries.filter(
      (entry) => entry.isDirectory() && entry.name.startsWith('mac'),
    )) {
      const bundles = await readdir(join(dist, entry.name))
      const bundle = bundles.find((name) => name.endsWith('.app'))
      if (!bundle) continue
      const directory = join(dist, entry.name, bundle, 'Contents', 'MacOS')
      const [binary] = await readdir(directory)
      if (binary) return join(directory, binary)
    }
  }
  throw new Error(`Packaged ${process.platform} executable not found under ${dist}`)
}

export async function launchChineseApp(dataDir: string, overrides: NodeJS.ProcessEnv) {
  const packagedExecutable = await resolvePackagedExecutable()
  const executablePath = packagedExecutable ?? (require('electron') as string)
  await access(executablePath)
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...overrides, ENVSETUP_DATA_DIR: dataDir }).filter(
      (entry): entry is [string, string] =>
        entry[0].toUpperCase() !== 'ELECTRON_RUN_AS_NODE' && entry[1] !== undefined,
    ),
  )
  const app = await electron.launch({
    cwd: process.cwd(),
    executablePath,
    args: [
      ...(packagedExecutable ? [] : [process.cwd()]),
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    ],
    env,
  })
  try {
    if (process.env.ENVSETUP_PACKAGED_RUN === '1') {
      expect(await app.evaluate(({ app }) => app.isPackaged)).toBe(true)
    }
    const page = await app.firstWindow()
    // The renderer persists its current locale. Use the UI after it mounts so an initial
    // locale effect cannot overwrite a test's write to localStorage.
    await page.getByRole('button', { name: /^(English|简体中文)$/ }).waitFor()
    const switchToChinese = page.getByRole('button', { name: '简体中文', exact: true })
    if (await switchToChinese.isVisible()) await switchToChinese.click()
    await expect(page.getByRole('button', { name: 'English', exact: true })).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    return { app, page }
  } catch (error) {
    await app.close().catch(() => undefined)
    throw error
  }
}
