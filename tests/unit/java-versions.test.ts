/**
 * java-versions 模块的单元测试。
 */

import { describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_JAVA_LTS_VERSIONS,
  fetchOfficialJavaLtsVersions,
  listJavaLtsVersions,
  normalizeJavaLtsVersions,
} from '../../src/main/core/javaVersions'

describe('javaVersions', () => {
  describe('normalizeJavaLtsVersions', () => {
    it('sorts by major version descending', () => {
      const result = normalizeJavaLtsVersions(['17.0.14+7', '21.0.6+7', '11.0.25+9'])
      expect(result[0]).toMatch(/^21/)
      expect(result[1]).toMatch(/^17/)
      expect(result[2]).toMatch(/^11/)
    })

    it('filters empty strings', () => {
      const result = normalizeJavaLtsVersions(['21.0.6+7', '', '17.0.14+7'])
      expect(result).toHaveLength(2)
    })
  })

  describe('listJavaLtsVersions', () => {
    it('returns default versions when fetch fails', async () => {
      const fakeFetch = vi.fn().mockRejectedValue(new Error('network')) as unknown as typeof fetch
      const result = await listJavaLtsVersions(fakeFetch)
      expect(result).toEqual([...DEFAULT_JAVA_LTS_VERSIONS])
    })

    it('returns default versions when API returns non-OK', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
      }) as unknown as typeof fetch
      const result = await listJavaLtsVersions(fakeFetch)
      expect(result).toEqual([...DEFAULT_JAVA_LTS_VERSIONS])
    })

    it('lists target JDKs by release tag even when the semver encodes the patch number', async () => {
      const fetchMock = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('available_releases')) {
          return {
            ok: true,
            json: async () => ({ available_lts_releases: [21, 25, 17] }),
          }
        }
        if (url.includes('/latest/25/')) {
          return {
            ok: true,
            json: async () => [
              {
                release_name: 'jdk-25.0.5.1+2',
                version: { semver: '25.0.5+100000002.0.LTS' },
              },
            ],
          }
        }
        if (url.includes('/latest/21/')) {
          return {
            ok: true,
            json: async () => [{ release_name: 'jdk-21.0.6+7' }],
          }
        }
        if (url.includes('/latest/17/')) {
          return {
            ok: true,
            json: async () => [{ release_name: 'jdk-17.0.14+7' }],
          }
        }
        return { ok: false }
      })

      const result = await listJavaLtsVersions(fetchMock as unknown as typeof fetch)
      expect(result).toEqual(['25.0.5.1+2', '21.0.6+7', '17.0.14+7'])
      const query = new URL(fetchMock.mock.calls[1][0]).searchParams
      expect(query.get('image_type')).toBe('jdk')
      expect(query.get('vendor')).toBe('eclipse')
      expect(query.get('os')).toBe(
        process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux',
      )
      expect(query.get('architecture')).toBe(
        process.platform === 'win32' || process.arch === 'x64' ? 'x64' : 'aarch64',
      )
    })
  })

  describe('fetchOfficialJavaLtsVersions', () => {
    it('throws when no LTS releases found', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ available_lts_releases: [] }),
      }) as unknown as typeof fetch

      await expect(fetchOfficialJavaLtsVersions(fakeFetch)).rejects.toThrow(
        'No Adoptium LTS releases were returned.',
      )
    })
  })
})
