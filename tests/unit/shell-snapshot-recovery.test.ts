/**
 * 验证 shell profile 快照与恢复的完整性。
 *
 * 覆盖内容/权限恢复、快照时不存在但后来创建的 profile，以及保留用户后续
 * 添加内容、只删除 EnvSetup 托管块的行为。
 */
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSnapshot, restoreShellConfigs } from '../../src/main/core/snapshot'

const sandbox = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => sandbox.home,
}))
let root: string
let baseDir: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'envsetup-shell-restore-'))
  sandbox.home = root
  baseDir = join(root, 'snapshots')
})
afterEach(async () => rm(root, { recursive: true, force: true }))

describe('complete shell rollback', () => {
  it('captures .profile and restores its contents and permissions', async () => {
    const profile = join(root, '.profile')
    await writeFile(profile, 'export ORIGINAL=yes\n')
    await chmod(profile, 0o640)
    const snapshot = await createSnapshot({
      baseDir,
      taskId: 'shell-test',
      type: 'auto',
      trackedPaths: [],
    })
    expect(snapshot.shellConfigs[profile]).toBeDefined()
    await writeFile(profile, 'changed')
    await chmod(profile, 0o600)
    await restoreShellConfigs(baseDir, snapshot.shellConfigs)
    expect(await readFile(profile, 'utf8')).toBe('export ORIGINAL=yes\n')
    if (process.platform !== 'win32') expect((await stat(profile)).mode & 0o777).toBe(0o640)
  })
  it('removes a new app-created profile and preserves later user additions', async () => {
    const snapshot = await createSnapshot({
      baseDir,
      taskId: 'shell-test',
      type: 'auto',
      trackedPaths: [],
    })
    const profile = join(root, '.profile')
    expect(snapshot.missingShellConfigs).toContain(profile)
    const block =
      '# envsetup: python-env:start\nexport PATH=/new/bin:$PATH\n# envsetup: python-env:end\n'
    await writeFile(profile, block)
    await restoreShellConfigs(baseDir, {}, { missingPaths: snapshot.missingShellConfigs })
    await expect(stat(profile)).rejects.toMatchObject({ code: 'ENOENT' })
    await writeFile(profile, `${block}export USER_ADDED=yes\n`)
    await restoreShellConfigs(baseDir, {}, { missingPaths: snapshot.missingShellConfigs })
    expect(await readFile(profile, 'utf8')).toContain('export USER_ADDED=yes')
    expect(await readFile(profile, 'utf8')).not.toContain('envsetup:')
  })
  it('reports a missing snapshot object as a restoration failure', async () => {
    await expect(
      restoreShellConfigs(baseDir, {
        [join(root, '.profile')]: { hash: 'a'.repeat(64), lines: 1 },
      }),
    ).rejects.toThrow('Shell configuration restore failed')
  })
})
