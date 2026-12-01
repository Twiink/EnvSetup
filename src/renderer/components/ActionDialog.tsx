import { useEffect, useId, useRef, type ReactNode } from 'react'

export function ActionDialog({
  title,
  children,
  confirmLabel,
  cancelLabel,
  pending,
  onConfirm,
  onClose,
}: {
  title: string
  children: ReactNode
  confirmLabel: string
  cancelLabel: string
  pending: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className="action-dialog"
      aria-labelledby={id}
      onClose={onClose}
      onCancel={(event) => {
        if (pending) event.preventDefault()
      }}
    >
      <h1 id={id}>{title}</h1>
      {children}
      {pending && <p role="status">正在执行，请等待操作完成 / Operation in progress…</p>}
      <div className="dialog-actions">
        <button type="button" autoFocus disabled={pending} onClick={() => ref.current?.close()}>
          {cancelLabel}
        </button>
        <button type="button" className="primary" disabled={pending} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </dialog>
  )
}
