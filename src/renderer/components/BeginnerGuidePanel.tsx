/**
 * 渲染面向新手用户的知识中心页面。
 *
 * 页面内容来自 `beginnerGuideContent` 的结构化数据，组件负责：
 * - 按当前操作系统优先展示通用和本平台内容，把另一平台内容折叠；
 * - 在同一工具内切换章节，并为章节生成可导航锚点；
 * - 提供命令行复制及短暂的成功/失败反馈。
 *
 * 所有示例文本都视为纯文本渲染，不使用 Markdown 或 HTML 注入；复制命令时
 * 只写入示例中的 `value`，不会把标签或说明一起复制。平台判断只用于排版，
 * 不改变数据本身，也不会执行平台命令。
 */

import { useEffect, useRef, useState, type ReactNode } from 'react'

import type { AppLocale, LocalizedTextInput } from '../../shared/locale'
import { resolveLocalizedText } from '../../shared/locale'
import {
  beginnerGuideTopics,
  getBeginnerGuideTopic,
  type BeginnerGuideBullet,
  type BeginnerGuideCodeSample,
  type BeginnerGuideEnvVar,
  type BeginnerGuideFaq,
  type BeginnerGuidePlatform,
  type BeginnerGuideToolId,
  type BeginnerGuideTopic,
} from '../beginnerGuideContent'
import { getUiText } from '../copy'

/** 新手知识中心所需的语言上下文。 */
type BeginnerGuidePanelProps = {
  /** 当前界面语言，用于固定文案、工具标题和示例标签。 */
  locale: AppLocale
}

/** 平台显示名保持稳定，避免使用浏览器返回的原始平台字符串直接展示。 */
const platformLabelMap: Record<'darwin' | 'win32', LocalizedTextInput> = {
  darwin: { 'zh-CN': 'macOS', en: 'macOS' },
  win32: { 'zh-CN': 'Windows', en: 'Windows' },
}

/** 只在浏览器环境且 Clipboard API 可用时返回 true；SSR/测试环境安全降级。 */
function getClipboardSupport(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function'
}

/**
 * 推断当前阅读平台。
 *
 * Electron 渲染层通常有 `navigator`；没有时默认按 macOS 处理，保证纯 Node
 * 渲染或测试环境不会抛错。该结果只影响内容展开顺序，不影响安装逻辑。
 */
