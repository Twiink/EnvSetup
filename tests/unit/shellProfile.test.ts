/**
 * shellProfile 模块的单元测试：验证删除行和标记块后 shell 配置仍然语法正确。
 */

import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  CONDA_INIT_MARKERS,
  buildManagedBlockMarkers,
  removeEmptyEnvsetupBlocks,
  removeManagedBlock,
  removeMarkedBlocks,
  removeShellLines,
  toShellDoubleQuoted,
} from '../../src/main/core/shellProfile'

async function expectValidShell(content: string): Promise<void> {
  if (process.platform === 'win32') {
    return
  }

  const dir = await mkdtemp(join(tmpdir(), 'envsetup-shell-syntax-'))
  const file = join(dir, 'profile.sh')
  await writeFile(file, content, 'utf8')
  expect(() => execFileSync('sh', ['-n', file], { stdio: 'pipe' })).not.toThrow()
}

const CONDA_BLOCK = [
  '# >>> conda initialize >>>',
  "# !! Contents within this block are managed by 'conda init' !!",
  "__conda_setup=\"$('/Users/demo/miniconda3/bin/conda' 'shell.zsh' 'hook' 2> /dev/null)\"",
  'if [ $? -eq 0 ]; then',
  '    eval "$__conda_setup"',
  'else',
  '    if [ -f "/Users/demo/miniconda3/etc/profile.d/conda.sh" ]; then',
  '        . "/Users/demo/miniconda3/etc/profile.d/conda.sh"',
  '    else',
  '        export PATH="/Users/demo/miniconda3/bin:$PATH"',
  '    fi',
  'fi',
  'unset __conda_setup',
  '# <<< conda initialize <<<',
].join('\n')

describe('removeShellLines', () => {
  it('replaces removed lines inside if/else with a no-op so the profile stays valid', async () => {
    const result = removeShellLines(CONDA_BLOCK, (line) => line.includes('miniconda3'))

    expect(result).toContain('if [ $? -eq 0 ]; then')
    // 条件行本身属于控制结构，保留；块体里的命令换成 `:`。
    expect(result).toContain('    if [ -f "/Users/demo/miniconda3/etc/profile.d/conda.sh" ]; then')
    expect(result).not.toContain('. "/Users/demo/miniconda3/etc/profile.d/conda.sh"')
    expect(result).not.toContain('export PATH="/Users/demo/miniconda3/bin:$PATH"')
    expect(result).not.toContain('__conda_setup="')
    expect(result.split('\n').filter((line) => line.trim() === ':')).toHaveLength(2)
    await expectValidShell(result)
  })

  it('never removes control-structure lines even when they match', async () => {
    const content = [
      'if [ -d "/opt/node/bin" ]; then',
      '  export PATH="/opt/node/bin:$PATH"',
      'fi',
    ].join('\n')

    const result = removeShellLines(content, (line) => line.includes('/opt/node'))

    expect(result).toBe(['if [ -d "/opt/node/bin" ]; then', '  :', 'fi'].join('\n'))
    await expectValidShell(result)
  })

  it('removes a whole single-line conditional when it matches', async () => {
    const content = ['export A=1', '[ -s "/opt/nvm/nvm.sh" ] && . "/opt/nvm/nvm.sh"', 'export B=2'].join(
      '\n',
    )

    expect(removeShellLines(content, (line) => line.includes('nvm.sh'))).toBe(
      ['export A=1', 'export B=2'].join('\n'),
    )
  })

  it('removes backslash continuations as one logical line', async () => {
    const content = ['export PATH="/opt/tool/bin:\\', '$PATH"', 'export KEEP=1'].join('\n')

    const result = removeShellLines(content, (line) => line.includes('/opt/tool'))

    expect(result).toBe('export KEEP=1')
    await expectValidShell(result)
  })

  it('keeps heredoc bodies intact', async () => {
    const content = ['cat <<EOF > /tmp/out', '/opt/tool/bin', 'EOF', 'export KEEP=1'].join('\n')

    expect(removeShellLines(content, (line) => line.includes('/opt/tool'))).toBe(content)
  })

  it('does not treat keywords inside quotes or arguments as structure', async () => {
    const content = [
      'if true; then',
      '  echo "fi" /opt/tool',
      '  echo done',
      'fi',
    ].join('\n')

    const result = removeShellLines(content, (line) => line.includes('/opt/tool'))

    expect(result).toBe(['if true; then', '  :', '  echo done', 'fi'].join('\n'))
    await expectValidShell(result)
  })

  it('returns the original content when nothing matches', () => {
    const content = 'export A=1\r\nexport B=2\r\n'
    expect(removeShellLines(content, () => false)).toBe(content)
  })
})

describe('marked blocks', () => {
  it('removes the conda init block as a unit', async () => {
    const content = ['export BEFORE=1', CONDA_BLOCK, 'export AFTER=1', ''].join('\n')

    const result = removeMarkedBlocks(content, CONDA_INIT_MARKERS)

    expect(result).toBe(['export BEFORE=1', 'export AFTER=1', ''].join('\n'))
    await expectValidShell(result)
  })

  it('keeps blocks whose body does not satisfy the predicate', () => {
    const content = ['export BEFORE=1', CONDA_BLOCK].join('\n')

    expect(
      removeMarkedBlocks(content, CONDA_INIT_MARKERS, (body) =>
        body.some((line) => line.includes('/opt/anaconda3')),
      ),
    ).toBe(content)
  })

  it('leaves an unterminated block untouched', () => {
    const content = ['# >>> conda initialize >>>', 'export A=1'].join('\n')
    expect(removeMarkedBlocks(content, CONDA_INIT_MARKERS)).toBe(content)
  })

  it('removes only the managed block with the matching id', () => {
    const node = buildManagedBlockMarkers('node-env')
    const java = buildManagedBlockMarkers('java-env')
    const content = [
      node.start,
      'export NODE_HOME="/opt/node"',
      node.end,
      java.start,
      'export JAVA_HOME="/opt/java"',
      java.end,
    ].join('\n')

    expect(removeManagedBlock(content, 'node-env')).toBe(
      [java.start, 'export JAVA_HOME="/opt/java"', java.end].join('\n'),
    )
  })

  it('drops envsetup blocks that became empty', () => {
    const node = buildManagedBlockMarkers('node-env')
    const content = [
      'export KEEP=1',
      node.start,
      node.end,
      '# envsetup: java-env:start',
      '',
      '# envsetup: java-env:end',
      '# envsetup: python-env:start',
      'eval "$(conda shell.bash hook)"',
      '# envsetup: python-env:end',
    ].join('\n')

    expect(removeEmptyEnvsetupBlocks(content)).toBe(
      [
        'export KEEP=1',
        '# envsetup: python-env:start',
        'eval "$(conda shell.bash hook)"',
        '# envsetup: python-env:end',
      ].join('\n'),
    )
  })
})

describe('toShellDoubleQuoted', () => {
  it('escapes characters that are special inside double quotes', () => {
    expect(toShellDoubleQuoted('/opt/a "b" $c `d` \\e')).toBe('"/opt/a \\"b\\" \\$c \\`d\\` \\\\e"')
  })

  it('expands a leading tilde through $HOME', () => {
    expect(toShellDoubleQuoted('~/.envsetup-data/toolchain')).toBe('"$HOME/.envsetup-data/toolchain"')
    expect(toShellDoubleQuoted('~')).toBe('"$HOME"')
  })
})
