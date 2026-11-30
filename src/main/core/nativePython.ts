/**
 * python.org 原生安装器的受控操作。
 *
 * Windows 的完整安装器只安装当前用户、固定目标目录，并保留卸载器；
 * macOS 的 .pkg 使用 `installer` 选择组件，只装框架与 pip，避免写入
 * `/usr/local/bin` 等全局链接。两者都必须在安装目录写入 EnvSetup 所有权标记，
 * 以便后续清理时走官方卸载/receipts 流程，而不是直接 `rm -rf`。
 */

import { access, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import type { PythonPluginParams } from './contracts'
import { execFileAsync } from './exec'
import { resolvePythonInstallPaths } from './platform'
import { executePlatformCommand } from './elevation'

/** macOS 官方 Python 固定安装框架；清理/回滚只允许在此根下操作。 */
export const PYTHON_FRAMEWORK = '/Library/Frameworks/Python.framework'
/** 返回 Python 的 `major.minor` 系列，例如 3.13.4 -> 3.13。 */
export const pythonSeries = (version: string) => version.split('.').slice(0, 2).join('.')
/** PowerShell 单引号转义。 */
export const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`
/** POSIX 单引号转义。 */
export const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
/** XML 文本/属性转义，用于生成 macOS choices plist。 */
const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * 返回原生 Python 安装及共享框架链接组成的快照路径。
 *
 * macOS 的 `Current`、`Headers`、`Resources`、`Python` 是框架入口链接；
 * 快照它们可以恢复安装前的链接状态，但不能把它们当作可单独删除的目录。
 */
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

/**
 * 检查目标已安装的 Python 是否完整、版本是否一致。
 *
 * Windows 额外读取 HKCU/HKLM 的 PythonCore 注册表，若同一系列已登记到
 * 不同的现存目录则拒绝安装，避免两个安装器互相覆盖；已删除目录的残留登记
 * 不算现存安装，8.3 路径与目录链接按真实路径比较。目录存在但解释器缺失时，
 * `allowIncomplete` 决定是继续修复还是报错。
 */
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
    const normalize = (path: string) => win32.resolve(path).toLowerCase()
    const canonicalPath = async (path: string): Promise<string | undefined> => {
      try {
        return normalize(await realpath(path))
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
          return undefined
        throw error
      }
    }
    const target = normalize(paths.standalonePythonDir)
    const realTarget = await canonicalPath(paths.standalonePythonDir)
    for (const path of registered) {
      if (normalize(path) === target) continue
      const realRegistered = await canonicalPath(path)
      if (!realRegistered || realRegistered === realTarget) continue
      // 保留确实存在的外部安装；不能仅因旧任务留下的悬空登记而阻止重装。
      throw new Error(
        `Python ${series} is already registered at another directory: ${path}. Preserve it or use a separate Conda environment.`,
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

/**
 * 调用 macOS `installer` 前生成最小组件选择文件。
 *
 * 先读取官方 pkg 的全部 selected 组件，只勾选 PythonFramework 与 PythonInstallPip；
 * 如果组件布局与预期不一致则直接失败，绝不把未知组件也装上。
 * 选择的组件 ID 会写入所有权元数据，清理时据此执行 `pkgutil --forget`。
 */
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

/**
 * 生成 Windows 官方 Python 静默安装命令。
 *
 * 关键选项：当前用户安装、不自动改 PATH、不创建 launcher/快捷方式、包含 pip
 * 和开发头文件；退出码 3010（需要重启）也视为成功。
 */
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
    '/log',
    `"${target}-install.log"`,
    `TargetDir="${target}"`,
  ]
  // 保留安装器的原始错误行，远程失败日志可直接定位缺失的 MSI/文件。
  return `$ErrorActionPreference='Stop'; $logPath=${psQuote(`${target}-install.log`)}; New-Item -ItemType Directory -Force -Path (Split-Path -Parent $logPath) | Out-Null; $p=Start-Process -FilePath ${psQuote(installer)} -ArgumentList ${psQuote(args.join(' '))} -Wait -PassThru; if ($p.ExitCode -notin @(0,3010)) { $details = if (Test-Path -LiteralPath $logPath) { (Get-Content -LiteralPath $logPath | Select-String -Pattern 'Error 0x|Failed to|error [0-9]+' | Select-Object -Last 8) -join [Environment]::NewLine }; throw "Python installer failed: $($p.ExitCode). $details" }`
}

/** 调用安装器目录中保留的卸载器；卸载器缺失时拒绝猜测删除方式。 */
export function windowsPythonUninstallCommand(installer: string): string {
  return `$ErrorActionPreference='Stop'; if (-not (Test-Path -LiteralPath ${psQuote(installer)})) { throw 'Python uninstaller is missing; preserve this installation and restore its installer before retrying.' }; $p=Start-Process -FilePath ${psQuote(installer)} -ArgumentList '/uninstall /quiet' -Wait -PassThru; if ($p.ExitCode -notin @(0,3010,1605)) { throw "Python uninstall failed: $($p.ExitCode)" }`
}

/** 仅当 pkg receipt 存在时执行 forget，重复清理不会报错。 */
export function macPythonForgetCommand(receipt: string): string {
  return `if /usr/sbin/pkgutil --pkg-info ${shQuote(receipt)} >/dev/null 2>&1; then /usr/sbin/pkgutil --forget ${shQuote(receipt)}; fi`
}

/**
 * 在安装根写下 EnvSetup 所有权标记，并保留卸载所需的官方安装器。
 *
 * macOS 安装目录属于系统框架，写入需要提权；Windows 只写当前用户目录。
 */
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

/**
 * 读取所有权标记并生成官方卸载步骤。
 *
 * 返回的 `links` 是 macOS 框架中指向当前版本的链接，调用方只能在确认目标
 * 位于本安装根后再删除。元数据不完整或路径不符合官方框架布局时拒绝清理。
 */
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

/**
 * 生成 macOS 证书配置脚本。
 *
 * 使用隔离的 pip 安装 certifi，再把 OpenSSL 默认 CA 文件指向 certifi 的
 * 包内路径；这样新终端和 Python 进程都能使用一致的信任库。
 */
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

/**
 * 生成安装后的 Python 功能验证脚本。
 *
 * 不仅运行 `--version`，还创建临时 venv、离线构建并安装一个最小 wheel，
 * 再导入 ssl/sqlite3/ctypes 等标准原生模块，覆盖常见安装器“能启动但缺开发组件”的问题。
 */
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
