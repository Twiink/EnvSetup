import type { InstallTask, TaskPluginSnapshot } from '../main/core/contracts'

export const TOOL_NAMES: Record<string, string> = {
  'node-env': 'Node.js',
  'java-env': 'Java',
  'python-env': 'Python',
  'git-env': 'Git',
  'mysql-env': 'MySQL',
  'redis-env': 'Redis',
  'maven-env': 'Maven',
}
export const TOOL_MARKS: Record<string, string> = {
  'node-env': 'JS',
  'java-env': 'Jv',
  'python-env': 'Py',
  'git-env': 'Git',
  'mysql-env': 'My',
  'redis-env': 'Re',
  'maven-env': 'Mv',
}
export const TOOL_COMMANDS: Record<string, string> = {
  'node-env': 'node --version',
  'java-env': 'java -version',
  'python-env': 'python --version',
  'git-env': 'git --version',
  'mysql-env': 'mysql --version',
  'redis-env': 'redis-server --version',
  'maven-env': 'mvn --version',
}
export const toolName = (pluginId: string) => TOOL_NAMES[pluginId] ?? pluginId
export const isPlan = (task?: InstallTask) =>
  Boolean(task?.plugins.some((plugin) => plugin.lastResult?.executionMode === 'dry_run'))
export const isRealSuccess = (plugin: TaskPluginSnapshot) =>
  plugin.status === 'verified_success' &&
  plugin.lastResult?.executionMode === 'real_run' &&
  (!plugin.health || plugin.health.status === 'healthy')
export function pluginVersion(plugin: TaskPluginSnapshot) {
  return (
    plugin.health?.version ??
    plugin.verifyResult?.version ??
    plugin.lastResult?.version ??
    String(Object.entries(plugin.params).find(([key]) => /Version$/.test(key))?.[1] ?? '')
  )
}
export function formatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 ** 2).toFixed(1)} MB`
}
