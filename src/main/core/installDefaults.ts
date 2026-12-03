import { currentAppPlatform } from './contracts'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

import type { AppPlatform, Primitive, ResolvedTemplate } from './contracts'
import { DEFAULT_LINUX_CONDA_ENV_NAME } from './platform'

/**
 * 根据操作系统、架构和当前用户目录补齐内置模板的安装路径。
 *
 * 模板 JSON 只描述“草案”，这里负责把平台相关的默认值投影到字段系统：
 * - 不同安装方式（直装、nvm、SDKMAN、Conda、Homebrew、Scoop）对应不同根目录；
 * - 切换安装方式时，UI 通过 `managerDefaults` 同步替换仍使用默认值的字段；
 * - 包管理器安装不暴露自定义根目录，版本选择也只对实际使用所选版本的流生效。
 *
 * 工具安装目录与应用自身的数据目录严格分离；显式环境变量（如 `LOCALAPPDATA`、
 * `APPDATA`、`SCOOP`）优先，便于测试和受限账户环境复现真实布局。
 */
export function applyInstallDefaults(
  template: ResolvedTemplate,
  options: {
    platform?: AppPlatform
    homeDir?: string
    env?: NodeJS.ProcessEnv
    arch?: string
  } = {},
): ResolvedTemplate {
  const platform = options.platform ?? currentAppPlatform()
  const home = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  // 使用目标平台的 path 实现而不是宿主平台，使测试可以在任意系统验证另一平台布局。
  const path = platform === 'win32' ? win32 : posix
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const programs =
    platform === 'win32' ? path.join(local, 'Programs') : path.join(home, '.local', 'share')
  const data =
    platform === 'win32'
      ? local
      : platform === 'linux'
        ? env.XDG_DATA_HOME || path.join(home, '.local', 'share')
        : path.join(home, 'Library', 'Application Support')
  const brew = (options.arch ?? process.arch) === 'x64' ? '/usr/local' : '/opt/homebrew'
  const scoop = env.SCOOP || path.join(home, 'scoop')
  const tool = template.id.replace(/-template$/, '')
  // 本函数只处理七个内置模板；导入插件的路径由 manifest/字段定义自行决定。
  if (
    !['node', 'java', 'python', 'git', 'mysql', 'redis', 'maven'].includes(tool) ||
    template.id !== `${tool}-template`
  )
    return template
  const rootKey = `${tool}.installRootDir`
  const root = (value: string): Record<string, Primitive> => ({ [rootKey]: value })
  // Homebrew/Scoop 不消费自定义安装根目录，但仍保留用于展示管理器自身位置。
  const packageRoot = platform === 'win32' ? scoop : platform === 'linux' ? '/usr' : brew
  // 安装方式 -> 根目录默认值的映射，最终暴露给渲染层用于联动切换。
  const allChoices: Record<string, Record<string, Record<string, Primitive>>> = {
    node: {
      node: root(programs),
      nvm: root(platform === 'win32' ? path.join(roaming, 'nvm') : path.join(home, '.nvm')),
    },
    java: {
      jdk: root(
        platform === 'win32'
          ? path.join(programs, 'Java')
          : platform === 'linux'
            ? path.join(programs, 'java')
            : path.join(home, 'Library', 'Java', 'JavaVirtualMachines'),
      ),
      sdkman: root(path.join(home, '.sdkman')),
    },
    python: {
      python: root(
        platform === 'win32'
          ? path.join(programs, 'Python')
          : platform === 'linux'
            ? path.join(programs, 'python')
            : '/Library/Frameworks/Python.framework/Versions',
      ),
      ...(platform === 'darwin'
        ? { pkg: root('/Library/Frameworks/Python.framework/Versions') }
        : {}),
      conda: {
        ...root(path.join(home, 'miniconda3')),
        ...(platform === 'linux' ? { 'python.condaEnvName': DEFAULT_LINUX_CONDA_ENV_NAME } : {}),
      },
    },
    git: { git: root(programs), homebrew: root(brew), scoop: root(scoop), package: root('/usr') },
    mysql: { mysql: root(programs), package: root(packageRoot) },
    redis: { redis: root(programs), package: root(packageRoot) },
    maven: { maven: root(programs), package: root(packageRoot) },
  }
  const choices = allChoices[tool]
  if (platform === 'linux' && (tool === 'mysql' || tool === 'redis')) {
    // apt 的系统服务可能使用标准端口；应用管理的独立实例使用另一个默认端口。
    choices.package[`${tool}.port`] = tool === 'mysql' ? '13306' : '16379'
    choices[tool][`${tool}.port`] = tool === 'mysql' ? '3306' : '6379'
  }
  const managerField = `${tool}.${tool}Manager`
  // 先合并模板原默认值，再用当前安装方式覆盖根目录。
  const defaults = { ...template.defaults, ...choices[String(template.defaults[managerField])] }
  if (tool === 'node') {
    // 直装 Node 的 npm 全局目录独立于管理器；npm 默认缓存始终放在用户缓存目录。
    defaults['node.npmCacheDir'] =
      platform === 'win32' ? path.join(local, 'npm-cache') : path.join(home, '.npm')
    defaults['node.npmGlobalPrefix'] =
      platform === 'win32' ? path.join(roaming, 'npm') : path.join(home, '.local')
  }
  if (tool === 'mysql' || tool === 'redis')
    // 数据库数据和配置文件跟随平台用户数据目录，不写进工具的可执行文件目录。
    defaults[`${tool}.dataDir`] = path.join(data, tool === 'mysql' ? 'MySQL' : 'Redis')
  const fields = Object.fromEntries(
    Object.entries(template.fields).map(([key, field]) => [
      key,
      { ...field, value: defaults[key] ?? field.value },
    ]),
  )
  if (tool === 'git')
    // Git 的包管理器随平台切换为 Homebrew、apt 或 Scoop。
    fields[managerField].enum =
      platform === 'darwin'
        ? ['git', 'homebrew']
        : platform === 'linux'
          ? ['git', 'package']
          : ['git', 'scoop']
  if (tool === 'python') {
    // macOS 官方 .pkg 固定安装到系统框架目录；只有 Conda 允许选择独立根目录。
    fields[managerField].enum = ['python', 'conda']
    if (platform === 'darwin') fields[rootKey].dependsOn = { field: managerField, equals: 'conda' }
  }
  if (tool === 'node' && platform === 'win32') fields['node.npmGlobalPrefix'].dependsOn = undefined
  if (
    tool === 'git' ||
    tool === 'maven' ||
    (platform !== 'win32' && ['mysql', 'redis'].includes(tool))
  ) {
    const versionField = fields[`${tool}.${tool}Version`]
    // 包管理器公式决定实际补丁版本，因此这些安装流隐藏“补丁版本”字段；
    // 选择直装时字段重新生效，值仍保留在表单中。
    if (versionField) versionField.dependsOn = { field: managerField, equals: tool }
  }
  return {
    ...template,
    defaults,
    managerDefaults: { field: managerField, values: choices },
    fields,
  }
}
