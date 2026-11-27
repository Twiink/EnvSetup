/**
 * 安全编辑 shell 配置：按标记块整体删除，按控制结构深度删除单行，避免留下语法错误。
 */

export type ShellBlockMarkers = {
  start: string
  end: string
}

type ShellBlockRule = {
  matchStart: (line: string) => string | undefined
  matchEnd: (line: string, startKey: string) => boolean
  shouldRemove: (bodyLines: string[], startKey: string) => boolean
}

export const CONDA_INIT_MARKERS: ShellBlockMarkers = {
  start: '# >>> conda initialize >>>',
  end: '# <<< conda initialize <<<',
}

/** Unix 下 EnvSetup 会读写的 shell 配置文件，相对用户主目录。 */
export const UNIX_PROFILE_FILE_NAMES = ['.zshrc', '.bash_profile', '.bashrc', '.profile']

/** bash 登录 shell 在没有 ~/.bash_profile 时依次读取的文件。 */
export const BASH_LOGIN_FALLBACK_FILE_NAMES = ['.bash_login', '.profile']

const LEGACY_MANAGED_BLOCK_MARKERS: ShellBlockMarkers = {
  start: '# envsetup: managed block:start',
  end: '# envsetup: managed block:end',
}
const MANAGED_BLOCK_PATTERN = /^# envsetup: managed block(?:\[([A-Za-z0-9._@-]+)\])?:(start|end)$/
const PLUGIN_BLOCK_PATTERN = /^# envsetup: ([A-Za-z0-9._@-]+):(start|end)$/
const BLOCK_OPENERS = new Set(['if', 'case', 'for', 'while', 'until', 'select', '{'])
const BLOCK_CLOSERS = new Set(['fi', 'esac', 'done', '}'])
const BLOCK_MIDDLES = new Set(['then', 'else', 'elif', 'do'])

export function buildManagedBlockMarkers(blockId?: string): ShellBlockMarkers {
  if (!blockId) {
    return LEGACY_MANAGED_BLOCK_MARKERS
  }

  return {
    start: `# envsetup: managed block[${blockId}]:start`,
    end: `# envsetup: managed block[${blockId}]:end`,
  }
}

export function isValidManagedBlockId(blockId: string): boolean {
  return /^[A-Za-z0-9._@-]+$/.test(blockId)
}

function parseManagedMarker(line: string): { id: string; edge: string } | undefined {
  const match = line.trim().match(MANAGED_BLOCK_PATTERN)
  return match ? { id: match[1] ?? '', edge: match[2] } : undefined
}

function parsePluginMarker(line: string): { id: string; edge: string } | undefined {
  const match = line.trim().match(PLUGIN_BLOCK_PATTERN)
  return match ? { id: match[1], edge: match[2] } : undefined
}

function splitShellLines(content: string): string[] {
  return content.split(/\r?\n/)
}

function collapseBlankLines(content: string): string {
  return content.replace(/\n{3,}/g, '\n\n')
}

function isBlank(lines: string[]): boolean {
  return lines.every((line) => line.trim().length === 0)
}

type ShellQuote = "'" | '"'

type ShellLineScan = {
  // 去掉引号内容和注释后的代码，用于判断控制结构。
  code: string
  openQuote?: ShellQuote
  continued: boolean
}

function scanShellLine(line: string, initialQuote?: ShellQuote): ShellLineScan {
  let code = ''
  let quote = initialQuote
  let escapedNewline = false

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]

    if (quote === "'") {
      if (char === "'") {
        quote = undefined
      }
      continue
    }

    if (quote === '"') {
      if (char === '\\') {
        index += 1
      } else if (char === '"') {
        quote = undefined
      }
      continue
    }

    if (char === '\\') {
      if (index === line.length - 1) {
        escapedNewline = true
        break
      }
      code += `${char}${line[index + 1]}`
      index += 1
      continue
    }

    if (char === "'" || char === '"') {
      quote = char
      code += `${char}${char}`
      continue
    }

    if (char === '#' && (index === 0 || /[\s;&|(]/.test(line[index - 1]))) {
      break
    }

    code += char
  }

  const trimmedCode = code.trimEnd()
  return {
    code,
    openQuote: quote,
    continued: escapedNewline || quote !== undefined || /(?:&&|\|\||\|)$/.test(trimmedCode),
  }
}

