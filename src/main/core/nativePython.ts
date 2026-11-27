import { access, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import type { PythonPluginParams } from './contracts'
import { execFileAsync } from './exec'
import { resolvePythonInstallPaths } from './platform'
import { executePlatformCommand } from './elevation'

export const PYTHON_FRAMEWORK = '/Library/Frameworks/Python.framework'
export const pythonSeries = (version: string) => version.split('.').slice(0, 2).join('.')
export const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`
export const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function nativePythonTrackedPaths(input: PythonPluginParams): string[] {
  const paths = resolvePythonInstallPaths(input)
  if (input.platform === 'win32') return [paths.standalonePythonDir]
  return [
    paths.standalonePythonDir,
    ...['Versions/Current', 'Headers', 'Resources', 'Python'].map(
      (part) => `${PYTHON_FRAMEWORK}/${part}`,
    ),
  ]
}

export async function inspectNativePython(
  input: PythonPluginParams,
  allowIncomplete = false,
): Promise<boolean> {
  const paths = resolvePythonInstallPaths(input)
  if (input.platform === 'win32') {
    const series = pythonSeries(input.pythonVersion)
    const { stdout } = await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference='Stop'; foreach ($base in @('HKCU:\\Software\\Python\\PythonCore','HKLM:\\Software\\Python\\PythonCore')) { $key=Join-Path $base ${psQuote(`${series}\\InstallPath`)}; if (Test-Path $key) { (Get-Item $key).GetValue('') } }`,
      ],
      { signal: input.signal },
    )
    const registered = stdout.trim().split(/\r?\n/).filter(Boolean)
    if (
      registered.some(
        (path) =>
          win32.resolve(path).toLowerCase() !==
          win32.resolve(paths.standalonePythonDir).toLowerCase(),
      )
    ) {
      throw new Error(
        `Python ${series} is already registered at another directory. Preserve it or use a separate Conda environment.`,
      )
    }
  }
  try {
    await access(paths.standalonePythonDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if ((await readdir(paths.standalonePythonDir)).length === 0) return false
  const executable = join(
    paths.standalonePythonBinDir,
    input.platform === 'win32' ? 'python.exe' : 'python3',
  )
  let result: { stdout: string; stderr: string }
  try {
    result = await execFileAsync(executable, ['--version'], { signal: input.signal })
  } catch (error) {
    if (allowIncomplete && (error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (`${result.stdout}\n${result.stderr}`.trim() !== `Python ${input.pythonVersion}`) {
    throw new Error(
      'The Python target contains a different version. Its contents have been preserved; choose a different version or environment.',
    )
  }
  return true
}

/** 只安装框架和 pip，PATH 由 EnvSetup 管理，避免改写全局工具链接及用户 profile。 */
export async function withMacPythonChoices<T>(
  installerPath: string,
  action: (choicesPath: string, receipts: string[]) => Promise<T>,
): Promise<T> {
  const temp = await mkdtemp(join(tmpdir(), 'envsetup-python-choices-'))
  try {
    const original = join(temp, 'original.plist')
    const { stdout } = await execFileAsync('/usr/sbin/installer', [
      '-showChoiceChangesXML',
      '-pkg',
      installerPath,
    ])
    await writeFile(original, stdout, { mode: 0o600 })
    const converted = await execFileAsync('/usr/bin/plutil', [
      '-convert',
      'json',
      '-o',
      '-',
      original,
    ])
    const choices = JSON.parse(converted.stdout) as Array<{
      choiceIdentifier: string
      choiceAttribute: string
    }>
    const selected = choices.filter((item) => item.choiceAttribute === 'selected')
    const wanted = (id: string) =>
      /^org\.python\.Python\.(PythonFramework|PythonInstallPip)-\d+\.\d+$/.test(id)
    const receipts = selected
      .filter((item) => wanted(item.choiceIdentifier))
      .map((item) => item.choiceIdentifier)
    if (receipts.length !== 2)
      throw new Error(
        'The official Python installer has an unsupported component layout; no changes were made.',
      )
    const content = selected
      .map(
        (item) =>
          `<dict><key>choiceIdentifier</key><string>${xml(item.choiceIdentifier)}</string><key>choiceAttribute</key><string>selected</string><key>attributeSetting</key><integer>${wanted(item.choiceIdentifier) ? 1 : 0}</integer></dict>`,
      )
      .join('')
    const path = join(temp, 'choices.plist')
    await writeFile(
      path,
      `<?xml version="1.0"?><plist version="1.0"><array>${content}</array></plist>`,
      { mode: 0o600 },
    )
    return await action(path, receipts)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

export function windowsPythonInstallCommand(installer: string, target: string): string {
  const args = [
    '/quiet',
    'InstallAllUsers=0',
    'PrependPath=0',
    'Include_launcher=0',
    'AssociateFiles=0',
    'Shortcuts=0',
    'Include_test=0',
    'Include_dev=1',
    'Include_pip=1',
    'Include_lib=1',
    `TargetDir="${target}"`,
  ]
  return `$ErrorActionPreference='Stop'; $p=Start-Process -FilePath ${psQuote(installer)} -ArgumentList ${psQuote(args.join(' '))} -Wait -PassThru; if ($p.ExitCode -notin @(0,3010)) { throw "Python installer failed: $($p.ExitCode)" }`
}

export function windowsPythonUninstallCommand(installer: string): string {
  return `$ErrorActionPreference='Stop'; if (-not (Test-Path -LiteralPath ${psQuote(installer)})) { throw 'Python uninstaller is missing; preserve this installation and restore its installer before retrying.' }; $p=Start-Process -FilePath ${psQuote(installer)} -ArgumentList '/uninstall /quiet' -Wait -PassThru; if ($p.ExitCode -notin @(0,3010,1605)) { throw "Python uninstall failed: $($p.ExitCode)" }`
}

export function macPythonForgetCommand(receipt: string): string {
  return `if /usr/sbin/pkgutil --pkg-info ${shQuote(receipt)} >/dev/null 2>&1; then /usr/sbin/pkgutil --forget ${shQuote(receipt)}; fi`
}

export async function writeNativePythonOwnership(
  input: PythonPluginParams,
  receipts: string[],
  installerPath?: string,
): Promise<void> {
  const root = resolvePythonInstallPaths(input).standalonePythonDir
  const content = JSON.stringify({
    platform: input.platform,
    version: input.pythonVersion,
    receipts,
  })
  const marker = join(root, '.envsetup-native-python.json')
  if (input.platform === 'win32') await writeFile(marker, content)
  else
    await executePlatformCommand(
      `${installerPath ? `cp ${shQuote(installerPath)} ${shQuote(join(root, '.envsetup-installer.pkg'))} && ` : ''}printf '%s' ${shQuote(content)} > ${shQuote(marker)} && chmod 644 ${shQuote(marker)}`,
      'darwin',
      { elevated: true, signal: input.signal },
    )
}

/** 原生安装必须使用对应卸载机制，不能只删除目录而留下系统登记。 */
export async function nativePythonCleanup(
  root: string,
): Promise<{ commands: string[]; links: string[] } | undefined> {
  let metadata: { platform: string; version: string; receipts: string[] }
  try {
    metadata = JSON.parse(await readFile(join(root, '.envsetup-native-python.json'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!/^\d+\.\d+\.\d+$/.test(metadata.version))
    throw new Error('Invalid native Python installation metadata.')
  if (metadata.platform === 'win32') {
    const installer = join(root, '.envsetup-uninstall.exe')
    await access(installer)
    return { commands: [windowsPythonUninstallCommand(installer)], links: [] }
  }
  const series = pythonSeries(metadata.version)
  if (
    root !== `${PYTHON_FRAMEWORK}/Versions/${series}` ||
    !Array.isArray(metadata.receipts) ||
    metadata.receipts.some(
      (id) =>
        ![
          `org.python.Python.PythonFramework-${series}`,
          `org.python.Python.PythonInstallPip-${series}`,
        ].includes(id),
    )
  )
    throw new Error('Invalid native Python component metadata.')
  const links: string[] = []
  for (const part of ['Versions/Current', 'Headers', 'Resources', 'Python']) {
    const link = `${PYTHON_FRAMEWORK}/${part}`
    try {
      const target = await realpath(link)
      if (target === root || target.startsWith(`${root}/`)) links.push(link)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return { commands: metadata.receipts.map(macPythonForgetCommand), links }
}

export function macPythonCertificateSetup(): string {
  // 与 python.org 的 Install Certificates.command 一致：通过 certifi 提供 OpenSSL 默认信任库。
  return [
    'import os, ssl, subprocess, sys',
    'subprocess.run([sys.executable, "-m", "pip", "install", "--isolated", "--index-url", "https://pypi.org/simple", "--upgrade", "certifi"], check=True)',
    'import certifi',
    'target = ssl.get_default_verify_paths().openssl_cafile',
    'os.makedirs(os.path.dirname(target), exist_ok=True)',
    'if os.path.lexists(target): os.unlink(target)',
    'os.symlink(os.path.relpath(certifi.where(), os.path.dirname(target)), target)',
    'assert ssl.create_default_context().get_ca_certs(), "TLS trust store is empty"',
  ].join('\n')
}

export function pythonDevelopmentCheck(): string {
  return [
    'import pathlib, subprocess, sys, sysconfig, tempfile, venv, ssl, sqlite3, ctypes, zipfile',
    'assert pathlib.Path(sysconfig.get_path("include"), "Python.h").is_file(), "Python development headers missing"',
    'with tempfile.TemporaryDirectory(prefix="envsetup venv ") as folder:',
    '    venv.EnvBuilder(with_pip=True).create(folder)',
    '    executable = pathlib.Path(folder) / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")',
    '    subprocess.run([str(executable), "-m", "pip", "--version"], check=True)',
    '    wheel = pathlib.Path(folder) / "envsetup_probe-1.0-py3-none-any.whl"',
    '    with zipfile.ZipFile(wheel, "w") as archive:',
    '        archive.writestr("envsetup_probe.py", "value = 42\\n")',
    '        archive.writestr("envsetup_probe-1.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: envsetup-probe\\nVersion: 1.0\\n")',
    '        archive.writestr("envsetup_probe-1.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: envsetup\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
    '        archive.writestr("envsetup_probe-1.0.dist-info/RECORD", "")',
    '    subprocess.run([str(executable), "-m", "pip", "install", "--no-index", "--no-deps", str(wheel)], check=True)',
    '    subprocess.run([str(executable), "-c", "import envsetup_probe; assert envsetup_probe.value == 42"], check=True)',
    '    subprocess.run([str(executable), "-c", "import ssl, sqlite3, ctypes; print(\\"venv imports passed\\")"], check=True)',
    'print("Python development environment verified")',
  ].join('\n')
}
