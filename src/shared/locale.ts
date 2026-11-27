/**
 * 主进程、预加载脚本和渲染层共享的语言基础设施。
 *
 * 模板、插件 manifest 与 UI 文案都可能同时提供 `zh-CN` 和 `en` 两种文本。
 * 本模块集中处理语言代码校验、系统语言归一化以及本地化文本回退，避免各层
 * 对“空值、部分翻译或未知语言”采用不一致的处理方式。
 */

export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const
/** 所有回退路径的最终语言；未知系统语言也归一到中文。 */
export const DEFAULT_LOCALE = 'zh-CN' as const

/** 应用支持的语言标识。 */
export type AppLocale = (typeof SUPPORTED_LOCALES)[number]
/** 一个对象可以只翻译部分语言，缺失项由 resolveLocalizedText 回退。 */
export type LocalizedText = Partial<Record<AppLocale, string>>
/** 插件和模板允许直接写字符串，也允许按语言提供对象。 */
export type LocalizedTextInput = string | LocalizedText

/** 仅用于收窄运行时字符串，不负责处理 `zh-Hans`、`en-US` 等系统区域代码。 */
export function isAppLocale(value: string): value is AppLocale {
  return SUPPORTED_LOCALES.includes(value as AppLocale)
}

/**
 * 将 Electron、系统环境或用户输入的语言标签归一化为应用支持的语言。
 *
 * 采用前缀匹配而非严格相等，例如 `zh-Hans-CN` 会落到中文，
 * `en-US` 会落到英文；无法识别时稳定回退到默认中文。
 */
export function normalizeLocale(value?: string | null): AppLocale {
  if (!value) {
    return DEFAULT_LOCALE
  }

  if (value === 'zh-CN' || value.toLowerCase().startsWith('zh')) {
    return 'zh-CN'
  }

  if (value === 'en' || value.toLowerCase().startsWith('en')) {
    return 'en'
  }

  return DEFAULT_LOCALE
}

/**
 * 校验 manifest 中的本地化对象，要求键必须是支持的语言、值必须是字符串。
 * 这里只做结构校验，不要求所有语言都存在，缺失语言由解析阶段回退。
 */
export function isLocalizedText(value: unknown): value is LocalizedText {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }

  return Object.entries(value).every(
    ([key, entry]) => isAppLocale(key) && typeof entry === 'string',
  )
}

/** 同时接受普通字符串和本地化对象，供模板/插件 manifest 入参校验使用。 */
export function isLocalizedTextInput(value: unknown): value is LocalizedTextInput {
  return typeof value === 'string' || isLocalizedText(value)
}

/**
 * 按以下顺序解析展示文本：
 * 1. 当前语言；
 * 2. 默认中文；
 * 3. 对象中第一个非空翻译；
 * 4. 调用方提供的 fallback。
 */
export function resolveLocalizedText(
  value: LocalizedTextInput | undefined,
  locale: AppLocale,
  fallback = '',
): string {
  if (!value) {
    return fallback
  }

  if (typeof value === 'string') {
    return value
  }

  return value[locale] ?? value[DEFAULT_LOCALE] ?? Object.values(value)[0] ?? fallback
}
