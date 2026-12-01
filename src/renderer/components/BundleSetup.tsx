import { useState } from 'react'
import { BUNDLE_PRESETS } from '../../shared/bundles'
import { resolveLocalizedText } from '../../shared/locale'
import { isTemplateFieldActive } from '../../shared/templateFields'
import type { Workspace } from '../useWorkspace'
import { TOOL_MARKS, toolName } from '../flow'
import { Icon } from './Icon'
import { OverrideForm } from './OverrideForm'
import { PrecheckPanel } from './PrecheckPanel'
import { TaskPanel } from './TaskPanel'
import { getTemplateFieldLabel, getTemplateOptionLabel } from '../copy'
import { DatabasePanel } from './DatabasePanel'
import { BundleLibrary } from './BundleLibrary'

export function BundleSetup({ workspace: w }: { workspace: Workspace }) {
  const [showAll, setShowAll] = useState(false)
  const zh = w.locale === 'zh-CN',
    locked = w.busy || w.task?.status === 'running'
  const preset = BUNDLE_PRESETS.find(
    (p) =>
      p.ids.length === w.selectedTemplateIds.length &&
      p.ids.every((id) => w.selectedTemplateIds.includes(id)),
  )
  function toggle(id: string, checked: boolean) {
    let ids = checked
      ? [...w.selectedTemplateIds, id]
      : w.selectedTemplateIds.filter((entry) => entry !== id)
    if (
      id === 'maven-template' &&
      checked &&
      !ids.includes('java-template') &&
      w.templates.some((t) => t.id === 'java-template')
    )
      ids = ['java-template', ...ids]
    if (id === 'java-template' && !checked) ids = ids.filter((entry) => entry !== 'maven-template')
    w.handleSelectTemplates([...new Set(ids)])
  }
  function rows(selected: boolean) {
    return w.templates
      .filter((template) => w.selectedTemplateIds.includes(template.id) === selected)
      .map((template) => {
        const pluginId = template.plugins[0]?.pluginId ?? template.id,
          name = toolName(pluginId)
        const version = Object.values(template.fields).find(
          (field) => field.type === 'version' && isTemplateFieldActive(field, w.values),
        )
        const manager = Object.keys(template.fields).find((key) => key.endsWith('Manager'))
        const checked = w.selectedTemplateIds.includes(template.id)
        const title = resolveLocalizedText(template.name, w.locale)
        return (
          <article className="tool-row" key={template.id}>
            <div className="tool-top">
              <label className="tool-check">
                <input
                  type="checkbox"
                  aria-label={`${zh ? '选择' : 'Select'} ${name}`}
                  checked={checked}
                  disabled={locked}
                  onChange={(event) => toggle(template.id, event.target.checked)}
                />
              </label>
              <span className="tool-mark" data-tool={pluginId}>
                {TOOL_MARKS[pluginId] ?? '+'}
              </span>
              <div className="tool-title">
                <button
                  type="button"
                  disabled={locked}
                  aria-label={title}
                  title={zh ? '仅配置这个工具' : 'Configure this tool only'}
                  onClick={() => w.handleSelectTemplate(template.id)}
                >
                  {name}
                </button>
                <p className="muted small">
                  {manager
                    ? getTemplateOptionLabel(w.locale, String(w.values[manager] ?? ''))
                    : resolveLocalizedText(template.description, w.locale)}
                </p>
              </div>
              {version ? (
                <label>
                  <span className="sr-only">{getTemplateFieldLabel(w.locale, version.key)}</span>
                  <select
                    id={version.key}
                    aria-label={getTemplateFieldLabel(w.locale, version.key)}
                    disabled={locked || !checked}
                    value={String(w.values[version.key] ?? '')}
                    onChange={(event) => w.handleChange(version.key, event.target.value)}
                  >
                    {[
                      ...new Set([
                        String(w.values[version.key] ?? ''),
                        ...(w.fieldOptions[version.key] ?? []),
                      ]),
                    ].map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <span className="small muted">{zh ? '由管理器决定' : 'Managed version'}</span>
              )}
            </div>
            {checked && (
              <details className="tool-settings" open={w.selectedTemplateIds.length === 1}>
                <summary>{zh ? '安装设置' : 'Installation settings'}</summary>
                <OverrideForm
                  compact
                  locale={w.locale}
                  template={template}
                  values={w.values}
                  errors={w.validationErrors}
                  busy={locked}
                  fieldOptions={w.fieldOptions}
                  omitFields={version ? [version.key] : []}
                  onChange={w.handleChange}
                  onPickDirectory={w.handlePickDirectory}
                />
                {(pluginId === 'mysql-env' || pluginId === 'redis-env') &&
                  typeof w.values[`${pluginId.slice(0, -4)}.dataDir`] === 'string' && (
                    <DatabasePanel
                      tool={pluginId === 'mysql-env' ? 'mysql' : 'redis'}
                      dataDir={String(w.values[`${pluginId.slice(0, -4)}.dataDir`])}
                      locale={w.locale}
                      busy={locked}
                      refreshKey={w.task?.updatedAt}
                    />
                  )}
              </details>
            )}
            {version && w.validationErrors[version.key] && (
              <p className="field-error" role="alert">
                {w.validationErrors[version.key]}
              </p>
            )}
          </article>
        )
      })
  }
  const warning = w.precheck?.level === 'warn'
  return (
    <main className="flow-main" aria-label={zh ? '组合安装' : 'Bundle installation'}>
      <header className="page-heading between">
        <div>
          <h1>{zh ? '一套选好，一起开工。' : 'Your tools. Ready together.'}</h1>
          <p className="subtitle">
            {zh
              ? '选一个开发套装，再按项目需要调整工具和版本。'
              : 'Choose a bundle, then adjust the tools and versions for your project.'}
          </p>
        </div>
        <span className="badge">
          <Icon name="layers" />
          {zh ? '支持自由搭配' : 'Mix and match'}
        </span>
      </header>
      <section className="bundle-presets" aria-label={zh ? '开发套装' : 'Development bundles'}>
        {BUNDLE_PRESETS.map((entry) => (
          <button
            type="button"
            key={entry.id}
            disabled={locked || !entry.ids.every((id) => w.templates.some((t) => t.id === id))}
            aria-pressed={!showAll && preset?.id === entry.id}
            onClick={() => {
              setShowAll(false)
              w.handleSelectTemplates([...entry.ids])
            }}
          >
            <Icon
              name={entry.id === 'frontend' ? 'monitor' : entry.id === 'java' ? 'cpu' : 'terminal'}
            />
            <span>
              <strong>{resolveLocalizedText(entry.name, w.locale)}</strong>
              <small>
                {entry.id === 'frontend'
                  ? 'Node.js + Git'
                  : entry.id === 'java'
                    ? 'JDK / Maven / Git / MySQL'
                    : 'Python + Git'}
              </small>
            </span>
          </button>
        ))}
        <button
          type="button"
          disabled={locked}
          aria-pressed={showAll || !preset}
          onClick={() => setShowAll(true)}
        >
          <Icon name="settings" />
          <span>
            <strong>{zh ? '自由搭配' : 'Custom bundle'}</strong>
            <small>{zh ? '按你的项目来' : 'Pick your own tools'}</small>
          </span>
        </button>
      </section>
      <div className="setup-grid">
        <section className="tool-selection">
          <div className="between">
            <h2>{zh ? '这次需要的工具' : 'Tools for this project'}</h2>
            <span className="small muted">{zh ? '版本可调整' : 'Adjustable versions'}</span>
          </div>
          {rows(true)}
          {showAll && rows(false)}
          {!showAll && w.templates.some((t) => !w.selectedTemplateIds.includes(t.id)) && (
            <details className="more-tools">
              <summary>{zh ? '加入更多工具' : 'Add more tools'}</summary>
              {rows(false)}
            </details>
          )}
          {w.selectedTemplateIds.length === 0 && (
            <p className="muted">
              {zh ? '展开工具列表，至少选择一个工具。' : 'Select at least one tool from the list.'}
            </p>
          )}
        </section>
        <aside className="bundle-summary">
          <span className="badge">
            <Icon name="layers" />
            {zh ? '安装摘要' : 'Installation summary'}
          </span>
          <h2>
            {w.selectedTemplate
              ? resolveLocalizedText(w.selectedTemplate.name, w.locale)
              : zh
                ? '选择开发工具'
                : 'Choose your tools'}
          </h2>
          <p className="muted">
            {w.selectedTemplateIds.length}{' '}
            {zh ? '个工具，按依赖顺序安装' : 'tools, installed in dependency order'}
          </p>
          <hr />
          <ul className="benefits">
            <li>
              <Icon name="history" />
              <span>
                {zh ? '安装前自动保存快照' : 'Snapshot before installing'}
                <small>{zh ? '需要时可恢复相关变更' : 'Restore changes when needed'}</small>
              </span>
            </li>
            <li>
              <Icon name="check" />
              <span>
                {zh ? '完成后逐项验证' : 'Verify every tool'}
                <small>
                  {zh ? '通过后更新用户环境' : 'Apply environment settings after verification'}
                </small>
              </span>
            </li>
            <li>
              <Icon name="layers" />
              <span>
                {zh ? '安装前检查已有环境' : 'Check existing environments'}
                <small>
                  {zh
                    ? '支持的包管理器会复用已有安装'
                    : 'Supported managers reuse existing packages'}
                </small>
              </span>
            </li>
          </ul>
          <button
            type="button"
            className="primary"
            disabled={
              locked || !w.selectedTemplateIds.length || Object.keys(w.validationErrors).length > 0
            }
            onClick={() => void w.handleInstallBundle(warning || Boolean(w.precheck?.enhanced))}
          >
            <Icon name="play" />
            {w.busy
              ? zh
                ? '正在准备…'
                : 'Preparing…'
              : warning
                ? zh
                  ? '确认提示并开始安装'
                  : 'Confirm and install'
                : w.precheck?.enhanced
                  ? zh
                    ? '确认计划并开始安装'
                    : 'Confirm plan and install'
                  : zh
                    ? '检查并开始安装'
                    : 'Check and install'}
          </button>
          <p className="summary-note">
            {warning
              ? zh
                ? '请先查看下方预检提示'
                : 'Review the precheck warnings below'
              : zh
                ? '真实检查、下载、安装与验证'
                : 'System checks, downloads, installation and verification'}
          </p>
        </aside>
      </div>
      {(w.precheck || w.busy) && (
        <div className="support-panel precheck-results">
          <PrecheckPanel
            locale={w.locale}
            precheck={w.precheck}
            enhancedPrecheck={w.precheck?.enhanced}
            disabled={locked || !w.selectedTemplate}
            busy={locked}
            onRun={() => void w.handleRunPrecheck()}
            onCleanup={w.handleCleanupDetections}
          />
        </div>
      )}
      <BundleLibrary workspace={w} />
      <div className="setup-footer">
        <span className="small muted">
          <Icon name="help" />
          {zh
            ? '不确定版本怎么选？先用套装默认值即可。'
            : 'Not sure which version? Start with the bundle defaults.'}
        </span>
        <button type="button" className="ghost" onClick={() => w.setCurrentView('guide')}>
          {zh ? '打开新手指南' : 'Open the beginner guide'}
        </button>
      </div>
      <details className="technical-details">
        <summary>
          {zh
            ? '高级操作：分步执行、插件导入与日志'
            : 'Advanced: step-by-step installation, plugins and logs'}
        </summary>
        <div className="row">
          <button type="button" disabled={locked} onClick={() => void w.handleRunPrecheck()}>
            {zh ? '运行预检' : 'Run precheck'}
          </button>
          <button type="button" disabled={locked} onClick={() => void w.handleImportPlugin()}>
            {zh ? '导入插件' : 'Import plugin'}
          </button>
          <button type="button" disabled={w.busy} onClick={() => void w.handleExportLogs('text')}>
            {zh ? '导出文本日志' : 'Export text logs'}
          </button>
          <button type="button" disabled={w.busy} onClick={() => void w.handleExportLogs('json')}>
            {zh ? '导出 JSON 日志' : 'Export JSON logs'}
          </button>
        </div>
        <div className="support-panel">
          <TaskPanel
            locale={w.locale}
            task={w.task}
            progressEvents={w.taskProgressEvents}
            busy={w.busy}
            canCreate={w.canCreateTask}
            onCreateTask={w.handleCreateTask}
            onStartTask={w.handleStartTask}
            onCancelTask={w.handleCancelTask}
            onRetryPlugin={w.handleRetryPlugin}
            onApplyEnvChanges={w.handleApplyEnvChanges}
          />
        </div>
      </details>
    </main>
  )
}
