import { access } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppPlatform, Primitive, ResolvedTemplate } from './contracts'
import { findExecutable } from './environment'
import { execFileAsync } from './exec'

export async function inspectRuntimeRequirements(
  template: Pick<ResolvedTemplate, 'plugins'>,
  values: Record<string, Primitive>,
  platform: AppPlatform,
) {
  const dependencyErrors: string[] = []
  const versionErrors: string[] = []
  let elevationRequired = false
  const has = (id: string) => template.plugins.some((plugin) => plugin.pluginId === `${id}-env`)
  if (has('maven') && has('java')) {
    const major = Number(String(values['java.javaVersion'] ?? '').split('.')[0])
    const required = String(values['maven.mavenVersion'] ?? '').startsWith('4.') ? 17 : 8
    if (!major || major < required)
      versionErrors.push(`Maven requires Java ${required}+, selected Java ${major || 'unknown'}.`)
  }
  const requireCommand = async (command: string, purpose: string) => {
    const executable = await findExecutable([command])
    if (!executable) dependencyErrors.push(`${purpose}: ${command}`)
    return executable
  }
  if (has('maven') && !has('java')) {
    let java: string | undefined
    if (process.env.JAVA_HOME) {
      java = join(process.env.JAVA_HOME, 'bin', platform === 'win32' ? 'java.exe' : 'java')
      try {
        await access(java)
      } catch {
        java = undefined
      }
    }
    java ??= await findExecutable(['java'])
    if (!java)
      dependencyErrors.push(
        'Maven 需要先安装 JDK，并设置 JAVA_HOME / Maven requires a JDK and JAVA_HOME.',
      )
    else {
      try {
        const output = await execFileAsync(java, ['-version'], { timeout: 10_000 })
        const match = `${output.stdout}\n${output.stderr}`.match(
          /(?:version\s+"|(?:openjdk|java)\s+)(\d+)(?:\.(\d+))?/i,
        )
        const major = Number(match?.[1]) === 1 ? Number(match?.[2]) : Number(match?.[1])
        const required = String(values['maven.mavenVersion'] ?? '').startsWith('4.') ? 17 : 8
        if (!major || major < required)
          versionErrors.push(
            `Maven requires Java ${required}+, detected ${major || 'unknown'} (${java}).`,
          )
      } catch {
        dependencyErrors.push(`无法运行 Java / Cannot run Java: ${java}`)
      }
    }
  }
  if (platform === 'darwin') {
    if (has('redis') && values['redis.redisManager'] === 'redis') {
      await requireCommand('make', 'Redis 编译需要 make / Redis build requires make')
      try {
        await execFileAsync('/usr/bin/xcrun', ['--find', 'clang'], { timeout: 10_000 })
      } catch {
        dependencyErrors.push(
          'Redis 需要 Xcode Command Line Tools；请运行 xcode-select --install。',
        )
      }
    }
    if (has('python') && values['python.pythonManager'] !== 'conda') elevationRequired = true
    if (
      Object.entries(values).some(
        ([key, value]) =>
          key.endsWith('Manager') && ['package', 'homebrew'].includes(String(value)),
      )
    ) {
      const brew = await findExecutable(['brew'])
      if (!brew) {
        let found = false
        for (const candidate of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
          try {
            await access(candidate)
            found = true
            break
          } catch {
            /* 检查另一个标准目录。 */
          }
        }
        if (!found)
          dependencyErrors.push(
            '请先安装 Homebrew，再选择包管理器安装 / Install Homebrew before using this installation method.',
          )
      }
    }
  } else {
    await requireCommand('powershell', '需要 Windows PowerShell / Windows PowerShell is required')
    if (has('redis') && values['redis.redisManager'] === 'redis') {
      try {
        const { stdout } = await execFileAsync(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
          ],
          { timeout: 10_000 },
        )
        elevationRequired = stdout.trim().toLowerCase() !== 'true'
      } catch {
        dependencyErrors.push(
          '无法检查 Windows 管理员权限 / Unable to check Windows administrator privileges.',
        )
      }
    }
  }
  return { dependencyErrors, versionErrors, elevationRequired }
}
