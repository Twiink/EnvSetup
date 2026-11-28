import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import type { Snapshot } from './contracts'
import { executePlatformCommand } from './elevation'
import {
  PYTHON_FRAMEWORK,
  pythonSeries,
  shQuote,
  windowsPythonInstallCommand,
  withMacPythonChoices,
} from './nativePython'
import { isCleanupAllowedPath } from './protectedPaths'

/**
 * 快照回滚时恢复 Python 原生安装的系统登记。
 *
 * Windows 的“安装”不只存在于文件系统，还包括产品注册和卸载器；macOS 还包括
 * pkg receipts。直接复制文件无法让系统识别 Python，因此从快照中恢复安装器并
 * 重新执行官方安装/登记流程。只处理位于本次回滚根目录内、且路径合法的标记文件。
 */
export async function restoreNativePythonRegistrations(
  snapshot: Snapshot,
  roots: string[],
  readSnapshotFile: (path: string) => Promise<Buffer>,
): Promise<void> {
  const pathApi = process.platform === 'win32' ? win32 : posix
  for (const path of Object.keys(snapshot.files)) {
    if (pathApi.basename(path) !== '.envsetup-native-python.json') continue
    const root = pathApi.dirname(path)
    // root 必须位于调用方指定的恢复根内，防止快照中伪造的绝对路径触发任意安装。
    const selected = roots.some((candidate) => {
      const child = pathApi.relative(pathApi.resolve(candidate), root)
      return child === '' || (!child.startsWith('..') && !pathApi.isAbsolute(child))
    })
    if (!selected) continue
    const metadata = JSON.parse((await readSnapshotFile(path)).toString('utf8')) as {
      platform: string
      version: string
    }
    if (
      metadata.platform !== process.platform ||
      !/^\d+\.\d+\.\d+$/.test(metadata.version) ||
      !isCleanupAllowedPath(root)
    )
      // 所有权文件来自快照，仍需重新验证平台、版本和路径安全性。
      throw new Error(
        'Cannot restore native Python registration from invalid installation metadata.',
      )
    const windows = metadata.platform === 'win32'
    if (
      !windows &&
      (metadata.platform !== 'darwin' ||
        root !== `${PYTHON_FRAMEWORK}/Versions/${pythonSeries(metadata.version)}`)
    )
      throw new Error('Cannot restore Python outside its official framework location.')
    const source = pathApi.join(
      root,
      windows ? '.envsetup-uninstall.exe' : '.envsetup-installer.pkg',
    )
    if (!snapshot.files[source])
      // 没有官方安装器就只能恢复文件，无法恢复系统登记；此时让回滚显式失败。
      throw new Error(
        'The snapshot lacks the native Python installer required to restore system registration.',
      )
    const temp = await mkdtemp(join(tmpdir(), 'envsetup-python-recovery-'))
    try {
      const installer = join(temp, windows ? 'python-installer.exe' : 'python-installer.pkg')
      await writeFile(installer, await readSnapshotFile(source), { mode: 0o600 })
      if (windows)
        // Windows 安装器可从快照恢复后的 root 重新登记产品信息。
        await executePlatformCommand(windowsPythonInstallCommand(installer, root), 'win32')
      else
        await withMacPythonChoices(installer, async (choices) => {
          // 再次生成选择文件，避免直接使用快照中的旧 pkg 布局而不校验。
          await executePlatformCommand(
            `/usr/sbin/installer -pkg ${shQuote(installer)} -applyChoiceChangesXML ${shQuote(choices)} -target /`,
            'darwin',
            { elevated: true },
          )
        })
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
}
