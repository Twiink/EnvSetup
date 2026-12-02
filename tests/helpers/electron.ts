import { access, readdir } from 'node:fs/promises'
import { join } from 'node:path'

/** 显式指定打包模式时必须找到产物，禁止静默回退到开发 Electron。 */
export async function resolvePackagedExecutable(): Promise<string | undefined> {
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