function analyzeShellCode(code: string): {
  opens: number
  closes: number
  middles: number
  caseArm: boolean
} {
  let opens = 0
  let closes = 0
  let middles = 0

  // 只统计处在命令位置的关键字，避免把 `echo done` 之类的参数误当成结构。
  for (const segment of code.split(/;;|[;&|()]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean)
    let index = 0
    while (index < words.length) {
      const word = words[index]
      if (word === 'function') {
        index += 2
        continue
      }
      if (BLOCK_OPENERS.has(word)) {
        opens += 1
        if (word === '{') {
          index += 1
          continue
        }
        break
      }
      if (BLOCK_CLOSERS.has(word)) {
        closes += 1
        index += 1
        continue
      }
      if (BLOCK_MIDDLES.has(word)) {
        middles += 1
        index += 1
        continue
      }
      if (word === '!') {
        index += 1
        continue
      }
      break
    }
  }

  const trimmed = code.trim()
  const caseArm = code.includes(';;') || (trimmed.endsWith(')') && !trimmed.includes('('))
  return { opens, closes, middles, caseArm }
}

function findHeredocDelimiter(rawLine: string, code: string): string | undefined {
  if (!/(?:^|[^<])<<-?(?!<)/.test(code)) {
    return undefined
  }

  return rawLine.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/)?.[2]
}

type ShellLogicalLine = {
  lines: string[]
  code: string
  heredoc: boolean
}

// 把续行（反斜杠、未闭合引号、行尾 && / |）和 heredoc 合并成一个逻辑行。
function readLogicalLine(lines: string[], startIndex: number): ShellLogicalLine {
  const group = [lines[startIndex]]
  let scan = scanShellLine(lines[startIndex])
  let code = scan.code

  while (scan.continued && startIndex + group.length < lines.length) {
    const nextLine = lines[startIndex + group.length]
    group.push(nextLine)
    scan = scanShellLine(nextLine, scan.openQuote)
    code += ` ${scan.code}`
  }

  const delimiter = findHeredocDelimiter(group[group.length - 1], scan.code)
  if (!delimiter) {
    return { lines: group, code, heredoc: false }
  }

  while (startIndex + group.length < lines.length) {
    const bodyLine = lines[startIndex + group.length]
    group.push(bodyLine)
    if (bodyLine.trim() === delimiter) {
      break
    }
  }

  return { lines: group, code, heredoc: true }
}

/**
 * 删除满足条件的逻辑行。
 * 不删除 if/then/fi 等结构行；控制结构内部的行替换成 `:`，保证块体不为空。
 */
export function removeShellLines(content: string, shouldRemove: (line: string) => boolean): string {
  const lines = splitShellLines(content)
  const output: string[] = []
  let depth = 0
  let changed = false
  let index = 0

  while (index < lines.length) {
    const logical = readLogicalLine(lines, index)
    index += logical.lines.length

    const text = logical.lines.join('\n')
    const analysis = analyzeShellCode(logical.code)
    const removable =
      !logical.heredoc &&
      analysis.opens === analysis.closes &&
      !analysis.caseArm &&
      (analysis.opens > 0 || analysis.middles === 0)

    if (removable && text.trim().length > 0 && shouldRemove(text)) {
      changed = true
      const isCommentOnly = logical.code.trim().length === 0
      if (depth > 0 && !isCommentOnly) {
        output.push(`${logical.lines[0].match(/^\s*/)?.[0] ?? ''}:`)
      }
    } else {
      output.push(...logical.lines)
    }

    depth = Math.max(0, depth + analysis.opens - analysis.closes)
  }

  return changed ? collapseBlankLines(output.join('\n')) : content
}

// 返回结束标记所在行；同名块在结束前再次开始，说明前一个起始标记缺少结束标记。
function findBlockEnd(
  lines: string[],
  startIndex: number,
  startKey: string,
  rule: ShellBlockRule,
): number | undefined {
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    if (rule.matchEnd(lines[index], startKey)) {
      return index
    }
    if (rule.matchStart(lines[index]) === startKey) {
      return undefined
    }
  }

  return undefined
}

function removeBlocks(content: string, rule: ShellBlockRule): string {
  const lines = splitShellLines(content)
  const output: string[] = []
  let changed = false
  let index = 0

  while (index < lines.length) {
    const startKey = rule.matchStart(lines[index])
    const endIndex =
      startKey === undefined ? undefined : findBlockEnd(lines, index, startKey, rule)

    // 没有结束标记的块不动，避免误删到文件末尾或下一个块。
    if (
      startKey === undefined ||
      endIndex === undefined ||
      !rule.shouldRemove(lines.slice(index + 1, endIndex), startKey)
    ) {
      output.push(lines[index])
      index += 1
      continue
    }

    changed = true
    index = endIndex + 1
  }

  return changed ? collapseBlankLines(output.join('\n')) : content
}

function buildMarkerRule(
  markers: ShellBlockMarkers,
  shouldRemove: (bodyLines: string[]) => boolean = () => true,
): ShellBlockRule {
  return {
    matchStart: (line) => (line.trim() === markers.start ? markers.start : undefined),
    matchEnd: (line) => line.trim() === markers.end,
    shouldRemove,
  }
}

