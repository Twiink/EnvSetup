/**
 * 对用户 shell 配置文件做结构感知的编辑。
 *
 * 安装与回滚既会追加完整托管块，也会删除旧版本留下的单行 PATH/环境变量。
 * 直接按字符串删除很容易把 `if`/`fi`、引号续行或 heredoc 拆坏，因此这里：
 * - 用标记块识别 EnvSetup 自己写入的内容；
 * - 扫描引号、注释、续行和 heredoc，把物理行组合成逻辑行；
 * - 估算 `if/case/for/while` 等控制结构深度，在块内删除时用 `:` 保持语法完整；
 * - 对没有结束标记或嵌套同名标记的块保持原样，宁可少删也不破坏用户配置。
 */

export type ShellBlockMarkers = {
  start: string
  end: string
}

/** 描述一类标记块的起止识别规则与是否删除正文的策略。 */
type ShellBlockRule = {
  matchStart: (line: string) => string | undefined
  matchEnd: (line: string, startKey: string) => boolean
  shouldRemove: (bodyLines: string[], startKey: string) => boolean
}

/** conda init 使用固定注释块；清理时只删除引用待删 conda 根的块。 */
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

/** 生成带可选命名空间的托管块标记；无 blockId 时兼容早期版本格式。 */
export function buildManagedBlockMarkers(blockId?: string): ShellBlockMarkers {
  if (!blockId) {
    return LEGACY_MANAGED_BLOCK_MARKERS
  }

  return {
    start: `# envsetup: managed block[${blockId}]:start`,
    end: `# envsetup: managed block[${blockId}]:end`,
  }
}

/** 托管块 ID 会写入注释标记，限制为安全字符以防伪造或截断标记。 */
export function isValidManagedBlockId(blockId: string): boolean {
  return /^[A-Za-z0-9._@-]+$/.test(blockId)
}

/** 解析新版 EnvSetup 托管块标记，兼容无命名空间的旧格式。 */
function parseManagedMarker(line: string): { id: string; edge: string } | undefined {
  const match = line.trim().match(MANAGED_BLOCK_PATTERN)
  return match ? { id: match[1] ?? '', edge: match[2] } : undefined
}

/** 解析插件自定义片段 `# envsetup: <id>:start|end`。 */
function parsePluginMarker(line: string): { id: string; edge: string } | undefined {
  const match = line.trim().match(PLUGIN_BLOCK_PATTERN)
  return match ? { id: match[1], edge: match[2] } : undefined
}

/** 保留原有换行风格，将 profile 拆成物理行。 */
function splitShellLines(content: string): string[] {
  return content.split(/\r?\n/)
}

/** 删除后压缩多余空行，同时保留最多一个分隔空行。 */
function collapseBlankLines(content: string): string {
  return content.replace(/\n{3,}/g, '\n\n')
}

/** 判断一段逻辑行是否全为空白。 */
function isBlank(lines: string[]): boolean {
  return lines.every((line) => line.trim().length === 0)
}

/** shell 中需要跨行追踪的引号类型。 */
type ShellQuote = "'" | '"'

/** 单行扫描结果：结构代码、未闭合引号和是否续行。 */
type ShellLineScan = {
  // 去掉引号内容和注释后的代码，用于判断控制结构。
  code: string
  openQuote?: ShellQuote
  continued: boolean
}

/**
 * 扫描一行 shell，返回去掉引号/注释后的“结构代码”以及续行状态。
 *
 * 单引号内不处理转义；双引号内只处理反斜杠；行尾反斜杠、未闭合引号或
 * `&&`/`||`/`|` 都意味着下一行属于同一逻辑行。
 */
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

/**
 * 粗略统计逻辑行中的控制结构开闭与分支关键字。
 *
 * 只检查每个命令段开头的关键字，避免把 `echo done` 里的参数误判为 `done`。
 * 该算法不追求完整 shell 解析器，但足以处理 EnvSetup 自己写入和常见用户配置。
 */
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

/** 识别 `<<EOF`/`<<-'EOF'` 等 heredoc 起始；返回兜底结束符。 */
function findHeredocDelimiter(rawLine: string, code: string): string | undefined {
  if (!/(?:^|[^<])<<-?(?!<)/.test(code)) {
    return undefined
  }

  return rawLine.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/)?.[2]
}

/** 多个物理行合并后的逻辑行，heredoc 正文原样保留。 */
type ShellLogicalLine = {
  lines: string[]
  code: string
  heredoc: boolean
}

/**
 * 把续行（反斜杠、未闭合引号、行尾 && / |）和 heredoc 合并成一个逻辑行。
 * heredoc 的正文原样并入，调用方不会对其做关键字分析。
 */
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
    // 只有自平衡的简单命令才可直接删除；控制结构行本身必须保留。
    const removable =
      !logical.heredoc &&
      analysis.opens === analysis.closes &&
      !analysis.caseArm &&
      (analysis.opens > 0 || analysis.middles === 0)

    if (removable && text.trim().length > 0 && shouldRemove(text)) {
      changed = true
      const isCommentOnly = logical.code.trim().length === 0
      if (depth > 0 && !isCommentOnly) {
        // 若被删的行位于 if/for 内，留下一个空命令占位，防止 `then fi` 等结构变空。
        output.push(`${logical.lines[0].match(/^\s*/)?.[0] ?? ''}:`)
      }
    } else {
      output.push(...logical.lines)
    }

    depth = Math.max(0, depth + analysis.opens - analysis.closes)
  }

  return changed ? collapseBlankLines(output.join('\n')) : content
}

/**
 * 返回结束标记所在行；同名块在结束前再次开始，说明前一个起始标记缺少结束标记，
 * 此时返回 undefined，让调用方保留整个区域。
 */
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

/** 按通用规则删除边界完整且正文满足条件的标记块。 */
function removeBlocks(content: string, rule: ShellBlockRule): string {
  const lines = splitShellLines(content)
  const output: string[] = []
  let changed = false
  let index = 0

  while (index < lines.length) {
    const startKey = rule.matchStart(lines[index])
    const endIndex = startKey === undefined ? undefined : findBlockEnd(lines, index, startKey, rule)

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

/** 把固定起止标记转换成统一的块删除规则。 */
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

/**
 * 删除满足条件且边界完整的标记块。
 *
 * 不完整、嵌套或标记不匹配的块保持原样；这是“宁可少删也不破坏用户配置”
 * 的核心安全策略。
 */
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
    const endIndex = startKey === undefined ? undefined : findBlockEnd(lines, index, startKey, rule)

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

/** 匹配任意 id 的托管块，包括旧版无 id 的托管块。 */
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
  return removeBlocks(
    withoutSnippets,
    buildAnyManagedBlockRule(() => true),
  )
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
