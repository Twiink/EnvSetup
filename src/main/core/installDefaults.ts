import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

import type { AppPlatform, Primitive, ResolvedTemplate } from './contracts'

/** 工具目录与 EnvSetup 的缓存、日志、快照目录分开。 */
export function applyInstallDefaults(
  template: ResolvedTemplate,
  options: {
    platform?: AppPlatform
    homeDir?: string
    env?: NodeJS.ProcessEnv
    arch?: string
  } = {},
): ResolvedTemplate {
  const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : 'darwin')
  const home = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const path = platform === 'win32' ? win32 : posix
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const programs =
    platform === 'win32' ? path.join(local, 'Programs') : path.join(home, '.local', 'share')
  const data = platform === 'win32' ? local : path.join(home, 'Library', 'Application Support')
  const brew = (options.arch ?? process.arch) === 'x64' ? '/usr/local' : '/opt/homebrew'
  const scoop = env.SCOOP || path.join(home, 'scoop')
  const tool = template.id.replace(/-template$/, '')
  if (
    !['node', 'java', 'python', 'git', 'mysql', 'redis', 'maven'].includes(tool) ||
    template.id !== `${tool}-template`
  )
    return template
  const rootKey = `${tool}.installRootDir`
  const root = (value: string): Record<string, Primitive> => ({ [rootKey]: value })
  const packageRoot = platform === 'win32' ? scoop : brew
  const allChoices: Record<string, Record<string, Record<string, Primitive>>> = {
    node: {
      node: root(programs),
      nvm: root(platform === 'win32' ? path.join(roaming, 'nvm') : path.join(home, '.nvm')),
    },
    java: {
      jdk: root(
        platform === 'win32'
          ? path.join(programs, 'Java')
          : path.join(home, 'Library', 'Java', 'JavaVirtualMachines'),
      ),
      sdkman: root(path.join(home, '.sdkman')),
    },
    python: {
      python: root(
        platform === 'win32'
          ? path.join(programs, 'Python')
          : '/Library/Frameworks/Python.framework/Versions',
      ),
      pkg: root('/Library/Frameworks/Python.framework/Versions'),
      conda: root(path.join(home, 'miniconda3')),
    },
    git: { git: root(programs), homebrew: root(brew), scoop: root(scoop) },
    mysql: { mysql: root(programs), package: root(packageRoot) },
    redis: { redis: root(programs), package: root(packageRoot) },
    maven: { maven: root(programs), package: root(packageRoot) },
  }
  const choices = allChoices[tool]
  const managerField = `${tool}.${tool}Manager`
  const defaults = { ...template.defaults, ...choices[String(template.defaults[managerField])] }
  if (tool === 'node') {
    defaults['node.npmCacheDir'] =
      platform === 'win32' ? path.join(local, 'npm-cache') : path.join(home, '.npm')
    defaults['node.npmGlobalPrefix'] =
      platform === 'win32' ? path.join(roaming, 'npm') : path.join(home, '.local')
  }
  if (tool === 'mysql' || tool === 'redis')
    defaults[`${tool}.dataDir`] = path.join(data, tool === 'mysql' ? 'MySQL' : 'Redis')
  const fields = Object.fromEntries(
    Object.entries(template.fields).map(([key, field]) => [
      key,
      { ...field, value: defaults[key] ?? field.value },
    ]),
  )
  if (tool === 'git')
    fields[managerField].enum = platform === 'darwin' ? ['git', 'homebrew'] : ['git', 'scoop']
  if (tool === 'python') {
    fields[managerField].enum = ['python', 'conda']
    if (platform === 'darwin') fields[rootKey].dependsOn = { field: managerField, equals: 'conda' }
  }
  if (tool === 'node' && platform === 'win32') fields['node.npmGlobalPrefix'].dependsOn = undefined
  if (
    tool === 'git' ||
    tool === 'maven' ||
    (platform === 'darwin' && ['mysql', 'redis'].includes(tool))
  ) {
    const versionField = fields[`${tool}.${tool}Version`]
    if (versionField) versionField.dependsOn = { field: managerField, equals: tool }
  }
  return {
    ...template,
    defaults,
    managerDefaults: { field: managerField, values: choices },
    fields,
  }
}
