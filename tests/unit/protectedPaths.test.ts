/**
 * protectedPaths 模块的单元测试。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { isCleanupAllowedPath, isProtectedSystemPath } from '../../src/main/core/protectedPaths'

const originalPlatform = process.platform
const originalEnv = { ...process.env }

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform })
}

afterEach(() => {
  setPlatform(originalPlatform)
  process.env = { ...originalEnv }
})

describe('isCleanupAllowedPath on POSIX', () => {
  it.skipIf(process.platform === 'win32')('rejects system directories and their children', () => {
    for (const target of [
      '/',
      '/usr',
      '/usr/bin',
      '/usr/bin/git',
      '/usr/lib/jvm/java-21',
      '/bin/sh',
      '/etc/profile',
      '/System/Library',
      '/private/etc',
      '/var/lib/mysql',
      '/opt',
      '/Users',
      '/home',
    ]) {
      expect(isCleanupAllowedPath(target), target).toBe(false)
    }
  })

  it.skipIf(process.platform === 'win32')(
    'rejects package manager roots but allows their kegs',
    () => {
      for (const target of [
        '/usr/local',
        '/usr/local/bin',
        '/usr/local/Cellar',
        '/opt/homebrew',
        '/opt/homebrew/bin',
        '/opt/homebrew/opt',
        '/Library/Java/JavaVirtualMachines',
      ]) {
        expect(isCleanupAllowedPath(target), target).toBe(false)
      }

      for (const target of [
        '/usr/local/mysql-8.4.0',
        '/opt/homebrew/Cellar/git/2.47.1',
        '/opt/jdk-21',
        '/Library/Java/JavaVirtualMachines/temurin-21.jdk',
      ]) {
        expect(isCleanupAllowedPath(target), target).toBe(true)
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'rejects the home directory, its ancestors and common subdirectories',
    () => {
      const home = homedir()

      for (const target of [
        home,
        join(home, 'bin'),
        join(home, '.local'),
        join(home, '.local', 'bin'),
        join(home, '.config'),
        join(home, 'Library'),
        join(home, 'Documents'),
        join(home, '.ssh'),
        join(home, '.ssh', 'id_ed25519'),
        join(home, '.envsetup-data'),
        join(home, '.envsetup-data', 'toolchain'),
      ]) {
        expect(isCleanupAllowedPath(target), target).toBe(false)
      }

      for (const target of [
        join(home, '.nvm'),
        join(home, '.sdkman', 'candidates', 'java'),
        join(home, 'bin', 'mvn'),
        join(home, '.envsetup-data', 'toolchain', 'node'),
      ]) {
        expect(isCleanupAllowedPath(target), target).toBe(true)
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'allows paths inside temp directories but not the temp roots',
    () => {
      expect(isCleanupAllowedPath('/tmp')).toBe(false)
      expect(isCleanupAllowedPath('/tmp/envsetup-node-123')).toBe(true)
      expect(isCleanupAllowedPath('/var/tmp/envsetup-node-123')).toBe(true)
    },
  )

  it('rejects relative and empty paths', () => {
    expect(isCleanupAllowedPath('')).toBe(false)
    expect(isCleanupAllowedPath('   ')).toBe(false)
    expect(isCleanupAllowedPath('./.envsetup-data/toolchain')).toBe(false)
    expect(isCleanupAllowedPath('toolchain')).toBe(false)
  })
})

describe('isCleanupAllowedPath on Windows', () => {
  it('rejects drive roots, system folders and user profile folders', () => {
    setPlatform('win32')
    process.env.SystemDrive = 'C:'
    process.env.SystemRoot = 'C:\\Windows'
    process.env.ProgramFiles = 'C:\\Program Files'
    process.env['ProgramFiles(x86)'] = 'C:\\Program Files (x86)'
    process.env.ProgramData = 'C:\\ProgramData'
    process.env.USERPROFILE = 'C:\\Users\\demo'
    process.env.LOCALAPPDATA = 'C:\\Users\\demo\\AppData\\Local'
    process.env.APPDATA = 'C:\\Users\\demo\\AppData\\Roaming'
    process.env.SCOOP = 'C:\\Users\\demo\\scoop'

    for (const target of [
      'C:\\',
      'D:\\',
      'C:\\Windows',
      'C:\\Windows\\System32\\java.exe',
      'C:\\Program Files',
      'C:\\Program Files (x86)',
      'C:\\ProgramData',
      'C:\\Users',
      'C:\\Users\\demo',
      'C:\\Users\\other',
      'C:\\Users\\demo\\AppData\\Local',
      'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe',
      'C:\\Users\\demo\\scoop',
      'C:\\Users\\demo\\scoop\\apps',
      'C:\\Users\\demo\\scoop\\shims',
    ]) {
      expect(isProtectedSystemPath(target), target).toBe(true)
      expect(isCleanupAllowedPath(target), target).toBe(false)
    }

    for (const target of [
      'C:\\Program Files\\Java\\jdk-21',
      'C:\\Python312',
      'C:\\Users\\demo\\scoop\\apps\\git',
      'C:\\Users\\demo\\.envsetup-data\\toolchain\\node',
    ]) {
      expect(isCleanupAllowedPath(target), target).toBe(true)
    }
  })
})
