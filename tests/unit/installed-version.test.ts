/**
 * 验证 MySQL/Redis/Memurai/Maven 验证输出中的版本解析。
 *
 * 覆盖 ANSI 颜色、不同产品前缀，以及“输出看似成功但没有版本号”的拒绝路径。
 */
import { describe, expect, it } from 'vitest'
import { readInstalledVersion } from '../../src/main/core/installedVersion'

describe('actual installed version', () => {
  it.each([
    ['mysql', 'mysql  Ver 8.4.13 for macos14.0 on arm64 (Homebrew)', '8.4.13'],
    ['redis', 'Redis server v=8.0.5 sha=00000000:0', '8.0.5'],
    ['redis', 'redis_version:7.4.7\r\n', '7.4.7'],
    ['redis', 'Memurai Developer v4.2.2', '4.2.2'],
    ['maven', '\u001b[1mApache Maven 3.9.12\u001b[0m', '3.9.12'],
  ] as const)('parses %s from its verification output', (tool, output, version) =>
    expect(readInstalledVersion(tool, output)).toBe(version),
  )
  it('rejects success-looking output without a version', () =>
    expect(() => readInstalledVersion('redis', 'Memurai for Redis installed')).toThrow(
      'Cannot determine',
    ))
})
