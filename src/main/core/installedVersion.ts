import { stripVTControlCharacters } from 'node:util'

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
