import { access } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppPlatform, Primitive, ResolvedTemplate } from './contracts'
import { findExecutable } from './environment'
import { execFileAsync } from './exec'

/**
 * 检查模板在真正执行前所需的“外部运行时”条件。
 *
 * 安装插件自身会准备大部分依赖，但以下情况必须依赖用户机器上已有的工具：
 * - Maven 需要可运行的 JDK（模板未同时安装 Java 时尤其重要）；
 * - macOS 直装 Redis 需要 make 与 Xcode Command Line Tools；
 * - macOS 使用包管理器流时必须已经安装 Homebrew；
 * - Windows 需要 PowerShell，Memurai 直装还需要管理员权限。
 *
 * 返回的错误分为“缺少依赖”和“版本不满足”，与预检层分开呈现，
 * 以便用户确认是补装依赖还是重新选择版本。
 */
export async function inspectRuntimeRequirements(
  template: Pick<ResolvedTemplate, 'plugins'>,
  values: Record<string, Primitive>,
  platform: AppPlatform,
) {
  const dependencyErrors: string[] = []
  const versionErrors: string[] = []
  let elevationRequired = false
  // 插件 ID 由模板字段前缀推导；`has` 让检查只针对当前模板实际选择的工具。
  const has = (id: string) => template.plugins.some((plugin) => plugin.pluginId === `${id}-env`)
  if (has('maven') && has('java')) {
    // 同一任务内安装 Java 时仍要检查版本组合：Maven 3 需要 Java 8+，
    // Maven 4 需要 Java 17+，避免安装完成才发现 Maven 无法运行。
    const major = Number(String(values['java.javaVersion'] ?? '').split('.')[0])
    const required = String(values['maven.mavenVersion'] ?? '').startsWith('4.') ? 17 : 8
    if (!major || major < required)
      versionErrors.push(`Maven requires Java ${required}+, selected Java ${major || 'unknown'}.`)
  }
  const requireCommand = async (command: string, purpose: string) => {
    // 使用环境检测的统一查找逻辑，兼容 PATH、常见安装目录和 Windows 扩展名。
    const executable = await findExecutable([command])
    if (!executable) dependencyErrors.push(`${purpose}: ${command}`)
    return executable
  }
  if (has('maven') && !has('java')) {
    // 优先验证 JAVA_HOME 指向的可执行文件；JAVA_HOME 存在但过期时不直接信任。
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
        // `java -version` 把版本写到 stderr；合并两路输出后兼容不同 JDK 实现。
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
      // Redis 源码编译需要 make 和 clang；xcrun 能同时确认 CLT 是否完整可用。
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
      // 模板可能选择 Homebrew，但机器上尚未安装；先查找 PATH，再检查两个标准前缀。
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
  } else if (platform === 'linux') {
    for (const command of ['sh', 'bash', 'tar', 'curl', 'unzip', 'xz']) {
      await requireCommand(command, 'Linux 安装依赖 / Linux installation requires')
    }
    const sourceTools = [
      has('git') && values['git.gitManager'] === 'git',
      has('redis') && values['redis.redisManager'] === 'redis',
      has('python') && values['python.pythonManager'] === 'python',
    ]
    if (sourceTools.some(Boolean)) {
      await requireCommand('make', '源码编译依赖 / Source builds require')
      await requireCommand('cc', '源码编译依赖 / Source builds require')
    }
    if (
      Object.entries(values).some(([key, value]) => key.endsWith('Manager') && value === 'package')
    ) {
      await requireCommand(
        'apt-get',
        '包管理器安装需要 Debian/Ubuntu / Package installation requires Debian/Ubuntu',
      )
      await requireCommand('dpkg-query', '包基线检测需要 / Package baseline detection requires')
      elevationRequired = true
    }
  } else {
    // Windows 的安装脚本和权限检查全部依赖 PowerShell。
    await requireCommand('powershell', '需要 Windows PowerShell / Windows PowerShell is required')
    if (has('redis') && values['redis.redisManager'] === 'redis') {
      try {
        // 仅 Redis 的 Memurai MSI 安装需要管理员权限；其他 Windows 安装流保持普通用户权限。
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
