import { useState } from 'react'
import type { Workspace } from '../useWorkspace'
import { ActionDialog } from './ActionDialog'
import type { SavedBundle } from '../../main/core/contracts'

export function BundleLibrary({ workspace: w }: { workspace: Workspace }) {
  const [name, setName] = useState('')
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const [removing, setRemoving] = useState<SavedBundle>()
  const zh = w.locale === 'zh-CN'
  const locked = pending || w.busy || w.task?.status === 'running'
  async function run(action: () => Promise<void>) {
    setPending(true)
    setMessage('')
    try {
      await action()
      await w.refreshBundles()
    } catch (cause) {
      w.setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(false)
    }
  }
  return (
    <section className="bundle-library" aria-label={zh ? '我的套装' : 'My bundles'}>
      <header className="between">
        <div>
          <h2>{zh ? '我的套装' : 'My bundles'}</h2>
          <p className="muted small">
            {zh
              ? '保存这次选择，下次直接开工。分享时使用接收电脑的默认路径。'
              : 'Keep your selections for next time. Shared bundles use the recipient’s default paths.'}
          </p>
        </div>
        <button
          type="button"
          disabled={locked}
          onClick={() =>
            void run(async () => {
              const imported = await window.envSetup.importBundle()
              if (imported) {
                w.handleLoadBundle(imported)
                setMessage(
                  zh
                    ? '已导入套装，请检查版本与路径'
                    : 'Bundle imported. Review versions and paths.',
                )
              }
            })
          }
        >
          {zh ? '导入套装' : 'Import bundle'}
        </button>
      </header>
      <form
        className="bundle-save row"
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            await window.envSetup.saveBundle({
              name,
              templateIds: w.selectedTemplateIds,
              values: w.values,
            })
            setName('')
            setMessage(zh ? '套装已保存' : 'Bundle saved')
          })
        }}
      >
        <label className="sr-only" htmlFor="bundle-name">
          {zh ? '套装名称' : 'Bundle name'}
        </label>
        <input
          id="bundle-name"
          maxLength={80}
          placeholder={zh ? '给当前套装起个名字' : 'Name this bundle'}
          value={name}
          disabled={locked}
          onChange={(event) => setName(event.target.value)}
        />
        <button
          type="submit"
          disabled={
            locked ||
            !name.trim() ||
            !w.selectedTemplateIds.length ||
            Object.keys(w.validationErrors).length > 0
          }
        >
          {zh ? '保存当前配置' : 'Save current configuration'}
        </button>
      </form>
      {w.savedBundles.length > 0 && (
        <ul className="saved-bundles">
          {w.savedBundles.map((bundle) => (
            <li key={bundle.id}>
              <div>
                <strong>{bundle.name}</strong>
                <span className="small muted">
                  {bundle.templateIds.length} {zh ? '个工具' : 'tools'}
                </span>
              </div>
              <div className="row">
                <button type="button" disabled={locked} onClick={() => w.handleLoadBundle(bundle)}>
                  {zh ? '使用' : 'Use'}
                </button>
                <button
                  type="button"
                  disabled={locked}
                  onClick={() =>
                    void run(async () => {
                      if (await window.envSetup.exportBundle(bundle.id))
                        setMessage(zh ? '套装已导出' : 'Bundle exported')
                    })
                  }
                >
                  {zh ? '导出' : 'Export'}
                </button>
                <button
                  type="button"
                  className="ghost"
                  disabled={locked}
                  aria-label={`${zh ? '删除套装' : 'Delete bundle'} ${bundle.name}`}
                  onClick={() => setRemoving(bundle)}
                >
                  {zh ? '删除' : 'Delete'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {message && (
        <p role="status" className="small">
          {message}
        </p>
      )}
      {removing && (
        <ActionDialog
          title={zh ? `删除套装「${removing.name}」？` : `Delete “${removing.name}”?`}
          pending={pending}
          cancelLabel={zh ? '保留' : 'Keep'}
          confirmLabel={zh ? '删除套装' : 'Delete bundle'}
          onClose={() => setRemoving(undefined)}
          onConfirm={() =>
            void run(async () => {
              await window.envSetup.deleteBundle(removing.id)
              setRemoving(undefined)
            })
          }
        >
          <p>
            {zh
              ? '只删除保存的配置，已安装的工具不受影响。'
              : 'This removes the saved configuration. Installed tools are kept.'}
          </p>
        </ActionDialog>
      )}
    </section>
  )
}
