import { stripVTControlCharacters } from 'node:util'

/**
 * 从数据库/Maven 的 `--version` 输出中提取已安装版本。
 *
 * 三者输出格式差异较大（MySQL 的 `Ver`/`Distrib`、Redis 的 `redis_version:`、
 * Memurai 的产品名、Maven 的 Apache Maven 前缀），且命令可能带 ANSI 颜色。
 * 这里先剥离控制字符，再用尽量窄的工具专属正则匹配，无法识别时直接报错，
 * 防止把“命令成功但版本未知”误报为验证通过。
 */
export function readInstalledVersion(tool: 'mysql' | 'redis' | 'maven', output: string): string {
  const text = stripVTControlCharacters(output)
  const patterns = {
    mysql: /(?:\bVer\s+|\bDistrib\s+)(\d+\.\d+\.\d+(?:[-\w.]*)?)/i,
    redis: /(?:redis_version:\s*|Redis server v=|Memurai[^\r\n\d]*?v?)(\d+\.\d+\.\d+(?:[-\w.]*)?)/i,
    maven: /Apache Maven\s+(\d+\.\d+\.\d+(?:[-\w.]*)?)/i,
  }
  const version = text.match(patterns[tool])?.[1]
  if (!version)
    throw new Error(`Cannot determine the installed ${tool} version from its verification output.`)
  return version
}
