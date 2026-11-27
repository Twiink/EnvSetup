import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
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

/** 文件恢复前重建原生安装登记；文件备份不能替代 Windows 产品注册和 macOS receipts。 */
export async function restoreNativePythonRegistrations(
  snapshot: Snapshot,
  roots: string[],
  readSnapshotFile: (path: string) => Promise<Buffer>,
): Promise<void> {
  for (const path of Object.keys(snapshot.files)) {
    if (basename(path) !== '.envsetup-native-python.json') continue
    const root = dirname(path)
    const selected = roots.some((candidate) => {
      const child = relative(resolve(candidate), root)
      return child === '' || (!child.startsWith('..') && !isAbsolute(child))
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
    const source = join(root, windows ? '.envsetup-uninstall.exe' : '.envsetup-installer.pkg')
    if (!snapshot.files[source])
      throw new Error(
        'The snapshot lacks the native Python installer required to restore system registration.',
      )
    const temp = await mkdtemp(join(tmpdir(), 'envsetup-python-recovery-'))
    try {
      const installer = join(temp, windows ? 'python-installer.exe' : 'python-installer.pkg')
      await writeFile(installer, await readSnapshotFile(source), { mode: 0o600 })
      if (windows)
        await executePlatformCommand(windowsPythonInstallCommand(installer, root), 'win32')
      else
        await withMacPythonChoices(installer, async (choices) => {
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