function detectGuidePlatform(): 'darwin' | 'win32' {
  if (typeof navigator === 'undefined') {
    return 'darwin'
  }

  const platformInfo = `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
  return platformInfo.includes('win') ? 'win32' : 'darwin'
}

/** 把内部平台标识转换为当前语言的展示名。 */
function getPlatformLabel(locale: AppLocale, platform: 'darwin' | 'win32'): string {
  return resolveLocalizedText(platformLabelMap[platform], locale)
}

/**
 * 按当前平台把内容分成“优先展示”和“折叠展示”两组。
 *
 * 未标注平台或标注为 `generic` 的内容两边都适用；标注当前平台的进入主区；
 * 另一平台的内容保留，但放入 `<details>`，避免新手在错误的命令上照抄。
 */
function partitionByPlatform<T extends { platform?: BeginnerGuidePlatform }>(
  items: T[] | undefined,
  currentPlatform: 'darwin' | 'win32',
): { primary: T[]; secondary: T[] } {
  const entries = items ?? []
  const primary = entries.filter(
    (item) =>
      item.platform === undefined ||
      item.platform === 'generic' ||
      item.platform === currentPlatform,
  )
  const secondary = entries.filter(
    (item) =>
      item.platform !== undefined &&
      item.platform !== 'generic' &&
      item.platform !== currentPlatform,
  )

  return { primary, secondary }
}

/** 从另一平台内容中提取要显示在折叠标题上的平台名。 */
function getSecondaryPlatform<T extends { platform?: BeginnerGuidePlatform }>(
  items: T[],
): 'darwin' | 'win32' | undefined {
  const platform = items.find(
    (item) => item.platform === 'darwin' || item.platform === 'win32',
  )?.platform
  return platform === 'darwin' || platform === 'win32' ? platform : undefined
}

/** 可折叠的“另一平台内容”容器；没有明确平台时不渲染，避免出现无意义标题。 */
function PlatformDisclosure({
  locale,
  platform,
  children,
}: {
  locale: AppLocale
  platform?: 'darwin' | 'win32'
  children: ReactNode
}) {
  if (!platform) {
    return null
  }

  return (
    <details
      style={{
        display: 'grid',
        gap: '0.8rem',
        padding: '0.9rem 1rem',
        borderRadius: '12px',
        background: '#F9F6F1',
        border: '1px solid #E9DFD3',
      }}
    >
      <summary
        style={{
          cursor: 'pointer',
          color: '#8A5B3C',
          fontSize: '0.88rem',
          fontWeight: 700,
        }}
      >
        {getUiText(locale, 'guideOtherPlatformLabel')} · {getPlatformLabel(locale, platform)}
      </summary>
      <div style={{ display: 'grid', gap: '0.8rem' }}>{children}</div>
    </details>
  )
}

/** 单条命令示例，带可选复制按钮；按钮状态由父级统一管理。 */
function CodeSample({
  sample,
  locale,
  canCopy,
  copyLabel,
  onCopy,
}: {
  sample: BeginnerGuideCodeSample
  locale: AppLocale
  canCopy: boolean
  copyLabel: string
  onCopy: () => void
}) {
  return (
    <div style={{ display: 'grid', gap: '0.45rem' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '0.75rem',
          flexWrap: 'wrap',
        }}
      >
        <span style={{ fontSize: '0.82rem', color: '#8B827A', fontWeight: 700 }}>
          {sample.label
            ? resolveLocalizedText(sample.label, locale)
            : getUiText(locale, 'guideExampleLabel')}
        </span>
        <button
          type="button"
          disabled={!canCopy}
          onClick={onCopy}
          style={{
            borderRadius: '8px',
            border: canCopy ? '1px solid #D47A6A' : '1px solid #E2D8CF',
            background: canCopy ? '#FFF0EE' : '#F5F0EA',
            color: canCopy ? '#C55B49' : '#A49C95',
            padding: '0.35rem 0.75rem',
            fontSize: '0.8rem',
            fontWeight: 700,
            cursor: canCopy ? 'pointer' : 'not-allowed',
          }}
        >
          {copyLabel}
        </button>
      </div>
      <code
        style={{
          display: 'block',
          padding: '0.8rem 1rem',
          borderRadius: '12px',
          background: '#2A2421',
          color: '#F8F4EE',
          fontSize: '0.88rem',
          lineHeight: 1.6,
          fontFamily: 'Menlo, Monaco, Consolas, monospace',
          overflowX: 'auto',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {sample.value}
      </code>
    </div>
  )
}

/** 渲染普通要点列表；中英文文本都在此处解析，避免调用方重复处理本地化。 */
function renderBulletList(locale: AppLocale, items: BeginnerGuideBullet[]) {
  return (
    <ul
      style={{
        margin: 0,
        paddingLeft: '1.2rem',
        display: 'grid',
        gap: '0.45rem',
        color: '#4A403A',
        lineHeight: 1.65,
      }}
    >
      {items.map((bullet, index) => (
        <li key={`${index}-${resolveLocalizedText(bullet.text, locale)}`}>
          {resolveLocalizedText(bullet.text, locale)}
        </li>
      ))}
    </ul>
  )
}

/** 渲染环境变量说明卡片，示例值只在存在时显示。 */
function renderEnvVars(locale: AppLocale, envVars: BeginnerGuideEnvVar[]) {
  return (
    <div style={{ display: 'grid', gap: '0.75rem' }}>
      {envVars.map((entry) => (
        <article
          key={entry.id}
          style={{
            display: 'grid',
            gap: '0.35rem',
            padding: '0.85rem 0.95rem',
            borderRadius: '12px',
            background: '#FAF8F4',
            border: '1px solid #EFE5DB',
          }}
        >
          <strong style={{ color: '#2A2421', fontSize: '0.95rem' }}>{entry.name}</strong>
          <p style={{ margin: 0, color: '#6F655E', lineHeight: 1.6 }}>
            {resolveLocalizedText(entry.description, locale)}
          </p>
          {entry.example ? (
            <code
              style={{
                display: 'block',
                padding: '0.65rem 0.8rem',
                borderRadius: '10px',
                background: '#2F2926',
                color: '#F8F4EE',
                fontSize: '0.84rem',
                lineHeight: 1.55,
                fontFamily: 'Menlo, Monaco, Consolas, monospace',
                overflowX: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {entry.example}
            </code>
          ) : null}
        </article>
      ))}
    </div>
  )
}

/** 渲染 FAQ 卡片；问题和答案都使用同一语言解析。 */
function renderFaqs(locale: AppLocale, faqs: BeginnerGuideFaq[]) {
  return (
    <div style={{ display: 'grid', gap: '0.8rem' }}>
      {faqs.map((entry) => (
        <article
          key={entry.id}
          style={{
            display: 'grid',
            gap: '0.35rem',
            padding: '0.9rem 1rem',
            borderRadius: '12px',
            background: '#FAF8F4',
            border: '1px solid #EFE5DB',
          }}
        >
          <strong style={{ color: '#2A2421', lineHeight: 1.55 }}>
            {resolveLocalizedText(entry.question, locale)}
          </strong>
          <p style={{ margin: 0, color: '#6F655E', lineHeight: 1.65 }}>
            {resolveLocalizedText(entry.answer, locale)}
          </p>
        </article>
      ))}
    </div>
  )
}

/**
 * 知识卡片。
 *
 * 先把每类内容按平台分区，再按“通用内容 → 提示/误区 → 另一平台折叠区”的顺序
 * 渲染。这样用户在当前平台下阅读时不会被另一平台的命令打断，需要时仍可展开
 * 查看。
 */
function GuideCard({
  card,
  locale,
  currentPlatform,
  canCopy,
  getCopyLabel,
  onCopy,
}: {
  card: BeginnerGuideTopic['sections'][number]['cards'][number]
  locale: AppLocale
  currentPlatform: 'darwin' | 'win32'
  canCopy: boolean
  getCopyLabel: (id: string) => string
  onCopy: (id: string, value: string) => void
}) {
  // 四类内容各自分区，保证通用条目先出现，另一平台条目统一收进折叠区。
  const { primary: primaryBullets, secondary: secondaryBullets } = partitionByPlatform(
    card.bullets,
    currentPlatform,
  )
  const { primary: primarySamples, secondary: secondarySamples } = partitionByPlatform(
    card.codeSamples,
    currentPlatform,
  )
  const { primary: primaryEnvVars, secondary: secondaryEnvVars } = partitionByPlatform(
    card.envVars,
    currentPlatform,
  )
  const { primary: primaryFaqs, secondary: secondaryFaqs } = partitionByPlatform(
    card.faqs,
    currentPlatform,
  )

  return (
    <article
      style={{
        display: 'grid',
        gap: '1rem',
        padding: '1.35rem',
        borderRadius: '18px',
        border: '1px solid #EFEAE4',
        background: '#FFFEFC',
        boxShadow: '0 4px 14px rgba(169, 132, 103, 0.05)',
        alignContent: 'start',
      }}
    >
      {/* eyebrow 是可选的小标签，用于提示“先看懂命令”等阅读入口。 */}
      <header style={{ display: 'grid', gap: '0.45rem' }}>
        {card.eyebrow ? (
          <span
            style={{
              width: 'fit-content',
              padding: '0.22rem 0.55rem',
              borderRadius: '999px',
              background: '#FFF0EE',
              color: '#C55B49',
              fontSize: '0.76rem',
              fontWeight: 700,
              letterSpacing: '0.04em',
            }}
          >
            {resolveLocalizedText(card.eyebrow, locale)}
          </span>
        ) : null}
        <h4 style={{ margin: 0, fontSize: '1.08rem', color: '#2A2421', fontWeight: 700 }}>
          {resolveLocalizedText(card.title, locale)}
        </h4>
        <p style={{ margin: 0, color: '#6F655E', lineHeight: 1.65 }}>
          {resolveLocalizedText(card.description, locale)}
        </p>
      </header>

      {primaryBullets.length > 0 ? renderBulletList(locale, primaryBullets) : null}

      {/* 命令与路径示例按当前平台优先展示；另一平台在卡片末尾折叠。 */}
      {primarySamples.length > 0 ? (
        <div style={{ display: 'grid', gap: '0.75rem' }}>
          <strong style={{ color: '#2A2421' }}>{getUiText(locale, 'guideCodeSamplesLabel')}</strong>
          {primarySamples.map((sample) => (
            <CodeSample
              key={sample.id}
              sample={sample}
              locale={locale}
              canCopy={canCopy}
              copyLabel={getCopyLabel(sample.id)}
              onCopy={() => onCopy(sample.id, sample.value)}
            />
          ))}
        </div>
      ) : null}

      {/* 环境变量与命令示例分开，便于初学者理解“变量不是命令”。 */}
      {primaryEnvVars.length > 0 ? (
        <div style={{ display: 'grid', gap: '0.75rem' }}>
          <strong style={{ color: '#2A2421' }}>{getUiText(locale, 'guideEnvVarsLabel')}</strong>
          {renderEnvVars(locale, primaryEnvVars)}
        </div>
      ) : null}

      {/* FAQ 使用问答卡片，不折叠，保证常见问题可直接扫读。 */}
      {primaryFaqs.length > 0 ? (
        <div style={{ display: 'grid', gap: '0.75rem' }}>
          <strong style={{ color: '#2A2421' }}>{getUiText(locale, 'guideFaqLabel')}</strong>
          {renderFaqs(locale, primaryFaqs)}
        </div>
      ) : null}

      {/* 提醒和误区是作者有意区分的两种语气：前者给方法，后者指出高风险写法。 */}
      {card.tip ? (
        <div
          style={{
            padding: '0.9rem 1rem',
            borderRadius: '12px',
            background: '#F3F8EE',
            border: '1px solid #DDE8D2',
            color: '#496640',
            lineHeight: 1.6,
          }}
        >
          <strong>{getUiText(locale, 'guideTipLabel')}:</strong>{' '}
          {resolveLocalizedText(card.tip, locale)}
        </div>
      ) : null}

      {card.pitfall ? (
        <div
          style={{
            padding: '0.9rem 1rem',
            borderRadius: '12px',
            background: '#FFF5EF',
            border: '1px solid #F0D8CB',
            color: '#945541',
            lineHeight: 1.6,
          }}
        >
          <strong>{getUiText(locale, 'guidePitfallLabel')}:</strong>{' '}
          {resolveLocalizedText(card.pitfall, locale)}
        </div>
      ) : null}

      {secondaryBullets.length > 0 ? (
        /* 另一平台内容用原生 details，键盘可操作且默认收起。 */
        <PlatformDisclosure locale={locale} platform={getSecondaryPlatform(secondaryBullets)}>
          {renderBulletList(locale, secondaryBullets)}
        </PlatformDisclosure>
      ) : null}

      {secondarySamples.length > 0 ? (
        /* 示例、变量和 FAQ 各自折叠，避免把长内容一次性展开。 */
        <PlatformDisclosure locale={locale} platform={getSecondaryPlatform(secondarySamples)}>
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {secondarySamples.map((sample) => (
              <CodeSample
                key={sample.id}
                sample={sample}
                locale={locale}
                canCopy={canCopy}
                copyLabel={getCopyLabel(sample.id)}
                onCopy={() => onCopy(sample.id, sample.value)}
              />
            ))}
          </div>
        </PlatformDisclosure>
      ) : null}

      {secondaryEnvVars.length > 0 ? (
        <PlatformDisclosure locale={locale} platform={getSecondaryPlatform(secondaryEnvVars)}>
          {renderEnvVars(locale, secondaryEnvVars)}
        </PlatformDisclosure>
      ) : null}

      {secondaryFaqs.length > 0 ? (
        <PlatformDisclosure locale={locale} platform={getSecondaryPlatform(secondaryFaqs)}>
          {renderFaqs(locale, secondaryFaqs)}
        </PlatformDisclosure>
      ) : null}
    </article>
  )
}

/** 知识中心主组件；切换工具只改变本地视图，不触发安装或网络操作。 */
export function BeginnerGuidePanel({ locale }: BeginnerGuidePanelProps) {
  // 工具切换是本地 UI 状态；当前章节锚点由页面导航生成，不需要写回应用级状态。
  const [selectedToolId, setSelectedToolId] = useState<BeginnerGuideToolId>('overview')
  // 复制反馈只保留最后一次操作，避免多个示例同时显示“已复制”。
  const [copyFeedback, setCopyFeedback] = useState<{
    id: string
    status: 'copied' | 'failed'
  }>()
  // 用一个计时器统一重置反馈；卸载时清理，防止异步 setState 落到已卸载组件。
  const resetTimerRef = useRef<number | undefined>(undefined)
  const canCopy = getClipboardSupport()
  const currentPlatform = detectGuidePlatform()
  const selectedTopic = getBeginnerGuideTopic(selectedToolId)

  // 组件卸载时清除待执行的反馈计时器。
  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current)
      }
    }
  }, [])

  /**
   * 复制示例命令。
   *
   * Clipboard API 是异步的；成功后显示“已复制”，失败也给出明确反馈，并在
   * 1.8 秒后清除。重复复制会先取消上一个计时器，保证反馈不会提前消失。
   */
  function handleCopy(id: string, value: string) {
    if (!canCopy) {
      return
    }

    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopyFeedback({ id, status: 'copied' })
      })
      .catch(() => {
        setCopyFeedback({ id, status: 'failed' })
      })
      .finally(() => {
        if (resetTimerRef.current !== undefined) {
          window.clearTimeout(resetTimerRef.current)
        }
        resetTimerRef.current = window.setTimeout(() => {
          setCopyFeedback(undefined)
        }, 1800)
      })
  }

  /** 根据“当前环境是否支持、最近一次复制是否命中该示例”选择按钮文案。 */
  function getCopyLabel(id: string): string {
    if (!canCopy) {
      return getUiText(locale, 'guideCopyUnavailable')
    }

    if (copyFeedback?.id === id && copyFeedback.status === 'copied') {
      return getUiText(locale, 'guideCopyDone')
    }

    if (copyFeedback?.id === id && copyFeedback.status === 'failed') {
      return getUiText(locale, 'guideCopyFailed')
    }

    return getUiText(locale, 'guideCopyCommand')
  }

  return (
    <section
      style={{
        display: 'grid',
        gap: '1.75rem',
        padding: '2rem',
        borderRadius: '20px',
        background: '#FFFFFF',
        border: '1px solid #EFEAE4',
        boxShadow: '0 6px 18px rgba(169, 132, 103, 0.06)',
      }}
    >
      {/* 页头只负责介绍知识页定位，具体工具切换在下方导航中完成。 */}
      <header style={{ display: 'grid', gap: '0.75rem' }}>
        <p
          style={{
            margin: 0,
            fontSize: '0.82rem',
            letterSpacing: '0.16em',
            textTransform: 'uppercase',
            color: '#D47A6A',
            fontWeight: 700,
          }}
        >
          {getUiText(locale, 'guideBadge')}
        </p>
        <h2 style={{ margin: 0, fontSize: 'clamp(1.75rem, 3vw, 2.3rem)', color: '#2A2421' }}>
          {getUiText(locale, 'guideTitle')}
        </h2>
        <p style={{ margin: 0, color: '#6F655E', lineHeight: 1.7, maxWidth: '56rem' }}>
          {getUiText(locale, 'guideDescription')}
        </p>
      </header>

      <div
        style={{
          display: 'grid',
          gap: '1rem',
          gridTemplateColumns: '1fr',
        }}
      >
        {/* 当前平台提示让用户知道为什么另一平台内容默认折叠。 */}
        <div
          style={{
            display: 'grid',
            gap: '0.6rem',
            padding: '1rem 1.1rem',
            borderRadius: '16px',
            background: '#FBF7F2',
            border: '1px solid #F0E6DC',
          }}
        >
          <strong style={{ color: '#2A2421' }}>
            {getUiText(locale, 'guideCurrentPlatformLabel')}
          </strong>
          <div style={{ display: 'flex', gap: '0.65rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '0.35rem 0.75rem',
                borderRadius: '999px',
                background: '#FFF0EE',
                color: '#C55B49',
                fontSize: '0.84rem',
                fontWeight: 700,
              }}
            >
              {getPlatformLabel(locale, currentPlatform)}
            </span>
          </div>
          <p style={{ margin: 0, color: '#7D746D', lineHeight: 1.6 }}>
            {getUiText(locale, 'guidePlatformHint')}
          </p>
        </div>

        {/* 当前工具摘要跟随工具切换，帮助用户在长页面中保持上下文。 */}
        <div
          style={{
            display: 'grid',
            gap: '0.55rem',
            padding: '1rem 1.1rem',
            borderRadius: '16px',
            background: '#FBF7F2',
            border: '1px solid #F0E6DC',
          }}
        >
          <strong style={{ color: '#2A2421' }}>
            {resolveLocalizedText(selectedTopic.title, locale)}
          </strong>
          <p style={{ margin: 0, color: '#7D746D', lineHeight: 1.6 }}>
            {resolveLocalizedText(selectedTopic.description, locale)}
          </p>
        </div>
      </div>

      {/* 工具导航是单选式按钮组，aria-pressed 暴露当前选中工具。 */}
      <nav
        aria-label={getUiText(locale, 'guideToolsNavLabel')}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '0.75rem',
          padding: '1rem',
          borderRadius: '16px',
          background: '#FBF7F2',
          border: '1px solid #F0E6DC',
        }}
      >
        {beginnerGuideTopics.map((topic) => {
          const selected = topic.id === selectedToolId

          return (
            <button
              key={topic.id}
              type="button"
              onClick={() => setSelectedToolId(topic.id)}
              aria-pressed={selected}
              style={{
                borderRadius: '999px',
                border: selected ? '1px solid #D47A6A' : '1px solid #E7DCD0',
                padding: '0.5rem 0.9rem',
                background: selected ? '#FFF0EE' : '#FFFFFF',
                color: selected ? '#C55B49' : '#6F655E',
                cursor: 'pointer',
                fontSize: '0.86rem',
                fontWeight: selected ? 700 : 600,
              }}
            >
              {resolveLocalizedText(topic.title, locale)}
            </button>
          )
        })}
      </nav>

      {/* 章节导航只包含当前工具的章节，锚点与下方 section 的 id 一一对应。 */}
      <nav
        aria-label={getUiText(locale, 'guideSectionsNavLabel')}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '0.7rem',
          paddingBottom: '0.25rem',
        }}
      >
        {selectedTopic.sections.map((section) => (
          <a
            key={section.id}
            href={`#guide-topic-${selectedTopic.id}-section-${section.id}`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '0.38rem 0.78rem',
              borderRadius: '999px',
              background: '#FFF7EC',
              color: '#A76A2F',
              fontSize: '0.83rem',
              fontWeight: 700,
              textDecoration: 'none',
            }}
          >
            {resolveLocalizedText(section.title, locale)}
          </a>
        ))}
      </nav>

      {/* 章节按数据顺序渲染；每张卡片再处理平台分区和折叠。 */}
      <div style={{ display: 'grid', gap: '1.8rem' }}>
        {selectedTopic.sections.map((section) => (
          <section
            key={section.id}
            id={`guide-topic-${selectedTopic.id}-section-${section.id}`}
            style={{
              display: 'grid',
              gap: '1rem',
              padding: '1.15rem 1.2rem 1.25rem',
              borderRadius: '20px',
              background: '#FCFAF6',
              border: '1px solid #F1E8DE',
              scrollMarginTop: '1.5rem',
            }}
          >
            <header style={{ display: 'grid', gap: '0.35rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.32rem', color: '#2A2421', fontWeight: 700 }}>
                {resolveLocalizedText(section.title, locale)}
              </h3>
              <p style={{ margin: 0, color: '#6F655E', lineHeight: 1.65 }}>
                {resolveLocalizedText(section.description, locale)}
              </p>
            </header>

            <div
              style={{
                display: 'grid',
                gap: '1rem',
                gridTemplateColumns: '1fr',
              }}
            >
              {section.cards.map((card) => (
                <GuideCard
                  key={card.id}
                  card={card}
                  locale={locale}
                  currentPlatform={currentPlatform}
                  canCopy={canCopy}
                  getCopyLabel={getCopyLabel}
                  onCopy={handleCopy}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </section>
  )
}