export function removeMarkedBlocks(
  content: string,
  markers: ShellBlockMarkers,
  shouldRemove: (bodyLines: string[]) => boolean = () => true,
): string {
  return removeBlocks(content, buildMarkerRule(markers, shouldRemove))
}

/**
 * 用新内容替换第一个标记块并删除其余同名块；没有同名块时追加到文件末尾。
 * 原地替换让重复应用保持幂等，也不改变各个块的先后顺序。
 */
export function upsertMarkedBlock(
  content: string,
  markers: ShellBlockMarkers,
  block: string,
): string {
  const rule = buildMarkerRule(markers)
  const lines = splitShellLines(content)
  const output: string[] = []
  let replaced = false
  let index = 0

  while (index < lines.length) {
    const startKey = rule.matchStart(lines[index])
    const endIndex =
      startKey === undefined ? undefined : findBlockEnd(lines, index, startKey, rule)

    if (endIndex === undefined) {
      output.push(lines[index])
      index += 1
      continue
    }

    if (!replaced) {
      output.push(...splitShellLines(block))
      replaced = true
    }
    index = endIndex + 1
  }

  if (replaced) {
    return output.join('\n')
  }

  const base = content.trimEnd()
  return base.length > 0 ? `${base}\n\n${block}\n` : `${block}\n`
}

/** 判断一段内容里是否含有托管块标记行，防止插入的内容破坏块结构。 */
export function containsManagedBlockMarker(content: string): boolean {
  return splitShellLines(content).some((line) => parseManagedMarker(line) !== undefined)
}

/** 删除插件写入的 `# envsetup: <id>:start/end` 片段。 */
export function removePluginSnippetBlocks(
  content: string,
  shouldRemove: (bodyLines: string[], pluginId: string) => boolean,
): string {
  return removeBlocks(content, {
    matchStart: (line) => {
      const marker = parsePluginMarker(line)
      return marker?.edge === 'start' ? marker.id : undefined
    },
    matchEnd: (line, startKey) => {
      const marker = parsePluginMarker(line)
      return marker?.edge === 'end' && marker.id === startKey
    },
    shouldRemove,
  })
}

/** 删除指定 id 的托管块；blockId 为空时删除旧版无 id 的托管块。 */
export function removeManagedBlock(content: string, blockId?: string): string {
  const markers = buildManagedBlockMarkers(blockId)
  return removeMarkedBlocks(content, markers)
}

// 匹配任意 id 的托管块，包括旧版无 id 的托管块。
function buildAnyManagedBlockRule(shouldRemove: (bodyLines: string[]) => boolean): ShellBlockRule {
  return {
    matchStart: (line) => {
      const marker = parseManagedMarker(line)
      return marker?.edge === 'start' ? marker.id : undefined
    },
    matchEnd: (line, startKey) => {
      const marker = parseManagedMarker(line)
      return marker?.edge === 'end' && marker.id === startKey
    },
    shouldRemove,
  }
}

/** 清理变量后留下的空托管块和空插件片段。 */
export function removeEmptyEnvsetupBlocks(content: string): string {
  const withoutEmptySnippets = removePluginSnippetBlocks(content, (bodyLines) => isBlank(bodyLines))
  return removeBlocks(withoutEmptySnippets, buildAnyManagedBlockRule(isBlank))
}

/** 删除 EnvSetup 写入的全部托管块和插件片段，其余内容保持不变。 */
export function removeEnvsetupBlocks(content: string): string {
  const withoutSnippets = removePluginSnippetBlocks(content, () => true)
  return removeBlocks(withoutSnippets, buildAnyManagedBlockRule(() => true))
}

/** 新建 ~/.bash_profile 时写在开头的加载语句，让原本生效的登录配置继续生效。 */
export function buildBashProfileSourceLine(fileName: string): string {
  return `if [ -f "$HOME/${fileName}" ]; then . "$HOME/${fileName}"; fi`
}

/** 判断一行是否是 buildBashProfileSourceLine 生成的加载语句。 */
export function isBashProfileSourceLine(line: string): boolean {
  return BASH_LOGIN_FALLBACK_FILE_NAMES.some(
    (fileName) => line.trim() === buildBashProfileSourceLine(fileName),
  )
}

/**
 * 生成双引号内的内容（不含两侧引号）。
 * 开头的 `~`、`$HOME`、`${HOME}` 保留为主目录展开，其余特殊字符全部转义。
 */
export function escapeShellDoubleQuotedBody(value: string): string {
  const escape = (raw: string) => raw.replace(/[\\"`$]/g, '\\$&')
  const homePrefix = value.match(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/)?.[0]

  if (homePrefix) {
    return `$HOME${escape(value.slice(homePrefix.length))}`
  }

  return escape(value)
}

/** 生成可直接放进 shell 命令的双引号字符串。 */
export function toShellDoubleQuoted(value: string): string {
  return `"${escapeShellDoubleQuotedBody(value)}"`
}
